"""Podcasts: shows found by name in Apple's directory (its Search API: no key), by a link to Spotify or Apple
Podcasts, or by their feed's address; subscribed to here, their RSS feeds read from where they are published.

A Spotify link is only the name of a thing: its page tells the episode's title and its show's, then the show is looked
for in the directory and the episode in the show's feed. What Spotify alone publishes has no feed: said so (OnlySpotify).

An episode is a Track whose file is not here: 'stream' its address (streamed: streaming.py, Player.stream_of),
'podcast' its feed's, path where it would be, ~/.ag-cute-music/podcasts/<show>/<episode>.mp3: what the queue, the history
and the places left (history.Positions) know it by. Its picture is in that folder too (cover_of):
its own (art-<its address, hashed>.jpg), else its show's (cover.jpg).

  ~/.ag-cute-music/podcasts/podcasts.json         the shows subscribed to, the episodes played
  ~/.ag-cute-music/podcasts/<show>/episodes.json   a show's episodes, as last read
"""

import calendar
import difflib
import email.utils
import hashlib
import html
import json
import os
import re
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import xml.etree.ElementTree as ElementTree

from PyQt6.QtCore import QObject, QTimer, pyqtSignal

from cutemusic import util
from cutemusic.library import AUDIO_EXTENSIONS, Track
from cutemusic.streaming import open_url
from cutemusic.util import log


__all__ = ['Podcasts', 'cover_of', 'OnlySpotify', 'search', 'find_link', 'is_link', 'read_feed', 'parse_feed']


FOLDER = os.path.join(util.CONFIG_DIR, 'podcasts')
APPLE = 'https://itunes.apple.com'
SPOTIFY = 'https://open.spotify.com'
FEED_LIMIT = 60 * 1024 * 1024       # bytes of a feed read at most
COVER_LIMIT = 15 * 1024 * 1024
REFRESH = 3600                      # s between two looks at the feeds
PLAYED_KEPT = 5000
FINISHED = 60                       # s from its end: an episode played
ITUNES = '{http://www.itunes.com/dtds/podcast-1.0.dtd}'
EXTENSIONS = {'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/m4a': '.m4a',
              'audio/aac': '.aac', 'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/flac': '.flac', 'audio/wav': '.wav',
              'video/mp4': '.mp4', 'video/x-m4v': '.mp4'}


class OnlySpotify(Exception):
    """A Spotify link whose show or episode was not found in the open directory; link: its page there."""

    def __init__(self, message, link):
        super().__init__(message)
        self.link = link


# Reading

def _get(url, limit=FEED_LIMIT, headers=None):
    with open_url(url, headers) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f'too large: {url[:80]}')
    return data


def _json(url):
    return json.loads(_get(url, 20 * 1024 * 1024).decode('utf-8'))


def plain(text):
    """The text of a description (HTML in most feeds), without its tags."""
    text = re.sub(r'(?i)<(br|/p|/li|/div)\s*/?>', '\n', text or '')
    text = html.unescape(re.sub(r'<[^>]*>', '', text))
    return re.sub(r'\n\s*\n+', '\n\n', text).strip()


def _seconds(text):
    """itunes:duration: seconds, m:ss or h:mm:ss."""
    total = 0.0
    try:
        for part in (text or '').strip().split(':'):
            total = total * 60 + float(part or 0)
    except ValueError:
        return 0.0
    return total if 0 <= total < 1e6 else 0.0


def _stamp(text):
    try:
        return email.utils.parsedate_to_datetime((text or '').strip()).timestamp()
    except (TypeError, ValueError, OverflowError):
        return 0


def _key(text, length):
    return hashlib.sha1(text.encode('utf-8')).hexdigest()[:length]


def show_folder(feed):
    return os.path.join(FOLDER, _key(feed, 12))


def _art_path(track):
    return os.path.join(os.path.dirname(track['path']), f'art-{_key(track.get("image") or "", 12)}.jpg')


def cover_of(track):
    """An episode's picture as fetched (Podcasts.want_cover): its own, else its show's; None when neither is here."""
    return next((path for path in (_art_path(track), os.path.join(os.path.dirname(track['path']), 'cover.jpg'))
                 if os.path.isfile(path)), None)


