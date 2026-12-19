"""The Sonos rooms playing what an AG CuteMusic player gave them, with no player driving them any more: followed as they
are, the room itself telling what it plays (sync.Mirror follows a player; here the player is the room).

A room plays its queue by itself: the player that started it may have quit, or crashed. Whichever CuteMusic is open and
plays nothing then shows the room (RoomWatch): its song, position, queue and volume, and controls it, its own queue left
alone. No player owns the room; as many as like follow it. What was not given by CuteMusic (Spotify, the radio) is never
followed, controlled or stopped.

RoomPlayer: the room as a player, with the service of sync.PlayerSync for this computer only (127.0.0.1), so Mirror, the
Info panel and the queue work as with another computer's.

A room nobody controls does not play on: the app quitting stops the room it drives (Renderer.quit) or follows here
(RoomWatch.quit), unless another player controls it; a player that crashed, or lost the LAN, cannot: the headless service
does it then (RoomGuard). A phone asleep is not gone: what it drove goes on.

Known as CuteMusic's: a file served by one (/s/..., sonos.FileServer), a library's (/file?path=) or a player's
(/queue/.../file), an episode of a show subscribed to here, and any with the mark sonos.py leaves in its cover's address
(MARK: who gave it)."""

import os
import queue as _queue
import re
import threading
import time
import urllib.parse
from xml.etree import ElementTree

from PyQt6.QtCore import QObject, QTimer

from cutemusic import sonos, util
from cutemusic.library import Track
from cutemusic.util import log

MARK = '#cutemusic='            # + the name of the player that gave it, after the cover's address (never sent to its host)
DEV = 'sonos:'                  # + the room's id: the player followed
LOOK = 3                        # s between two looks for a room playing on its own
SEEN = 2                        # looks in a row a room is seen so before it is followed (one just started by a player)
START = 7                       # s after the start (a player takes up the room it drove itself before that, Renderer.hold)
QUEUE_AGAIN = 15                # s until the room's queue is read again
LOST = 8                        # looks in a row without an answer, or stopped, before it is no longer followed
PAGE = 100                      # songs of its queue read at a time
MOST = 1000

_DIDL = '{urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/}'
_DC = '{http://purl.org/dc/elements/1.1/}'
_UPNP = '{urn:schemas-upnp-org:metadata-1-0/upnp/}'


def marked(cover):
    """The cover's address with the mark of this player."""
    from cutemusic.sync import device_name
    return cover.split('#')[0] + MARK + urllib.parse.quote(device_name(), safe='') if cover else cover


def _items(didl):
    """[{title, artist, album, cover, by, uri, duration}] of a DIDL-Lite."""
    try:
        root = ElementTree.fromstring(didl or '<x/>')
    except ElementTree.ParseError:
        return []
    found = []
    for item in root.iter(_DIDL + 'item'):
        res = item.find(_DIDL + 'res')
        cover = (item.findtext(_UPNP + 'albumArtURI') or '').strip()
        # (some players give the cover through themselves: /getaa?...&u=<its address>)
        mark = re.search(r'#cutemusic=([^&\s]*)', urllib.parse.unquote(cover) if cover.startswith('/getaa') else cover)
        found.append(dict(title=item.findtext(_DC + 'title') or '', artist=item.findtext(_DC + 'creator') or '',
                          album=item.findtext(_UPNP + 'album') or '', cover=cover.split('#')[0] if cover.startswith('http') else '',
                          by=urllib.parse.unquote(mark.group(1)) if mark else '',
                          uri=(res.text or '').strip() if res is not None else '',
                          duration=sonos._seconds(res.get('duration')) if res is not None else 0))
    return found


def playing(address):
    """What the room at address (its group's head) plays from its queue: {state, uri, track, total, position,
    duration, item}; None when it plays something else (Spotify, a radio, a line in)."""
    transport = sonos._soap(address, 'AVTransport', 'GetTransportInfo', InstanceID=0).get('CurrentTransportState')
    media = sonos._soap(address, 'AVTransport', 'GetMediaInfo', InstanceID=0)
    if not (media.get('CurrentURI') or '').startswith('x-rincon-queue:'):
        return None
    info = sonos._soap(address, 'AVTransport', 'GetPositionInfo', InstanceID=0)
    try:
        track, total = int(info.get('Track') or 0), int(media.get('NrTracks') or 0)
    except ValueError:
        return None
    uri = info.get('TrackURI') or ''
    if not track or not uri.startswith(('http://', 'https://')):
        return None
    item = (_items(info.get('TrackMetaData')) or [{}])[0]
    return dict(state=transport, uri=uri, track=track, total=max(track, total), position=sonos._seconds(info.get('RelTime')),
                duration=sonos._seconds(info.get('TrackDuration')), item=item, at=time.time())


