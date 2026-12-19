"""Info about what is playing (Cmd+I, Ctrl+I; View -> Info, the (i) of the play bar): where the music comes from, the file's or
the stream's format, how it is decoded and what the output is given, where the meters' levels, the cover and the lyrics
come from. Following another player: what that one tells of it (GET /player/info, sync.py) and what is shown here.

facts(): what the window and the player know, taken in the GUI thread; sections(): the rest read in a thread (the file,
the pipeline, the other player) -> [(section, [(label, value)])].
"""

import html
import json
import os
import re
import threading
import time
import urllib.parse

from PyQt6.QtCore import Qt, QTimer
from PyQt6.QtGui import QFont, QImage, QPixmap, QTextOption
from PyQt6.QtWidgets import QApplication, QDialog, QFrame, QHBoxLayout, QLabel, QPushButton, QTextBrowser, QVBoxLayout

from cutemusic import util
from cutemusic.util import log


__all__ = ['InfoPanel', 'facts', 'sections', 'played']


LOOK = 1000             # ms between two looks, while the panel is open
AGAIN = 5               # s before what was not found (a cover, lyrics), or another player's answer, is asked again
COVER = 96              # the cover's side


def _khz(rate):
    return f'{rate / 1000:g} kHz'


def _channels(count):
    return {1: 'mono', 2: 'stereo'}.get(count, f'{count} channels')


def _kbps(bitrate):
    return f'{round(bitrate / 1000)} kbit/s'


def _size(size):
    return f'{size / 1e9:.2f} GB' if size >= 1e9 else f'{size / 1e6:.1f} MB' if size >= 1e5 else f'{size / 1e3:.1f} kB'


def _clock(seconds):
    seconds = int(seconds or 0)
    return (f'{seconds // 3600}:{seconds // 60 % 60:02d}' if seconds >= 3600 else f'{seconds // 60}') + f':{seconds % 60:02d}'


def _sound(caps):
    """{rate, channels, format} of raw audio (Player.technical), as text."""
    found = re.match(r'([SUF])(\d+)(?:_(\d+))?', caps.get('format') or '')
    parts = [_khz(caps['rate'])] if caps.get('rate') else []
    if found:
        parts.append(f'{found.group(2)}-bit' + (' float' if found.group(1) == 'F' else ''))
    if caps.get('channels'):
        parts.append(_channels(caps['channels']))
    return ', '.join(parts)


# In the GUI thread

def facts(window):
    """What the window and the player know now."""
    from cutemusic.sonos import label
    player, mirror = window.player, window.mirror
    track = window.track_shown
    following = mirror.active
    state = mirror.state if following else player.state
    known = dict(track=dict(track) if track is not None else None, title=track.display_title if track is not None else '',
                 state=state, position=window._position_seconds, duration=window._duration, root=window.root,
                 following=dict(mirror.entry) if following else None, levels=None)
    if track is None:
        return known
    if following:
        known.update(levels=mirror.levels_told(), output=label(mirror.output or 'System default'),
                     together=window.together.status if window.together.on else None)
        return known
    known.update(library=_library(window, track), negative=window._is_negative(track), output=label(player.output or 'System default'),
                 volume=window.volume.value(), muted=player.muted, player=player,
                 room=player._renderer.describe() if player.remote_output else None)
    if player.remote_output:
        from cutemusic.levels import origin
        known['levels'] = 'Being worked out here from its stream' if player._renderer.levels is not None and \
            getattr(player._renderer, 'levels_partial', False) else origin(track.path) if player._renderer.levels is not None else 'None yet: looked for here and on the LAN'
    elif state == 'stopped':
        known['levels'] = 'Measured as it plays'
    elif player._levels_missed:
        known['levels'] = 'None: no levels from the sound playing (the meters are dead)'
    else:
        known['levels'] = 'Live: measured from the sound as it plays'
    return known


def _library(window, track):
    """The name of the library on the LAN (or away) a song comes from; '' for this computer's."""
    if not track.get('remote'):
        return ''
    identifier = track.get('library')
    if '/queue/' in track['remote']:            # (handed over: from that player itself)
        host = urllib.parse.urlsplit(track['remote']).hostname
        return next((entry['name'] for entry in window.player_discovery.players.values()
                     if urllib.parse.urlsplit(entry['address']).hostname == host), host)
    from cutemusic.sharing import known_libraries
    found = next((entry for entry in window.discovery.libraries.values() if entry.get('id') == identifier), None)
    if found is None and (window.remote or {}).get('id') == identifier:
        found = window.remote
    return (found or known_libraries().get(identifier) or {}).get('name') or urllib.parse.urlsplit(track['remote']).hostname or ''


# In a thread