def _episode(show, title, url, guid, published, duration, kind='', description='', image='', link=''):
    extension = os.path.splitext(urllib.parse.urlsplit(url).path)[1].lower()
    if extension not in AUDIO_EXTENSIONS:
        extension = EXTENSIONS.get(kind.split(';')[0].strip().lower(), '.mp3')
    name = _key(guid or url, 16) + extension
    return Track(path=os.path.join(show_folder(show['feed']), name), title=title or show['title'],
                 artist=show.get('author') or show['title'], albumartist=show['title'], album=show['title'],
                 genres=['Podcast'], year=time.localtime(published).tm_year if published else 0, track=0, disc=0,
                 duration=duration, colors=[], podcast=show['feed'], stream=url, published=published,
                 description=description[:2000], image=image or show.get('image') or '', link=link)


# An episode as the players on the LAN tell each other of it (sync.ref): by its feed and its file's name here, the same
# on every computer, and where it is streamed from; so it plays there whether or not its show is subscribed to

REF_LIBRARY = 'podcast-feeds'       # its library_id: no device's own (the phone's 'podcasts' names episodes in its own way)


def episode_ref(track):
    """{library_id, rel, podcast: {...}} of an episode."""
    return dict(library_id=REF_LIBRARY, rel='/'.join(track['path'].replace(os.sep, '/').split('/')[-2:]),
                podcast={key: track.get(key) or '' for key in ('podcast', 'stream', 'published', 'image', 'link')})


def episode_of(ref):
    """The episode (a Track, streamed) that another player's ref names, or None: not one, or not as it should be."""
    known = ref.get('podcast') if isinstance(ref, dict) else None
    if not isinstance(known, dict) or ref.get('library_id') != REF_LIBRARY:
        return None
    feed, stream, image, link = (_web(known[key]) if isinstance(known.get(key), str) else ''
                                 for key in ('podcast', 'stream', 'image', 'link'))
    name = str(ref.get('rel') or '').split('/')[-1]
    if not feed or not stream or not re.fullmatch(r'[0-9a-f]{16}\.[a-z0-9]{1,5}', name) or \
            os.path.splitext(name)[1] not in AUDIO_EXTENSIONS:          # (a name of ours only: it becomes a file's)
        return None
    tags = ref.get('tags') if isinstance(ref.get('tags'), dict) else {}

    def text(key):
        return tags[key] if isinstance(tags.get(key), str) else ''

    def number(value):
        return value if isinstance(value, (int, float)) and not isinstance(value, bool) else 0
    return Track(path=os.path.join(show_folder(feed), name), title=text('title'), artist=text('artist'),
                 albumartist=text('albumartist'), album=text('album'), genres=['Podcast'], year=int(number(tags.get('year'))),
                 track=0, disc=0, duration=float(number(tags.get('duration'))), colors=[], podcast=feed, stream=stream,
                 published=number(known.get('published')), description='', image=image, link=link)


def _web(url):
    url = (url or '').strip()
    return url if url.lower().startswith(('http://', 'https://')) else ''


def parse_feed(data, feed):
    """(show, episodes) of an RSS feed: show {feed, title, author, image, description, link}, episodes Tracks, newest
    first; ValueError when it is not a podcast's."""
    try:
        channel = ElementTree.fromstring(data).find('channel')
    except ElementTree.ParseError as e:
        raise ValueError(f'not a podcast feed ({e})')
    if channel is None:
        raise ValueError('not a podcast feed')

    def text(node, name):
        return (node.findtext(name) or '').strip()

    def picture(node):
        found = node.find(ITUNES + 'image')
        return _web(found.get('href')) if found is not None else ''
    show = dict(feed=feed, title=text(channel, 'title') or feed, author=text(channel, ITUNES + 'author'),
                image=picture(channel) or _web(channel.findtext('image/url')), link=_web(text(channel, 'link')),
                description=plain(text(channel, 'description') or text(channel, ITUNES + 'summary')))
    episodes, seen = [], set()
    for item in channel.iter('item'):
        enclosure = next((found for found in item.findall('enclosure') if _web(found.get('url')) and
                          ((found.get('type') or '').lower().startswith(('audio/', 'video/')) or
                           os.path.splitext(urllib.parse.urlsplit(found.get('url')).path)[1].lower() in AUDIO_EXTENSIONS)), None)
        if enclosure is None:
            continue
        episode = _episode(show, text(item, 'title') or text(item, ITUNES + 'title'), _web(enclosure.get('url')),
                           text(item, 'guid'), _stamp(text(item, 'pubDate')), _seconds(text(item, ITUNES + 'duration')),
                           enclosure.get('type') or '', plain(text(item, 'description') or text(item, ITUNES + 'summary')),
                           picture(item), _web(text(item, 'link')))
        if episode.path not in seen:
            seen.add(episode.path)
            episodes.append(episode)
    episodes.sort(key=lambda episode: -episode['published'])
    return show, episodes