def given(uri):
    """Whether the address alone tells that a CuteMusic gave it: a file it serves, its library's, its queue's."""
    parts = urllib.parse.urlsplit(uri)
    query = urllib.parse.parse_qs(parts.query)
    return bool(re.match(r'/s/[\w-]{16}/.', parts.path) or
                (re.fullmatch(r'(/queue/[^/]+)?/file', parts.path) and query.get('path')) or parts.path.startswith('/file/'))


def same(one, other):
    """The same audio: two addresses of it, the client asking and the name shown aside."""
    def key(uri):
        parts = urllib.parse.urlsplit(uri or '')
        query = sorted((name, value) for name, value in urllib.parse.parse_qsl(parts.query) if name not in ('client', 'name'))
        return parts.netloc.lower(), urllib.parse.unquote(parts.path), query
    return bool(one and other) and (one == other or key(one) == key(other))


def _bare(uri):
    """An episode's address to look for: with http or https (a phone asks for the second), as decoded."""
    return urllib.parse.unquote(re.sub(r'^https?://', '', uri or ''))


def queue_of(address):
    """The room's queue: the _items of it, in order."""
    found = []
    while len(found) < MOST:
        answer = sonos._soap(address, 'ContentDirectory', 'Browse', ObjectID='Q:0', BrowseFlag='BrowseDirectChildren', Filter='*',
                             StartingIndex=len(found), RequestedCount=PAGE, SortCriteria='')
        page = _items(answer.get('Result'))
        found += page
        try:
            total = int(answer.get('TotalMatches') or 0)
        except ValueError:
            total = 0
        if not page or len(found) >= total:
            break
    return found


def track_of(window, item):
    """The Track of an item of a room's queue, as known here (GUI thread): an episode, a song of a library on the LAN, a
    song here by its tags; else one made of what the room tells, streamed from the same address."""
    uri = item.get('uri') or ''
    for show in window.podcasts.shows:
        for episode in window.podcasts.episodes(show['feed']):
            if same(episode.get('stream'), uri):
                return episode
    parts = urllib.parse.urlsplit(uri)
    relative = (urllib.parse.parse_qs(parts.query).get('path') or [''])[0] or \
        (urllib.parse.unquote(parts.path[len('/file/'):]) if parts.path.startswith('/file/') else '')
    tags = {'title': item.get('title') or '', 'artist': item.get('artist') or '', 'album': item.get('album') or '',
            'duration': float(item.get('duration') or 0)}
    if relative and given(uri):
        address = f'{parts.scheme}://{parts.netloc}'
        queued = re.match(r'/queue/([^/]+)/file', parts.path)
        library = urllib.parse.unquote(queued.group(1)) if queued else next(
            (entry.get('id') for entry in window.discovery.libraries.values() if entry.get('address', '').rstrip('/') == address), None)
        if library:
            found = window._refs().resolve(dict(library_id=library, rel=relative))
            if found is not None:
                return found
    title, artist = tags['title'].casefold(), tags['artist'].casefold()
    if title and given(uri):
        for track in list(window.local_tracks) + list(window.remote_tracks or []):
            if (track.get('title') or '').casefold() == title and (track.get('artist') or track.get('albumartist') or '').casefold() == artist \
                    and (not tags['duration'] or not track.get('duration') or abs(track['duration'] - tags['duration']) <= 2):
                return track
    # an episode of a show not subscribed to here, a song nobody here knows: by its address
    from cutemusic.library import AUDIO_EXTENSIONS
    from cutemusic.podcasts import _key, show_folder
    extension = os.path.splitext(parts.path)[1].lower()
    name = _key(uri, 16) + (extension if extension in AUDIO_EXTENSIONS else '.mp3')
    feed = f'{parts.scheme}://{parts.netloc}/'
    return Track(path=os.path.join(show_folder(feed), name), title=tags['title'] or os.path.basename(parts.path), artist=tags['artist'],
                 albumartist='', album=tags['album'], genres=['Podcast'], year=0, track=0, disc=0, duration=tags['duration'],
                 colors=[], podcast=feed, stream=uri, published=0, description='', image=item.get('cover') or '', link='')