def _source(known, shared=False):
    """Where the music comes from. shared: told to another player (the file's name, not its place here)."""
    track, rows = known['track'], []
    path, here = track['path'], os.path.isfile(track['path'])
    if track.get('podcast'):
        rows.append(('From', f'Podcast, {track.get("album") or ""}: ' + ('fetched, played from the file here' if here else
                                                                       'streamed from the Internet')))
    elif track.get('remote'):
        from cutemusic.sharing import on_lan
        address = urllib.parse.urlsplit(track['remote'])
        where = 'on the LAN' if on_lan(track['remote']) else 'on the Internet'
        rows.append(('From', f'{known["library"]} {where}: ' + ('fetched, played from the copy kept here' if here else
                                                                'fetched as it is needed')))
        rows.append(('Server', f'{address.scheme}://{address.netloc}'))
        rows.append(('Path there', track.get('rel') or ''))
    else:
        rows.append(('From', "This computer's negatives" if known.get('negative') else
                     "This computer's library" if os.path.abspath(path).startswith(os.path.abspath(known['root'] or path) + os.sep)
                     else 'This computer, outside the music folder'))
    if here:
        rows.append(('File', os.path.basename(path) if shared else path))
    if track.get('stream'):
        stream = known.get('stream') or {}
        rows.append(('Address', track['stream']))
        if stream.get('resolved') and stream['resolved'] != track['stream']:
            rows.append(('Sent on to', stream['resolved']))
        if stream.get('size'):
            rows.append(('Received', f'{_size(stream["position"])} of {_size(stream["size"])}'
                         if stream.get('position') is not None else _size(stream['size'])))
        rows.append(('Feed', track.get('podcast') or ''))
    return [(label, value) for label, value in rows if value]


def _format(known, technical):
    """The file's own format; a stream's as the pipeline finds it."""
    from cutemusic.library import LOSSLESS, file_details
    track, rows = known['track'], []
    details = file_details(track['path']) or {}
    tags, encoded = technical.get('tags') or {}, technical.get('encoded') or {}
    codec = details.get('codec') or tags.get('codec') or ''
    extension = os.path.splitext(track['path'])[1].lower()
    if codec:
        lossless = codec == 'ALAC' or extension in LOSSLESS and extension != '.alac'
        rows.append(('Codec', codec + (', lossless' if lossless else '')))
    if tags.get('container') and not tags['container'].endswith(' tag'):       # (an MP3's "ID3 tag" is none)
        rows.append(('Container', tags['container']))
    bitrate = details.get('bitrate') or tags.get('bitrate')
    if not bitrate and details.get('size') and known.get('duration'):
        bitrate = details['size'] * 8 / known['duration']
    if bitrate:
        rows.append(('Bit rate', _kbps(bitrate)))
    rate = details.get('rate') or encoded.get('rate') or (technical.get('decoded') or {}).get('rate')
    if rate:
        rows.append(('Sample rate', _khz(rate)))
    if details.get('bits') and (codec == 'ALAC' or extension in LOSSLESS):      # (a lossy codec has none of its own)
        rows.append(('Bit depth', f'{details["bits"]}-bit'))
    channels = details.get('channels') or encoded.get('channels') or (technical.get('decoded') or {}).get('channels')
    if channels:
        rows.append(('Channels', _channels(channels)))
    if tags.get('encoder'):
        rows.append(('Encoder', tags['encoder']))
    if known.get('duration'):
        rows.append(('Duration', _clock(known['duration'])))
    if details.get('size'):
        rows.append(('Size', _size(details['size'])))
    return rows, rate


def _playback(known, technical, rate):
    rows = []
    if known.get('room'):
        from cutemusic import sonos
        path = known['track']['path']
        rows.append(('Played by', known['room']))
        rows.append(('Decoded by', 'the Sonos room itself'))
        if os.path.isfile(path) and sonos._needs_transcoding(path, sonos._info(path)):
            rows.append(('Converted', 'to FLAC, 16-bit, first: the room cannot play this format'))
    else:
        if technical.get('decoder'):
            rows.append(('Decoder', technical['decoder']))
        if technical.get('decoded'):
            rows.append(('Decoded as', _sound(technical['decoded'])))
        rows.append(('Output', known['output'] + (f' ({technical["sink"]})' if technical.get('sink') else '')))
        given = technical.get('given')
        if given:
            same = rate and given.get('rate') and given['rate'] != rate
            rows.append(('Output is given', _sound(given) + (f' (resampled from {_khz(rate)})' if same else '')))
        if 'processing' in technical:
            rows.append(('Processing', ', '.join(technical['processing']) or 'None'))
    rows.append(('Volume', 'Muted' if known.get('muted') else f'{known["volume"]} %'))
    return rows