def read_feed(feed, known=None):
    """(show, episodes) read from feed; None when it has not changed since known (a show read before) was."""
    headers = {}
    if known and known.get('etag'):
        headers['If-None-Match'] = known['etag']
    if known and known.get('modified'):
        headers['If-Modified-Since'] = known['modified']
    try:
        with open_url(feed, headers) as response:
            data = response.read(FEED_LIMIT + 1)
            etag, modified = response.headers.get('ETag'), response.headers.get('Last-Modified')
    except urllib.error.HTTPError as e:
        if e.code == 304:
            return None
        raise
    if len(data) > FEED_LIMIT:
        raise ValueError('the feed is too large')
    show, episodes = parse_feed(data, feed)
    show.update(etag=etag, modified=modified)
    return show, episodes


# Apple's directory

def _apple_show(result):
    return dict(feed=_web(result.get('feedUrl')), title=result.get('collectionName') or result.get('trackName') or '',
                author=result.get('artistName') or '', image=_web(result.get('artworkUrl600') or result.get('artworkUrl100')),
                link=_web(result.get('collectionViewUrl')), description='')


def _apple(entity, words, limit):
    query = urllib.parse.urlencode(dict(media='podcast', entity=entity, term=words, limit=limit))
    return _json(f'{APPLE}/search?{query}').get('results') or []


def search_shows(words, limit=25):
    return [show for show in map(_apple_show, _apple('podcast', words, limit)) if show['feed']]


def search_episodes(words, limit=25):
    episodes = []
    for result in _apple('podcastEpisode', words, limit):
        show, url = _apple_show(result), _web(result.get('episodeUrl'))
        if not show['feed'] or not url:
            continue
        try:        # ('2026-12-15T21:04:43Z')
            published = calendar.timegm(time.strptime(result.get('releaseDate') or '', '%Y-%m-%dT%H:%M:%SZ'))
        except ValueError:
            published = 0
        # (a show's artistName is not among an episode's: its title for both until its feed is read)
        episodes.append(_episode(show, result.get('trackName') or '', url, result.get('episodeGuid') or '', published,
                                 (result.get('trackTimeMillis') or 0) / 1000, '', plain(result.get('description') or ''),
                                 show['image']))
    return episodes


def search(words):
    """(shows, episodes) of Apple's directory for words; the episodes left out when only they fail."""
    shows = search_shows(words)
    try:
        episodes = search_episodes(words)
    except (OSError, ValueError) as e:
        log.info(f'[podcasts] episodes for "{words}": {e}')
        episodes = []
    return shows, episodes


# Links

_SPOTIFY_LINK = re.compile(r'(?:open\.spotify\.com/(?:intl-[\w-]+/)?(?:embed/)?|spotify:)(episode|show)[/:]([A-Za-z0-9]{22})')
_APPLE_LINK = re.compile(r'podcasts\.apple\.com/\S*?/id(\d+)(?:\S*?[?&]i=(\d+))?')


def is_link(text):
    return bool(_SPOTIFY_LINK.search(text) or re.match(r'\s*(https?|feed)://', text, re.IGNORECASE))


def _folded(text):
    """A title for comparing: lowercase, no accents, quotes, dashes nor punctuation."""
    text = unicodedata.normalize('NFKD', (text or '').casefold())
    return ' '.join(re.findall(r'\w+', ''.join(c for c in text if not unicodedata.combining(c) and c not in '\'’‘`´"“”')))