def controllers(players, uuid, found):
    """(not in the GUI thread, unless quitting) Those of players (PlayerDiscovery's entries) that control the room whose
    group's head is uuid: it is their output, or they follow it as it goes on by itself. All asked at once."""
    from cutemusic.sync import remote_state
    heads = {name for name, room in found.items() if room['coordinator_uuid'] == uuid}
    controlling = []

    def ask(entry):
        state = remote_state(entry['address'])
        if state is None:
            return
        owner = state.get('owner', entry['dev'])
        if owner == DEV + uuid or (owner == entry['dev'] and
                                   sonos.room_of((state.get('output') or {}).get('output_id')) in heads):
            controlling.append(entry)
    threads = [threading.Thread(target=ask, args=(entry,), name='room controlled', daemon=True) for entry in players]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(3)
    return list(controlling)


class RoomGuard(QObject):
    """The headless service's (always there): a room playing a CuteMusic's queue whose player went away without stopping
    it (crashed, switched off, off the LAN) is stopped once nobody controls it for GONE looks in a row. Only a room whose
    player was seen controlling it from here, and was not a phone (asleep, it does not answer: not gone)."""

    LOOK = 15               # s
    GONE = 3                # looks

    def __init__(self, discovery, parent=None):
        super().__init__(parent)
        self.discovery = discovery
        self._last = {}             # a room's id: the player last seen controlling it
        self._alone = {}            # a room's id: looks in a row with nobody
        self._looking = False
        self._timer = QTimer(self, interval=self.LOOK * 1000)
        self._timer.timeout.connect(self._look)
        self._timer.start()

    def _look(self):
        if self._looking:
            return
        self._looking = True
        threading.Thread(target=self._run, args=(list(self.discovery.players.values()),), name='rooms guarded', daemon=True).start()

    def _run(self, players):
        try:
            self.look(players)
        except Exception:
            log.exception('[rooms] guard')
        finally:
            self._looking = False

    def look(self, players):
        found = sonos.rooms(fresh=True)
        for head, members in sonos.groups(found):
            room = found[head]
            uuid, name = room['coordinator_uuid'], ' + '.join(members)
            try:
                seen = playing(room['coordinator'])
            except sonos.SonosError:
                continue            # (not known: neither counted nor forgotten)
            if seen is None or seen['state'] not in ('PLAYING', 'TRANSITIONING') or not (seen['item'].get('by') or given(seen['uri'])):
                self._last.pop(uuid, None)
                self._alone.pop(uuid, None)
                continue
            now = controllers(players, uuid, found)
            if now:
                # (a computer rather than a phone, both there: the one whose going away can be told)
                last = next((entry for entry in now if not entry.get('mobile')), now[0])
                if (self._last.get(uuid) or {}).get('dev') != last['dev']:
                    log.info(f'[rooms] {name}: controlled by {last["name"]}')
                self._last[uuid] = last
                self._alone.pop(uuid, None)
                continue
            last = self._last.get(uuid)
            if last is None or last.get('mobile'):
                continue
            self._alone[uuid] = self._alone.get(uuid, 0) + 1
            if self._alone[uuid] == 1:
                log.info(f'[rooms] {name}: {last["name"]} gone, nobody controls it: stopped in {(self.GONE - 1) * self.LOOK} s if so still')
            if self._alone[uuid] >= self.GONE:
                try:
                    sonos._soap(room['coordinator'], 'AVTransport', 'Stop', InstanceID=0)
                except sonos.SonosError as e:
                    log.warning(f'[rooms] {name}: stop: {e}')       # (again at the next look)
                    continue
                log.info(f'[rooms] {name}: stopped, nobody controls it since {last["name"]} went away')
                self._last.pop(uuid, None)
                self._alone.pop(uuid, None)