def played(known):
    """The sections another player following this one is told (GET /player/info): where the music comes from, its format,
    how it is played here."""
    if known['track'] is None:
        return []
    technical = _technical(known)
    rows, rate = _format(known, technical)
    return [(title, rows) for title, rows in (('Music', _source(known, shared=True)), ('Format', rows),
                                              ('Playback', _playback(known, technical, rate))) if rows]


def _technical(known):
    player = known.get('player')
    technical = player.technical() if player is not None and not known.get('room') and known['state'] != 'stopped' else {}
    known['stream'] = technical.get('stream')
    return technical


class _Found(object):
    """What is read once for a song: its cover, its lyrics; not found, looked for again after a while (they may come)."""

    def __init__(self):
        self._kept = {}

    def get(self, key, read):
        value, at = self._kept.get(key, (None, 0))
        if value is None and time.monotonic() - at > AGAIN:
            if len(self._kept) > 20:
                self._kept.clear()
            value = read()
            self._kept[key] = value, time.monotonic()
        return value


def _cover(track):
    """(where it is from, the QImage) or None."""
    from cutemusic.library import read_artist_image, read_cover
    from cutemusic.online import cached_cover
    data, path = read_cover(track)
    where = 'In the file'
    if path is not None:
        where = (f'Online lookup, kept in {path}' if path == cached_cover(track) else
                 f'The podcast\'s, kept in {path}' if track.get('podcast') else path)
    elif data is None:
        path = read_artist_image(track)
        where = f'No cover: the artist\'s picture, {path}'
    image = QImage.fromData(data) if data else QImage(path) if path else QImage()
    if image.isNull():
        return None
    size = len(data) if data else os.path.getsize(path)
    return where, f'{image.width()} × {image.height()}, {_size(size)}', image.scaled(
        COVER * 2, COVER * 2, Qt.AspectRatioMode.KeepAspectRatio, Qt.TransformationMode.SmoothTransformation)


def _lyrics(track):
    from cutemusic.library import _embedded_lyrics, _real_lyrics, parse_lrc, read_lyrics
    text = read_lyrics(track)
    if not text:
        return None
    synced = 'synced' if parse_lrc(text) else 'not synced'
    base = os.path.splitext(track['path'])[0]
    beside = next((base + extension for extension in ('.lrc', '.LRC', '.txt') if os.path.isfile(base + extension)), None)
    if beside:
        return f'{beside} ({synced})'
    embedded = _embedded_lyrics(track['path'])
    if embedded and _real_lyrics(embedded):
        return f'In the file ({synced})'
    from cutemusic.online import cached_lyrics
    return f'Online lookup ({synced})' if text == cached_lyrics(track) else "The file's markers"


def _asked(address):
    """What the player followed tells of what it plays: its sections; a text why not."""
    import urllib.error
    from cutemusic.sync import _get
    try:
        with _get(address, '/player/info', timeout=4) as response:
            told = json.loads(response.read(1024 * 1024)).get('sections')
        return [(str(title), [(str(label), str(value)) for label, value in rows]) for title, rows in told]
    except urllib.error.HTTPError as e:
        return 'It does not tell (an older version)' if e.code == 404 else f'It does not tell: {e}'
    except Exception as e:
        return f'Not answering: {e}'


def sections(known, found):
    """([(section, [(label, value)])], the cover's image or None). found: a _Found kept between two looks."""
    from cutemusic.library import Track
    if known['track'] is None:
        return [], None
    track, told = Track(known['track']), []
    entry = known['following']
    if entry is not None:
        rows = [('Plays it', f'{entry["name"]}, {urllib.parse.urlsplit(entry["address"]).netloc}'), ('Output', known['output'])]
        if known.get('together'):
            rows.append(('Played here too', known['together']))
        told.append(('Following another player', rows))
        answer = found.get(('player', entry['address'], track.path, int(time.monotonic() / AGAIN)), lambda: _asked(entry['address']))
        if isinstance(answer, str):
            rows.append(('Its details', answer))
        else:
            told += [(f'{title}, on {entry["name"]}', rows) for title, rows in answer or []]
    else:
        technical = _technical(known)
        rows, rate = _format(known, technical)
        told += [('Music', _source(known)), ('Format', rows), ('Playback', _playback(known, technical, rate))]
    cover = found.get(('cover', track.path), lambda: _cover(track))
    shown = [('Level meters', known['levels'] or 'None yet'), ('Cover', f'{cover[0]} ({cover[1]})' if cover else 'None')]
    if track.get('image'):
        shown.append(("Cover's address", track['image']))
    shown.append(('Lyrics', found.get(('lyrics', track.path), lambda: _lyrics(track)) or 'None'))
    told.append(('What is shown', shown))
    return [(title, rows) for title, rows in told if rows], cover[2] if cover else None