def _alike(a, b):
    a, b = _folded(a), _folded(b)
    return 1.0 if a and a == b else difflib.SequenceMatcher(None, a, b, autojunk=False).ratio() if a and b else 0.0


def _find_episode(episodes, title):
    """The episode with that title: the same, else one so close it is the same one retitled a little; or None."""
    wanted = _folded(title)
    exact = next((episode for episode in episodes if wanted and _folded(episode['title']) == wanted), None)
    if exact is not None:
        return exact
    best = max(episodes, key=lambda episode: _alike(episode['title'], title), default=None)
    return best if best is not None and _alike(best['title'], title) >= 0.85 else None


def spotify_names(kind, identifier):
    """(title, the show's title) of an episode, (title, title) of a show, as Spotify's public pages tell them."""
    link = f'{SPOTIFY}/{kind}/{identifier}'
    title = (_json(f'{SPOTIFY}/oembed?{urllib.parse.urlencode(dict(url=link))}').get('title') or '').strip()
    if not title:
        raise ValueError('Spotify does not tell its title')
    if kind == 'show':
        return title, title
    # the player's page: "<episode> - <show> | Spotify"; the episode's own: "<show> · Episode" in its description
    show = ''
    for url in (f'{SPOTIFY}/embed/episode/{identifier}', link):
        try:
            page = _get(url, 10 * 1024 * 1024).decode('utf-8', 'replace')
        except (OSError, ValueError) as e:
            log.info(f'[podcasts] {url}: {e}')
            continue
        found = re.search(r'<title[^>]*>(.*?)</title>', page, re.DOTALL | re.IGNORECASE)
        name = re.sub(r'\s*\|[^|]*Spotify\s*$', '', html.unescape(found.group(1)).strip()) if found else ''
        if name.startswith(title + ' - '):
            show = name[len(title) + 3:].strip()
        if not show:
            tag = re.search(r'<meta[^>]*property="og:description"[^>]*>', page)
            content = tag and re.search(r'content="([^"]*)"', tag.group(0))
            name, dot, rest = html.unescape(content.group(1)).partition(' · ') if content else ('', '', '')
            show = name.strip() if dot else ''
        if show:
            break
    return title, show


def _find_spotify(kind, identifier):
    link = f'{SPOTIFY}/{kind}/{identifier}'
    title, name = spotify_names(kind, identifier)
    log.info(f'[podcasts] {link}: "{title}"' + (f' of {name}' if kind == 'episode' else ''))
    candidates = [show for show in search_shows(name) if _alike(show['title'], name) >= 0.85] if name else []
    candidates.sort(key=lambda show: -_alike(show['title'], name))
    errors = []
    for candidate in candidates[:4]:        # (several shows of one name: the one that has the episode)
        try:
            show, episodes = read_feed(candidate['feed'])
        except (OSError, ValueError) as e:
            errors.append(e)
            log.info(f'[podcasts] {candidate["feed"]}: {e}')
            continue
        if kind == 'show':
            return show, episodes, None
        episode = _find_episode(episodes, title)
        if episode is not None:
            return show, episodes, episode
    if kind == 'episode':       # the show under another name there: by the episode's title alone
        for episode in search_episodes(title):
            if _alike(episode['title'], title) >= 0.9 and (not name or _alike(episode['album'], name) >= 0.6):
                show, episodes = read_feed(episode['podcast'])
                return show, episodes, _find_episode(episodes, title) or episode
    if errors:
        raise errors[0]
    if kind == 'episode' and candidates:
        raise OnlySpotify(f'Only on Spotify, it seems: "{title}" is not in the feed of {candidates[0]["title"]}', link)
    raise OnlySpotify(f'Only on Spotify, it seems: "{name or title}" is not in the open podcast directory', link)