class RoomPlayer(QObject):
    """A room as a player to follow: entry, for Mirror.follow. Looked at in a thread of its own; closed when no longer
    followed. why: what ended it (the window's thread: RoomWatch)."""

    own = True          # (controlled from this computer whatever the LAN may)

    def __init__(self, watch, head, room, seen):
        super().__init__(watch)
        from cutemusic.sync import _Handler, _Server
        self.watch, self.window, self.head = watch, watch.window, head
        self.rooms, self.address, self.uuid = room['group'], room['coordinator'], room['coordinator_uuid']
        self.name = self._named()
        self.by = seen['item'].get('by') or ''
        self.seen, self.tracks, self.uris, self.refs = seen, [], [], []
        self.seq = self.queue_seq = self._sent_queue_seq = 1
        self.volume, self.muted = 0.5, False
        self._subscribers, self._lock, self._closed = [], threading.Lock(), threading.Event()
        self._wake = threading.Event()
        self._stopped = 0
        self._missed, self._held = 0, 0.0           # _held: till when what was asked is shown, the room not doing it yet
        self._queue_read = 0.0
        self._server = _Server(('127.0.0.1', 0), _Handler)
        self._server.sync = self
        threading.Thread(target=self._server.serve_forever, name='room service', daemon=True).start()
        self.entry = dict(name=self.name, dev=DEV + self.uuid, address=f'http://127.0.0.1:{self._server.server_address[1]}',
                          control=True, room=head, by=self.by)

    def _named(self):
        return ' + '.join([self.head] + [name for name in self.rooms if name != self.head])

    def start(self):
        threading.Thread(target=self._run, name='room followed', daemon=True).start()

    def close(self):
        if self._closed.is_set():
            return
        self._closed.set()
        self._wake.set()
        with self._lock:
            subscribers, self._subscribers = self._subscribers, []
        for subscriber in subscribers:
            try:
                subscriber.put_nowait(None)
            except _queue.Full:
                pass
        server = self._server
        threading.Thread(target=lambda: (server.shutdown(), server.server_close()), name='room service ends', daemon=True).start()

    # the room (its thread)

    def _run(self):
        while not self._closed.is_set():
            try:
                self._look()
                self._missed = 0
            except sonos.SonosError as e:
                self._missed += 1
                if self._missed == 1:
                    log.info(f'[rooms] {self.name}: {e}')
            except Exception:
                log.exception(f'[rooms] {self.name}')
                self._missed += 1
            if self._missed >= LOST:
                self._end('not answering')
                return
            self._wake.wait(0.5 if time.time() < self._held else 1.0)
            self._wake.clear()

    def _end(self, why):
        if not self._closed.is_set():
            util.call_in_gui_thread(self.watch.ended, self, why)

    def _look(self):
        room = sonos.rooms().get(self.head)         # (looked for again when stale: rooms joined its group, or left it)
        if room is not None and room['coordinator_uuid'] == self.uuid and room['group'] != self.rooms:
            self.rooms = room['group']
            self.name = self.entry['name'] = self._named()
            log.info(f'[rooms] its group now: {self.name}')
        seen = playing(self.address)
        if self._closed.is_set():
            return
        if seen is None:
            self._end('plays something else now')
            return
        known = self.uris[seen['track'] - 1] if 0 < seen['track'] <= len(self.uris) else None
        if not same(known, seen['uri']) or time.monotonic() - self._queue_read > QUEUE_AGAIN or seen['total'] != len(self.uris):
            self._read_queue(seen)
            if not (0 < seen['track'] <= len(self.uris)) or not self.watch.ours(seen, self.by):
                self._end('plays something else now')
                return
        self._read_volume()
        stopped = seen['state'] == 'STOPPED' and time.time() > self._held
        self._stopped = self._stopped + 1 if stopped else 0         # (the end of its queue, or stopped: paused a while, then left)
        if self._stopped >= LOST:
            self._end('stopped')
            return
        if seen['state'] == 'TRANSITIONING':
            seen['state'] = self.seen['state']
        if time.time() < self._held and (seen['state'], abs(seen['position'] - self._position()) < 5) != (self.seen['state'], True):
            return                      # (asked for something, not there yet)
        # its whole seconds: kept as counted here while they agree (no jumping bar)
        if seen['state'] == self.seen['state'] and seen['track'] == self.seen['track'] and -0.2 <= self._position() - seen['position'] < 1.3:
            seen['position'], seen['at'] = self._position(), time.time()
        else:
            seen['position'] += 0.5 if seen['state'] == 'PLAYING' else 0
        changed = [seen[key] != self.seen[key] for key in ('state', 'track', 'total', 'uri')] != [False] * 4 or \
            abs(seen['position'] - self._position()) > 1
        self.seen = seen
        if changed:
            self._changed()

    def _read_queue(self, seen):
        items = queue_of(self.address)
        self._queue_read = time.monotonic()
        uris = [item['uri'] for item in items]
        if 0 < seen['track'] <= len(uris) and not uris[seen['track'] - 1]:
            uris[seen['track'] - 1] = seen['uri']
        if uris == self.uris:
            return
        by = next((item['by'] for item in items if item['by']), self.by)
        done = threading.Event()

        def resolve():      # (the libraries, the podcasts: the window's)
            try:
                tracks = [track_of(self.window, item) for item in items]
                refs = [self.window.track_ref(track) for track in tracks]
                self.tracks, self.refs, self.uris, self.by = tracks, refs, uris, by
                self.entry['by'] = by
                self.queue_seq += 1
            finally:
                done.set()
        util.call_in_gui_thread(resolve)
        done.wait(10)
        self._changed()

    def _read_volume(self):
        from cutemusic.player import room_position
        if time.time() < self._held:
            return
        service, what = ('GroupRenderingControl', 'Group') if len(self.rooms) > 1 else ('RenderingControl', '')
        more = {} if what else dict(Channel='Master')
        volume = sonos._soap(self.address, service, f'Get{what}Volume', InstanceID=0, **more).get('CurrentVolume')
        muted = sonos._soap(self.address, service, f'Get{what}Mute', InstanceID=0, **more).get('CurrentMute')
        try:
            told = (round(room_position(int(volume)), 3), muted == '1')
        except (TypeError, ValueError):
            return
        if told != (self.volume, self.muted):
            self.volume, self.muted = told
            self._changed()

    def _position(self):
        seen = self.seen
        return seen['position'] + (time.time() - seen['at'] if seen['state'] == 'PLAYING' else 0)

    # as PlayerSync, for sync._Handler (its threads)

    def ask(self, function, *args):
        return function(*args)

    def info(self):
        rows = [('Sonos', self.name), ('Started by', self.by or 'another AG CuteMusic'),
                ('Driven by', 'Nobody: the room goes on with its queue by itself'),
                ('Its queue', f'{self.seen["track"]} of {len(self.uris) or self.seen["total"]}'), ('Fetched by the room from', self.seen['uri'])]
        return [['The room', [list(row) for row in rows]]]

    def state(self, outputs=False):
        now, seen, index = time.time(), self.seen, self.seen['track'] - 1
        track = self.tracks[index] if 0 <= index < len(self.tracks) else None
        item = seen['item']
        told = dict(seq=self.seq, device=self.entry['dev'], name=self.name, control=True, owner=self.entry['dev'],
                    output=dict(device_id=self.entry['dev'], output_id=sonos.output_name(self.head)),
                    state='playing' if seen['state'] == 'PLAYING' else 'paused', anchor=dict(pos=round(self._position(), 3), at=now),
                    duration=seen['duration'] or float((track or {}).get('duration') or 0), index=index, shuffle=False, repeat=False,
                    volume=self.volume, muted=self.muted, queue_seq=self.queue_seq, queue=self.refs, waiting='', by=self.by,
                    track={key: (track or item).get(key) for key in ('title', 'artist', 'albumartist', 'album', 'year', 'duration')})
        if outputs:
            told.update(outputs=[sonos.output_name(self.head)], kinds={sonos.output_name(self.head): 'speaker'})
        return told

    def live(self, first):
        return {}

    def path(self, index):
        return None

    def subscribe(self):
        subscriber = _queue.Queue(maxsize=100)
        with self._lock:
            self._subscribers.append(subscriber)
        return subscriber

    def unsubscribe(self, subscriber):
        with self._lock:
            if subscriber in self._subscribers:
                self._subscribers.remove(subscriber)

    def _changed(self):
        self.seq += 1
        state = self.state()
        events = [('state', {key: value for key, value in state.items() if key != 'queue'})]
        if self.queue_seq != self._sent_queue_seq:
            self._sent_queue_seq = self.queue_seq
            events.append(('queue', dict(seq=state['seq'], queue_seq=state['queue_seq'], queue=state['queue'], index=state['index'])))
        with self._lock:
            subscribers = list(self._subscribers)
        for subscriber in subscribers:
            try:
                subscriber.put_nowait(events)
            except _queue.Full:
                self.unsubscribe(subscriber)

    def _show(self, **now):
        """What was asked, shown at once; the room's own again when it does it, or in 4 s."""
        self._held = time.time() + 4
        self.seen = dict(self.seen, position=self._position(), at=time.time())
        self.seen.update(now)
        self._changed()
        self._wake.set()

    def command(self, command, who=None):
        """(in the service's thread) Done on the room."""
        op = command.get('op') if isinstance(command, dict) else None

        def ask(action, **args):
            sonos._soap(self.address, 'AVTransport', action, InstanceID=0, **args)
        log.info(f'[rooms] {self.name}: {op}')
        try:
            if op == 'toggle':
                op = 'pause' if self.seen['state'] == 'PLAYING' else 'play'
            if op == 'play':
                ask('Play', Speed=1)
                self._show(state='PLAYING')
            elif op == 'pause':
                ask('Pause')
                self._show(state='PAUSED_PLAYBACK')
            elif op == 'seek':
                position = max(0.0, float(command.get('pos') or 0))
                ask('Seek', Unit='REL_TIME', Target=sonos._clock(position))
                self._show(position=position)
            elif op in ('next', 'previous', 'jump'):
                track = (int(command.get('position')) + 1 if op == 'jump' else self.seen['track'] + 1 if op == 'next' else
                         self.seen['track'] if self._position() > 3 else max(1, self.seen['track'] - 1))
                if not 0 < track <= len(self.uris):
                    return dict(ok=False, error='the end of its queue')
                ask('Seek', Unit='TRACK_NR', Target=track)
                if self.seen['state'] != 'PLAYING':
                    ask('Play', Speed=1)
                self._show(track=track, position=0.0, uri=self.uris[track - 1], state='PLAYING', duration=0,
                           item=dict(self.tracks[track - 1], by=self.by))
            elif op in ('volume', 'mute'):
                from cutemusic.player import room_level
                service, what = ('GroupRenderingControl', 'Group') if len(self.rooms) > 1 else ('RenderingControl', '')
                more = {} if what else dict(Channel='Master')
                if op == 'volume':
                    self.volume = max(0.0, min(1.0, float(command.get('value'))))
                    sonos._soap(self.address, service, f'Set{what}Volume', InstanceID=0, **more, DesiredVolume=room_level(self.volume))
                else:
                    self.muted = bool(command.get('muted'))
                    sonos._soap(self.address, service, f'Set{what}Mute', InstanceID=0, **more, DesiredMute=int(self.muted))
                self._show()
            else:
                return dict(ok=False, error=f'not on a room: {op}')
        except sonos.SonosError as e:
            return dict(ok=False, error=str(e))
        except (TypeError, ValueError):
            return dict(ok=False, error=f'{op}: no value')
        return dict(ok=True)