# The panel

class InfoPanel(QDialog):
    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self._found = _Found()
        self._looking = False
        self._told = None           # what is shown: [(section, rows)]
        self._page = ''
        self._picture = None
        self.setWindowTitle('Info')
        self.resize(540, 640)
        layout = QVBoxLayout(self)
        top = QHBoxLayout()
        top.setSpacing(12)
        self.cover = QLabel()
        self.cover.setFixedSize(COVER, COVER)
        self.cover.setAlignment(Qt.AlignmentFlag.AlignCenter)
        top.addWidget(self.cover)
        names = QVBoxLayout()
        self.title, self.by, self.at = QLabel(), QLabel(), QLabel()
        font = QFont(self.title.font())
        font.setPointSizeF(font.pointSizeF() * 1.2)
        font.setBold(True)
        self.title.setFont(font)
        names.addStretch(1)
        for label in (self.title, self.by, self.at):
            label.setTextFormat(Qt.TextFormat.PlainText)
            label.setWordWrap(True)
            label.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
            names.addWidget(label)
        names.addStretch(1)
        top.addLayout(names, 1)
        layout.addLayout(top)
        self.page = QTextBrowser()
        self.page.setFrameShape(QFrame.Shape.NoFrame)
        self.page.setOpenLinks(False)
        self.page.setWordWrapMode(QTextOption.WrapMode.WrapAtWordBoundaryOrAnywhere)      # (addresses, paths)
        layout.addWidget(self.page, 1)
        row = QHBoxLayout()
        row.addStretch(1)
        self.copy_button = QPushButton('Copy all')
        self.copy_button.clicked.connect(lambda: QApplication.clipboard().setText(self.text()))
        close = QPushButton('Close')
        close.clicked.connect(self.close)
        for button in (self.copy_button, close):
            button.setAutoDefault(False)
            row.addWidget(button)
        layout.addLayout(row)
        self.timer = QTimer(self, interval=LOOK)
        self.timer.timeout.connect(self.look)

    def showEvent(self, event):
        super().showEvent(event)
        self.look()
        self.timer.start()

    def hideEvent(self, event):
        self.timer.stop()
        super().hideEvent(event)

    def look(self):
        """What plays now: what the window knows, then the rest in a thread (a disk, the pipeline, the LAN may wait)."""
        if self._looking or not self.isVisible():
            return
        self._looking = True
        known = facts(self.window)

        def read():
            answer = None
            try:
                answer = sections(known, self._found)
            except Exception:
                log.exception('[info]')
            util.call_in_gui_thread(self._read, known, answer)
        threading.Thread(target=read, name='info', daemon=True).start()

    def _read(self, known, answer):
        self._looking = False
        if answer is None:
            return
        told, picture = answer
        track = known['track']
        self.title.setText(known['title'] or 'Nothing is playing')
        self.by.setText(' — '.join(text for text in ((track or {}).get('artist') or (track or {}).get('albumartist'), (track or {}).get('album')) if text))
        self.at.setText(f'{known["state"].capitalize()}, {_clock(known["position"])}'
                        + (f' of {_clock(known["duration"])}' if known.get('duration') else '') if track else '')
        if picture is not self._picture or (picture is None and self.cover.text() == ''):
            self._picture = picture
            if picture is None:
                self.cover.setText('No cover' if track else ' ')
            else:
                pixmap = QPixmap.fromImage(picture)
                pixmap.setDevicePixelRatio(2.0)
                self.cover.setPixmap(pixmap)
        self._told = told
        self.copy_button.setEnabled(bool(told))
        self._show()

    def _show(self):
        dim = self.palette().color(self.palette().ColorRole.PlaceholderText).name()
        page = '<table width="100%" cellspacing="0" cellpadding="3">'
        for title, rows in self._told:
            page += f'<tr><td colspan="2"><br><b>{html.escape(title)}</b></td></tr>'
            page += ''.join(f'<tr><td width="130" style="color: {dim}">{html.escape(label)}</td><td>{html.escape(value)}</td></tr>'
                            for label, value in rows)
        page += '</table>'
        if page == self._page or self.page.textCursor().hasSelection():      # (being selected, to copy: left alone)
            return
        self._page = page
        bar = self.page.verticalScrollBar()
        scrolled = bar.value()
        self.page.setHtml(page)
        bar.setValue(scrolled)

    def text(self):
        """All of it as plain text (a report to send)."""
        lines = [line for line in (self.title.text(), self.by.text(), self.at.text()) if line]
        for title, rows in self._told or []:
            lines += ['', title] + [f'  {label}: {value}' for label, value in rows]
        return '\n'.join(lines) + '\n'