def find_link(text):
    """(show, episodes, the episode linked to or None) for a link to Spotify or Apple Podcasts, or a feed's address."""
    found = _SPOTIFY_LINK.search(text)
    if found:
        return _find_spotify(*found.groups())
    found = _APPLE_LINK.search(text)
    if found:
        collection, track = found.groups()
        results = _json(f'{APPLE}/lookup?{urllib.parse.urlencode(dict(id=collection, entity="podcastEpisode", limit=200))}')
        results = results.get('results') or []
        feed = next((_web(result.get('feedUrl')) for result in results if result.get('feedUrl')), '')
        if not feed:
            raise ValueError('Apple tells no feed for this podcast')
        show, episodes = read_feed(feed)
        name = next((result.get('trackName') for result in results if track and str(result.get('trackId')) == track), None)
        return show, episodes, _find_episode(episodes, name) if name else None
    feed = re.sub(r'^feed://', 'https://', text.strip(), flags=re.IGNORECASE)
    show, episodes = read_feed(feed)
    return show, episodes, None


# The shows subscribed to

class Podcasts(QObject):
    """The shows subscribed to and their episodes. In the GUI thread; what is read, in threads of their own.
    changed(): the shows, or their episodes; cover(path): the cover of the episode there has come."""

    changed = pyqtSignal()
    cover = pyqtSignal(str)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.shows = []             # [{feed, title, author, image, description, link, etag, modified, read: when, since: subscribed,
                                    #   starred: True}]
        self.played = {}            # {an episode's path under FOLDER: when it was played}
        self._episodes = {}         # {feed: [Track]}, read from their files as they are shown
        self._refreshing = False
        self._covers = set()        # the pictures asked for (once a run)
        self.path = os.path.join(FOLDER, 'podcasts.json')
        try:
            with open(self.path, encoding='utf-8') as f:
                state = json.load(f)
            self.shows = [show for show in state.get('shows') or [] if isinstance(show, dict) and show.get('feed')]
            self.played = dict(state.get('played') or {})
        except (OSError, ValueError, AttributeError, TypeError):
            pass
        self._timer = QTimer(self, interval=REFRESH * 1000)
        self._timer.timeout.connect(self.refresh)
        self._timer.start()

    # kept

    @staticmethod
    def _write(path, data):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        temporary = path + '.tmp'
        with open(temporary, 'w', encoding='utf-8') as f:
            json.dump(data, f)
        os.replace(temporary, path)

    def _save(self):
        if len(self.played) > PLAYED_KEPT:
            self.played = dict(sorted(self.played.items(), key=lambda item: -item[1])[:PLAYED_KEPT])
        try:
            self._write(self.path, dict(shows=self.shows, played=self.played))
        except OSError as e:
            log.warning(f'[podcasts] cannot save {self.path}: {e}')

    def _set_episodes(self, show, episodes):
        self._episodes[show['feed']] = episodes
        # (without their paths: the configuration's folder may move, as another computer's does)
        kept = [dict(episode, path=os.path.basename(episode.path)) for episode in episodes]
        try:
            self._write(os.path.join(show_folder(show['feed']), 'episodes.json'), kept)
        except OSError as e:
            log.warning(f'[podcasts] cannot save the episodes of {show["title"]}: {e}')

    def show(self, feed):
        return next((show for show in self.shows if show['feed'] == feed), None)

    def episodes(self, feed):
        """The episodes of a show subscribed to, as last read, newest first."""
        if feed not in self._episodes:
            folder, episodes = show_folder(feed), []
            try:
                with open(os.path.join(folder, 'episodes.json'), encoding='utf-8') as f:
                    episodes = [Track(episode, path=os.path.join(folder, episode['path'])) for episode in json.load(f)]
            except (OSError, ValueError, KeyError, TypeError):
                pass
            self._episodes[feed] = episodes
        return self._episodes[feed]

    def resolve(self, ref):
        """The episode that another player's ref names: as its feed was read here, when its show is subscribed to (its
        description), else made of the ref."""
        track = episode_of(ref)
        if track is None or self.show(track['podcast']) is None:
            return track
        return next((episode for episode in self.episodes(track['podcast']) if episode.path == track.path), track)

    def subscribe(self, show, episodes):
        if self.show(show['feed']) is None:
            self.shows.append(dict(show, read=time.time(), since=time.time()))
            log.info(f'[podcasts] subscribed to {show["title"]}: {show["feed"]}')
        self._set_episodes(show, episodes)
        self._save()
        self.changed.emit()

    def unsubscribe(self, feed):
        show = self.show(feed)
        if show is not None:
            self.shows.remove(show)
            log.info(f'[podcasts] unsubscribed from {show["title"]}')
            self._save()
            self.changed.emit()

    def is_starred(self, feed):
        return bool((self.show(feed) or {}).get('starred'))

    def set_starred(self, feed, starred):
        """A show subscribed to starred (first in the tab), or no more."""
        show = self.show(feed)
        if show is not None and bool(show.get('starred')) != starred:
            show['starred'] = starred
            log.info(f'[podcasts] {show["title"]}: {"starred" if starred else "no longer starred"}')
            self._save()
            self.changed.emit()

    # played or not

    @staticmethod
    def _played_key(episode):
        return '/'.join(episode.path.replace(os.sep, '/').split('/')[-2:])

    def is_played(self, episode):
        return self._played_key(episode) in self.played

    def is_new(self, episode):
        """Come out since its show was subscribed to, not played yet."""
        show = self.show(episode.get('podcast'))
        return show is not None and (episode.get('published') or 0) >= show.get('since', 0) and not self.is_played(episode)

    def set_played(self, episodes, played):
        for episode in episodes:
            if played:
                self.played[self._played_key(episode)] = time.time()
            else:
                self.played.pop(self._played_key(episode), None)
        self._save()
        self.changed.emit()

    def note(self, track, seconds, duration):
        """Where track is now, as it plays: an episode near its end is played."""
        if track is not None and track.get('podcast') and duration and seconds > max(duration - FINISHED, duration / 2) and \
                not self.is_played(track):
            self.set_played([track], True)

    # read again

    def refresh(self):
        """Every feed looked at, one after the other, in a thread: only those that changed are read whole."""
        if self._refreshing or not self.shows:
            return
        self._refreshing = True
        shows = [dict(show) for show in self.shows]

        def read():
            try:
                for known in shows:
                    try:
                        found = read_feed(known['feed'], known)
                    except Exception as e:      # (a feed broken in a way of its own: the others still read)
                        log.info(f'[podcasts] {known["title"]} not read: {e}')
                        continue
                    if found is not None:
                        util.call_in_gui_thread(self._read, *found)
            finally:
                util.call_in_gui_thread(setattr, self, '_refreshing', False)
        threading.Thread(target=read, name='podcasts', daemon=True).start()

    def _read(self, show, episodes):
        kept = self.show(show['feed'])
        if kept is None:            # (unsubscribed meanwhile)
            return
        known = {episode.path for episode in self.episodes(show['feed'])}
        new = sum(episode.path not in known for episode in episodes)
        kept.update(show, read=time.time())
        self._set_episodes(kept, episodes)
        self._save()
        if new:
            log.info(f'[podcasts] {show["title"]}: {new} new')
        self.changed.emit()

    def want_cover(self, track):
        """The episode's own picture, when it is not here yet: fetched, then cover(track.path); none, or not to be had:
        its show's, for all of the show's episodes without one."""
        show = self.show(track['podcast']) or {}
        wanted = [(url, path) for url, path in ((track.get('image'), _art_path(track)),
                                                (show.get('image'), os.path.join(os.path.dirname(track.path), 'cover.jpg'))) if url]
        if not wanted or any(os.path.exists(path) for url, path in wanted[:1]) or wanted[0][1] in self._covers:
            return
        self._covers.add(wanted[0][1])

        def fetch():
            for url, path in wanted:
                if os.path.exists(path):
                    break
                try:
                    data = _get(url, COVER_LIMIT)
                    if not data.startswith((b'\xff\xd8', b'\x89PNG', b'GIF8', b'RIFF')):
                        raise ValueError('not an image')
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                    with open(path + '.part', 'wb') as f:
                        f.write(data)
                    os.replace(path + '.part', path)
                    break
                except (OSError, ValueError) as e:
                    log.info(f'[podcasts] no cover for {track.display_title} at {url}: {e}')
            else:
                return
            util.call_in_gui_thread(self.cover.emit, track.path)
        threading.Thread(target=fetch, name='podcast cover', daemon=True).start()