class RoomWatch(QObject):
    """Looks for a room going on by itself while nothing plays here and nobody is followed, and follows it."""

    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self.room = None                # the RoomPlayer followed
        self._started = time.monotonic()
        self._seen = {}                 # a room's id: looks in a row
        self._left = set()              # the rooms left here by hand: not followed again till they stop
        self._looking = False
        self._streams = set()           # the episodes' addresses of the shows subscribed to
        self._streams_of = None
        window.mirror.following.connect(self._following)
        self._timer = QTimer(self, interval=LOOK * 1000)
        self._timer.timeout.connect(self._look)
        self._timer.start()

    def stop(self):
        self._timer.stop()
        if self.room is not None:
            self.room.close()
            self.room = None

    def quit(self):
        """The app quits while it follows a room going on by itself: the room stopped, unless another player controls it."""
        room = self.room
        if room is None or room.seen['state'] != 'PLAYING':
            return
        others = controllers(list(self.window.player_discovery.players.values()), room.uuid, sonos.rooms())
        if others:
            log.info(f'[rooms] {room.name}: goes on, controlled by {", ".join(entry["name"] for entry in others)}')
            return
        try:
            sonos._soap(room.address, 'AVTransport', 'Stop', timeout=3, InstanceID=0)
            log.info(f'[rooms] {room.name}: stopped, nobody controls it any more')
        except sonos.SonosError as e:
            log.warning(f'[rooms] {room.name}: not stopped: {e}')

    def _idle(self):
        renderer = self.window.player._renderer
        if renderer is not None and renderer.holding():     # (it looks for its own queue there first)
            return False
        return self.window.player.state != 'playing' and not self.window.mirror.active and not self.window._waiting_text

    def _look(self):
        if self._looking or not self._idle() or time.monotonic() - self._started < START:
            return
        shows = [(show['feed'], show.get('read')) for show in self.window.podcasts.shows]
        if shows != self._streams_of:
            self._streams_of = shows
            self._streams = {_bare(episode.get('stream')) for feed, _ in shows
                             for episode in self.window.podcasts.episodes(feed)}
        self._looking = True
        threading.Thread(target=self._search, name='rooms', daemon=True).start()

    def ours(self, seen, by=''):
        """Whether a CuteMusic gave the room what it plays."""
        return bool(seen['item'].get('by') or by or given(seen['uri']) or _bare(seen['uri']) in self._streams)

    def _search(self):
        found = None
        try:
            rooms = sonos.rooms(fresh=True)
            alive = set()
            for head, members in sonos.groups(rooms):
                room = rooms[head]
                uuid = room['coordinator_uuid']
                try:
                    seen = playing(room['coordinator'])
                except sonos.SonosError:
                    continue
                if seen is None or seen['state'] != 'PLAYING' or not self.ours(seen) or self.window._room_driven(head):
                    if seen is None or seen['state'] != 'PLAYING':
                        self._left.discard(uuid)
                    continue
                alive.add(uuid)
                self._seen[uuid] = self._seen.get(uuid, 0) + 1
                if self._seen[uuid] >= SEEN and uuid not in self._left and found is None:
                    found = head, room, seen
            self._seen = {uuid: count for uuid, count in self._seen.items() if uuid in alive}
        except Exception:
            log.exception('[rooms] looking')
        finally:
            util.call_in_gui_thread(self._searched, found)

    def _searched(self, found):
        self._looking = False
        if found is None or not self._idle():
            return
        head, room, seen = found
        self.room = RoomPlayer(self, head, room, seen)
        by = f', started by {self.room.by}' if self.room.by else ''
        log.info(f'[rooms] {self.room.name} plays {seen["item"].get("title") or seen["uri"]}{by}, driven by nobody: followed')
        self.room.start()
        self.window.mirror.follow(self.room.entry, dict(output=dict(output_id=sonos.output_name(head))))

    def _following(self, name):
        """The mirror follows something else now, or nothing: the room left as it is."""
        room, mirror = self.room, self.window.mirror
        if room is not None and (not mirror.active or mirror.entry['dev'] != room.entry['dev']):
            if not mirror.active:
                self._left.add(room.uuid)
            self.room = None
            room.close()

    def ended(self, room, why):
        if room is self.room:
            log.info(f'[rooms] {room.name}: {why}: no longer followed')
            self.window.mirror.stop()
            self._left.discard(room.uuid)
            self.window.browser.status.setText(f'{room.name}: {why}')

    # Asked of the room what it cannot do by itself (other songs, another output, its queue edited): taken over first

    def take(self, drive=True):
        """The room's queue this computer's own now (its tracks, their place, the position, playing); drive: played on
        there from here, as it is."""
        room, window = self.room, self.window
        if room is None or not room.tracks:
            return None
        tracks, index, position = list(room.tracks), room.seen['track'] - 1, room._position()
        playing_ = room.seen['state'] == 'PLAYING'
        window.room_sent = {track.path: uri for track, uri in zip(tracks, room.uris)}
        address, name = room.address, sonos.output_name(room.head)
        window.mirror.stop(quiet=True)
        window.mirror.following.emit('')
        window.show_followed_volume(window.player._volume, window.player.muted)
        window.queue.set(tracks, index)
        window._update_track(window.queue.current)
        if drive:
            log.info(f'[rooms] {room.name}: driven from here now')
            window._set_own_output(name)
            window.player.hold_file(window.queue.current.path, position, at_once=True)
            window._position_seconds = position
            window._prepare_next()
        return dict(tracks=tracks, index=index, position=position, playing=playing_, address=address)

    @staticmethod
    def pause(address):
        def run():
            try:
                sonos._soap(address, 'AVTransport', 'Pause', InstanceID=0)
            except sonos.SonosError as e:
                log.info(f'[rooms] pause: {e}')
        threading.Thread(target=run, name='room paused', daemon=True).start()
