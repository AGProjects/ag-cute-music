"""Sonos rooms as outputs (doc/sonos.md): the music goes on there as a file the room fetches, not as a stream.

Sonos players are UPnP renderers: told a URL (AVTransport's SetAVTransportURI), they fetch the file themselves and
play it, so what reaches them is the file as it is (bit-perfect, no capture, no lag added). A room is chosen as
an output named "Sonos: <room>" (Player.set_output): the playbin is left at NULL and a Renderer drives the room
instead -- play, pause, seek, volume and mute as SOAP calls, the position and the end of a song read back every
POLL s. The window does not know the difference: the Player's signals are the same (started, finished, position,
state_changed), the queue moves on at each end (no gapless: a short gap between songs, Sonos fetching the next).

- Rooms: SSDP (ZonePlayer:1) finds the players, one's ZoneGroupTopology tells the rooms, their groups and their
  coordinators (a stereo pair is one room; a room grouped with others is played through its group's coordinator:
  the whole group plays). Hosts may be named by hand too (settings sonos/hosts, CUTEMUSIC_SONOS_HOSTS: a few IP
  addresses, comma separated), for networks where multicast does not pass (a VPN).
- Files: served by a FileServer of this module (port 47103, else any free one) to the Sonos players only, each
  file under a random token, with Range. Formats Sonos does not play (Opus, APE, WavPack, DSD...) and rates over
  48 kHz are transcoded first to FLAC (16 bit, 44.1 or 48 kHz) into ~/.ag-cute-music/sonos/ (the last KEEP kept).
- Meters: the room gives no levels; the song's precomputed ones (levels.py) are shown at the position the room
  reports, as a follower shows another player's. No spectrum.
- Volume: the room's own (0..100, Sonos's scale is already as heard), its group's when grouped. The room's volume
  is reported when it is chosen and when it changes there (the Sonos app), so the window's slider follows it.
"""

import hashlib
import os
import queue as _queue
import re
import secrets
import socket
import socketserver
import http.server
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ElementTree
from xml.sax.saxutils import escape

from PyQt6.QtCore import QObject, pyqtSignal

from cutemusic import util
from cutemusic.util import log


__all__ = ['PREFIX', 'room_of', 'output_name', 'rooms', 'refresh', 'Renderer', 'SonosError']


PREFIX = 'Sonos: '
PORT = 47103
POLL = 0.5              # s between two looks at the room while playing (2 s otherwise)
VOLUME_LOOK = 4         # every so many looks: the room's volume (changed in the Sonos app)
STALE = 30              # s a list of rooms is fresh
KEEP = 20               # transcoded files kept
PLAYABLE = {'.mp3', '.m4a', '.mp4', '.aac', '.flac', '.ogg', '.oga', '.wav', '.aif', '.aiff'}
MAX_RATE = 48000

SERVICES = {
    'AVTransport': ('/MediaRenderer/AVTransport/Control', 'urn:schemas-upnp-org:service:AVTransport:1'),
    'RenderingControl': ('/MediaRenderer/RenderingControl/Control', 'urn:schemas-upnp-org:service:RenderingControl:1'),
    'GroupRenderingControl': ('/MediaRenderer/GroupRenderingControl/Control',
                              'urn:schemas-upnp-org:service:GroupRenderingControl:1'),
    'ZoneGroupTopology': ('/ZoneGroupTopology/Control', 'urn:schemas-upnp-org:service:ZoneGroupTopology:1'),
}

UPNP_ERRORS = {'701': 'transition not available', '711': 'illegal seek target', '714': 'format not supported',
               '716': 'file not found', '800': 'not the group\'s coordinator', '402': 'invalid arguments'}


class SonosError(Exception):
    def __init__(self, text, unreachable=False):
        super().__init__(text)
        self.unreachable = unreachable      # the room, not the file: it is lost (paused), not skipped


def room_of(name):
    """The room of an output's name ("Sonos: Bedroom" -> "Bedroom"), None when it is not a Sonos room."""
    return name[len(PREFIX):] if isinstance(name, str) and name.startswith(PREFIX) and len(name) > len(PREFIX) else None


def output_name(room):
    return PREFIX + room


# SOAP

def _soap(address, service, action, timeout=5, **arguments):
    """{name: text} of action's response; SonosError on a UPnP error or when the player cannot be reached."""
    path, urn = SERVICES[service]
    body = ''.join(f'<{key}>{escape(str(value))}</{key}>' for key, value in arguments.items())
    envelope = ('<?xml version="1.0" encoding="utf-8"?>'
                '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
                's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
                f'<u:{action} xmlns:u="{urn}">{body}</u:{action}></s:Body></s:Envelope>')
    request = urllib.request.Request(f'http://{address}:1400{path}', data=envelope.encode('utf-8'),
                                     headers={'Content-Type': 'text/xml; charset="utf-8"',
                                              'SOAPACTION': f'"{urn}#{action}"'})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = response.read()
    except urllib.error.HTTPError as e:
        code = re.search(rb'<errorCode>(\d+)</errorCode>', e.read() or b'')
        code = code.group(1).decode() if code else str(e.code)
        raise SonosError(f'{action}: {UPNP_ERRORS.get(code, "error")} ({code})') from None
    except (OSError, ValueError) as e:
        raise SonosError(f'{action}: {address} not reachable ({e})', unreachable=True) from None
    try:
        root = ElementTree.fromstring(data)
    except ElementTree.ParseError:
        raise SonosError(f'{action}: a reply not understood') from None
    found = root.find(f'.//{{{urn}}}{action}Response')
    return {child.tag.rsplit('}', 1)[-1]: child.text or '' for child in (found if found is not None else [])}


def _seconds(text):
    """'0:03:21' -> 201.0; anything else (NOT_IMPLEMENTED, '') -> 0."""
    try:
        parts = [float(part) for part in (text or '').split(':')]
    except ValueError:
        return 0.0
    seconds = 0.0
    for part in parts:
        seconds = seconds * 60 + part
    return seconds


def _clock(seconds):
    seconds = max(0, int(seconds))
    return f'{seconds // 3600}:{seconds // 60 % 60:02d}:{seconds % 60:02d}'


# The rooms

_rooms = {}             # {room name: {name, address, uuid, coordinator: address, group: [room names]}}
_rooms_at = 0.0
_rooms_lock = threading.Lock()
_looking = None         # the thread looking for them


def _hosts():
    """The players named by hand (settings sonos/hosts, CUTEMUSIC_SONOS_HOSTS)."""
    text = os.environ.get('CUTEMUSIC_SONOS_HOSTS') or ''
    try:
        text += ',' + (util.settings().value('sonos/hosts', '', type=str) or '')
    except Exception:
        pass
    return [host.strip() for host in text.split(',') if host.strip()]


def _ssdp(wait=2.0):
    """The address of the first Sonos player answering an M-SEARCH (any one tells all the rooms), else None."""
    message = ('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\n'
               'ST: urn:schemas-upnp-org:device:ZonePlayer:1\r\n\r\n').encode()
    found = set()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
        sock.settimeout(0.3)
        end = time.monotonic() + wait
        sent = 0
        while time.monotonic() < end:
            if sent < 3:
                sock.sendto(message, ('239.255.255.250', 1900))
                sent += 1
            try:
                data, (address, _) = sock.recvfrom(4096)
            except socket.timeout:
                continue
            if b'sonos' in data.lower():
                found.add(address)
                break
    except OSError as e:
        log.warning(f'[sonos] cannot search the LAN: {e}')
    finally:
        sock.close()
    return next(iter(found), None)


def _topology(address):
    """{room: {...}} as the player at address knows the household's groups."""
    state = _soap(address, 'ZoneGroupTopology', 'GetZoneGroupState').get('ZoneGroupState') or ''
    root = ElementTree.fromstring(state)
    rooms = {}
    for group in root.iter('ZoneGroup'):
        coordinator, members = group.get('Coordinator'), []
        for member in group.findall('ZoneGroupMember'):
            if member.get('Invisible') == '1' or member.get('IsZoneBridge') == '1':
                continue        # the second of a pair, a sub, a bridge: part of a room shown once
            location = urllib.parse.urlsplit(member.get('Location') or '')
            members.append(dict(name=member.get('ZoneName') or '', uuid=member.get('UUID'), address=location.hostname))
        by_uuid = {member['uuid']: member for member in members}
        head = by_uuid.get(coordinator)
        if head is None:
            continue
        names = sorted(member['name'] for member in members)
        for member in members:
            if member['name'] and member['address']:
                rooms[member['name']] = dict(member, coordinator=head['address'], group=names)
    return rooms


def _look():
    global _rooms, _rooms_at, _looking
    try:
        found = {}
        for address in _hosts() + [None]:
            if address is None:         # (none named, or none of them answered: looked for on the LAN)
                address = _ssdp()
                if address is None:
                    break
            try:
                found = _topology(address)
                break
            except (SonosError, ElementTree.ParseError) as e:
                log.info(f'[sonos] {address}: {e}')
        with _rooms_lock:
            changed = set(found) != set(_rooms)
            _rooms, _rooms_at = found, time.monotonic()
        if changed:
            log.info(f'[sonos] rooms: {", ".join(sorted(found)) or "none"}')
    finally:
        _looking = None


def refresh(wait=False):
    """Look for the rooms again (in a thread of its own; wait: until done)."""
    global _looking
    with _rooms_lock:
        thread = _looking
        if thread is None:
            thread = _looking = threading.Thread(target=_look, name='sonos rooms', daemon=True)
            thread.start()
    if wait:
        thread.join(6)


def rooms(fresh=False):
    """{room: {name, address, uuid, coordinator, group}} as last found (a new look started when stale; fresh: waited
    for when stale -- not from the GUI thread)."""
    if time.monotonic() - _rooms_at > STALE:
        refresh(wait=fresh)
    with _rooms_lock:
        return dict(_rooms)


# The files, served to the rooms

class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, format, *args):
        pass

    def do_HEAD(self):
        self._serve(body=False)

    def do_GET(self):
        self._serve(body=True)

    def _serve(self, body):
        server = self.server
        if self.client_address[0] not in server.peers():
            self.send_error(403)
            return
        parts = urllib.parse.urlsplit(self.path).path.split('/')
        path = server.files.get(parts[2]) if len(parts) > 3 and parts[1] == 's' else None
        if path is None or not os.path.isfile(path):
            self.send_error(404)
            return
        from cutemusic.sharing import CHUNK, TYPES
        size = os.path.getsize(path)
        start, end = 0, size - 1
        ranged = self.headers.get('Range', '')
        if ranged.startswith('bytes='):
            first, _, last = ranged[6:].split(',')[0].partition('-')
            try:
                if first:
                    start, end = int(first), int(last) if last else size - 1
                elif last:
                    start = max(0, size - int(last))
            except ValueError:
                pass
            end = min(end, size - 1)
            if start > end:
                self.send_error(416)
                return
            self.send_response(206)
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        else:
            self.send_response(200)
        self.send_header('Content-Type', TYPES.get(os.path.splitext(path)[1].lower(), 'application/octet-stream'))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(end - start + 1))
        self.end_headers()
        if not body:
            return
        try:
            with open(path, 'rb') as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    data = f.read(min(CHUNK, left))
                    if not data:
                        break
                    self.wfile.write(data)
                    left -= len(data)
        except (BrokenPipeError, ConnectionResetError):
            pass        # (the room seeking: it closes and asks again from elsewhere)


class FileServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self):
        try:
            super().__init__(('', PORT), _Handler)
        except OSError:
            super().__init__(('', 0), _Handler)
        self.port = self.server_address[1]
        self.files = {}         # {token: path}, the last 200
        threading.Thread(target=self.serve_forever, name='sonos files', daemon=True).start()
        log.info(f'[sonos] files served to the rooms on port {self.port}')

    def handle_error(self, request, client_address):
        log.info(f'[sonos] serving {client_address[0]}: an error', exc_info=True)

    def peers(self):
        known = rooms()
        return {room['address'] for room in known.values()} | {room['coordinator'] for room in known.values()} | set(_hosts())

    def url(self, path, toward):
        """The URL of path for the player at toward (this computer's address as seen from there)."""
        token = secrets.token_urlsafe(12)
        self.files[token] = path
        while len(self.files) > 200:
            self.files.pop(next(iter(self.files)))
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect((toward, 1400))
            own = sock.getsockname()[0]
        return f'http://{own}:{self.port}/s/{token}/{urllib.parse.quote(os.path.basename(path))}'


_server = None
_server_lock = threading.Lock()


def file_server():
    global _server
    with _server_lock:
        if _server is None:
            _server = FileServer()
        return _server


# What a room can play

def _info(path):
    try:
        import mutagen
        return mutagen.File(path)
    except Exception:
        return None


def _needs_transcoding(path, media):
    extension = os.path.splitext(path)[1].lower()
    if extension not in PLAYABLE:
        return True
    info = getattr(media, 'info', None)
    if info is None:
        return False
    if type(media).__name__ == 'OggOpus':
        return True
    return int(getattr(info, 'sample_rate', 0) or 0) > MAX_RATE


def _transcoded(path, rate):
    """path as a FLAC file a room plays (16 bit, rate), made once (~/.ag-cute-music/sonos/)."""
    folder = os.path.join(util.CONFIG_DIR, 'sonos')
    os.makedirs(folder, exist_ok=True)
    status = os.stat(path)
    key = hashlib.sha1(f'{path}\0{status.st_size}\0{status.st_mtime}\0{rate}'.encode()).hexdigest()[:20]
    target = os.path.join(folder, key + '.flac')
    if os.path.isfile(target):
        os.utime(target)
        return target
    import gi
    gi.require_version('Gst', '1.0')
    from gi.repository import Gst
    Gst.init([])
    partial = target + '.part'
    pipeline = Gst.parse_launch(f'filesrc name=source ! decodebin ! audioconvert ! audioresample ! '
                                f'audio/x-raw,format=S16LE,rate={rate} ! audioconvert ! flacenc ! filesink name=sink')
    pipeline.get_by_name('source').set_property('location', path)
    pipeline.get_by_name('sink').set_property('location', partial)
    started = time.monotonic()
    pipeline.set_state(Gst.State.PLAYING)
    message = pipeline.get_bus().timed_pop_filtered(300 * Gst.SECOND, Gst.MessageType.EOS | Gst.MessageType.ERROR)
    pipeline.set_state(Gst.State.NULL)
    if message is None or message.type != Gst.MessageType.EOS:
        error = message.parse_error()[0].message if message is not None else 'too slow'
        try:
            os.unlink(partial)
        except OSError:
            pass
        raise SonosError(f'cannot convert {os.path.basename(path)}: {error}')
    os.replace(partial, target)
    log.info(f'[sonos] {os.path.basename(path)} converted to FLAC {rate} Hz in {time.monotonic() - started:.1f} s')
    kept = sorted((os.path.join(folder, name) for name in os.listdir(folder) if name.endswith('.flac')),
                  key=os.path.getmtime, reverse=True)
    for old in kept[KEEP:]:
        try:
            os.unlink(old)
        except OSError:
            pass
    return target


def _cover(path):
    folder = os.path.dirname(path)
    try:
        names = os.listdir(folder)
    except OSError:
        return None
    images = [name for name in names if name.lower().endswith(('.jpg', '.jpeg', '.png'))]
    for preferred in ('cover', 'folder', 'front', 'album'):
        for name in images:
            if os.path.splitext(name)[0].lower() == preferred:
                return os.path.join(folder, name)
    return os.path.join(folder, images[0]) if len(images) == 1 else None


def _didl(url, path, media, cover_url, kind):
    tags = {}
    try:
        import mutagen
        easy = mutagen.File(path, easy=True)
        tags = {key: (easy.get(key) or [''])[0] for key in ('title', 'artist', 'album')} if easy is not None else {}
    except Exception:
        pass
    title = tags.get('title') or os.path.splitext(os.path.basename(path))[0]
    duration = getattr(getattr(media, 'info', None), 'length', 0) or 0
    art = f'<upnp:albumArtURI>{escape(cover_url)}</upnp:albumArtURI>' if cover_url else ''
    return ('<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" '
            'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">'
            '<item id="-1" parentID="-1" restricted="true">'
            f'<dc:title>{escape(title)}</dc:title><dc:creator>{escape(tags.get("artist") or "")}</dc:creator>'
            f'<upnp:album>{escape(tags.get("album") or "")}</upnp:album>{art}'
            '<upnp:class>object.item.audioItem.musicTrack</upnp:class>'
            f'<res protocolInfo="http-get:*:{kind}:*" duration="{_clock(duration)}">{escape(url)}</res>'
            '</item></DIDL-Lite>')


# A room played on

class Renderer(QObject):
    """A room driven as the player's output. Asked from the GUI thread (play, pause, resume, seek, stop, volume,
    mute, close), done in a thread of its own. Signals: playing(path) the first time the room plays a file,
    ended() at its end, lost(why) when the room plays something else now (another app took it) or cannot be
    reached, failed(why) when a file cannot be played there, volume(0..100) when chosen and changed there."""

    playing = pyqtSignal(str)
    ended = pyqtSignal()
    lost = pyqtSignal(str)
    failed = pyqtSignal(str)
    volume = pyqtSignal(int)

    def __init__(self, room, parent=None):
        super().__init__(parent)
        self.room = room
        self.path = None                # the file the room plays (the one asked for, not a transcoded one)
        self.duration = 0.0
        self.levels = None              # its precomputed levels ({interval, frames, rms, peak}), once worked out
        self._anchor = (0.0, time.monotonic(), False)       # (position, when, playing)
        self._lock = threading.Lock()
        self._commands = _queue.Queue()
        self._address = None            # the coordinator played through
        self._group = 1
        self._uri = None                # the URL given to the room
        self._token = None              # its token (how the room's TrackURI is known as ours)
        self._played = False            # the room was seen playing it
        self._quiet_until = 0.0         # (a command just sent: what the room says is not looked at until then)
        self._volume = None
        self._muted = None
        self._thread = threading.Thread(target=self._run, name=f'sonos {room}', daemon=True)
        self._thread.start()

    # GUI thread

    def play(self, path, start=0.0, paused=False):
        with self._lock:
            self.path, self.levels, self.duration = path, None, 0.0
            self._anchor = (start, time.monotonic(), False)
        self._commands.put(('play', path, start, paused))

    def pause(self):
        self._set_anchor(False)
        self._commands.put(('pause',))

    def resume(self):
        self._commands.put(('resume',))

    def seek(self, seconds):
        with self._lock:
            self._anchor = (max(0.0, seconds), time.monotonic(), self._anchor[2])
        self._commands.put(('seek', seconds))

    def stop(self):
        with self._lock:
            self.path, self.levels = None, None
            self._anchor = (0.0, time.monotonic(), False)
        self._commands.put(('stop',))

    def set_volume(self, value):
        self._commands.put(('volume', max(0, min(100, int(round(value))))))

    def set_muted(self, muted):
        self._commands.put(('mute', bool(muted)))

    def close(self, stop=True):
        """Done with the room (another output chosen): what it plays stopped (stop), the thread ended."""
        self._commands.put(('stop',) if stop else ('nothing',))
        self._commands.put(None)

    def position_now(self):
        with self._lock:
            position, at, playing = self._anchor
        return position + (time.monotonic() - at if playing else 0.0)

    def describe(self):
        return f'Sonos room {self.room} via {self._address or "?"}' + (f' (a group of {self._group})' if self._group > 1 else '')

    def _set_anchor(self, playing, position=None):
        with self._lock:
            now = time.monotonic()
            if position is None:
                old, at, was = self._anchor
                position = old + (now - at if was else 0.0)
            self._anchor = (position, now, playing)

    # the room's thread

    def _run(self):
        looks = 0
        while True:
            try:
                command = self._commands.get(timeout=POLL if self._anchor[2] else 2.0)
            except _queue.Empty:
                command = ()
            if command is None:
                break
            try:
                if command:
                    self._do(*command)
                if self._uri is not None and time.monotonic() >= self._quiet_until:
                    looks += 1
                    self._look(volume=looks % VOLUME_LOOK == 1)
            except SonosError as e:
                log.warning(f'[sonos] {self.room}: {e}')
                if e.unreachable:
                    if self._uri is not None or (command and command[0] in ('play', 'resume')):
                        self._uri = None
                        self._set_anchor(False)
                        self.lost.emit(f'Sonos {self.room}: not reachable')
                elif command and command[0] in ('play', 'resume'):
                    self._uri = None
                    self.failed.emit(str(e))
        log.info(f'[sonos] {self.room}: done')

    def _find(self):
        room = rooms().get(self.room)        # (as last found: looked for again in the background when stale)
        if room is None:
            refresh(wait=True)
            room = rooms().get(self.room)
        if room is None:
            raise SonosError(f'room {self.room} not found', unreachable=True)
        if room['coordinator'] != self._address:
            self._address, self._group = room['coordinator'], len(room['group'])
            log.info(f'[sonos] {self.describe()}')
            try:
                self._report_volume(force=True)
            except SonosError as e:
                log.info(f'[sonos] {self.room}: volume: {e}')
        return self._address

    def _do(self, op, *args):
        if op == 'nothing':
            return
        address = self._find()
        if op == 'play':
            path, start, paused = args
            self._load(address, path, start, paused)
        elif op == 'pause':
            if self._uri is not None:
                self._quiet(1.0)
                _soap(address, 'AVTransport', 'Pause', InstanceID=0)
        elif op == 'resume':
            if self._uri is None and self.path:         # (lost meanwhile, or ended: loaded again where it was)
                self._load(address, self.path, self.position_now(), False)
            elif self._uri is not None:
                self._quiet(1.5)
                _soap(address, 'AVTransport', 'Play', InstanceID=0, Speed=1)
                self._set_anchor(True)
        elif op == 'seek':
            if self._uri is not None:
                self._quiet(1.5)
                _soap(address, 'AVTransport', 'Seek', InstanceID=0, Unit='REL_TIME', Target=_clock(args[0]))
        elif op == 'stop':
            if self._uri is not None:
                self._uri = None
                try:
                    _soap(address, 'AVTransport', 'Stop', InstanceID=0)
                except SonosError as e:
                    log.info(f'[sonos] {self.room}: stop: {e}')
        elif op == 'volume':
            if args[0] != self._volume:
                self._volume = args[0]
                if self._group > 1:
                    _soap(address, 'GroupRenderingControl', 'SetGroupVolume', InstanceID=0, DesiredVolume=args[0])
                else:
                    _soap(address, 'RenderingControl', 'SetVolume', InstanceID=0, Channel='Master', DesiredVolume=args[0])
        elif op == 'mute':
            if args[0] == self._muted:
                return
            self._muted = args[0]
            if self._group > 1:
                _soap(address, 'GroupRenderingControl', 'SetGroupMute', InstanceID=0, DesiredMute=int(args[0]))
            else:
                _soap(address, 'RenderingControl', 'SetMute', InstanceID=0, Channel='Master', DesiredMute=int(args[0]))

    def _quiet(self, seconds):
        self._quiet_until = time.monotonic() + seconds

    def _load(self, address, path, start, paused):
        media = _info(path)
        served = path
        if _needs_transcoding(path, media):
            rate = int(getattr(getattr(media, 'info', None), 'sample_rate', 0) or 0)
            served = _transcoded(path, 44100 if rate and rate % 44100 == 0 else 48000)
        server = file_server()
        url = server.url(served, address)
        cover = _cover(path)
        cover_url = server.url(cover, address) if cover else ''
        from cutemusic.sharing import TYPES
        kind = TYPES.get(os.path.splitext(served)[1].lower(), 'audio/flac')
        with self._lock:
            if self.path != path:       # (another one asked for meanwhile)
                return
            self.duration = float(getattr(getattr(media, 'info', None), 'length', 0) or 0)
        self._uri, self._token, self._played = url, url.split('/')[4], False
        self._quiet(3.0)
        _soap(address, 'AVTransport', 'SetAVTransportURI', timeout=10, InstanceID=0, CurrentURI=url,
              CurrentURIMetaData=_didl(url, path, media, cover_url, kind))
        if start > 0.5:
            try:
                _soap(address, 'AVTransport', 'Seek', InstanceID=0, Unit='REL_TIME', Target=_clock(start))
            except SonosError:          # (some firmware: not before it plays)
                _soap(address, 'AVTransport', 'Play', InstanceID=0, Speed=1)
                time.sleep(0.5)
                _soap(address, 'AVTransport', 'Seek', InstanceID=0, Unit='REL_TIME', Target=_clock(start))
                if paused:
                    _soap(address, 'AVTransport', 'Pause', InstanceID=0)
        if not paused:
            _soap(address, 'AVTransport', 'Play', InstanceID=0, Speed=1)
        self._set_anchor(not paused, start)
        log.info(f'[sonos] {self.room}: {os.path.basename(path)}' + (f' from {start:.1f} s' if start > 0.5 else '') +
                 (' (paused)' if paused else '') + (f', as {os.path.basename(served)}' if served != path else ''))
        threading.Thread(target=self._work_out_levels, args=(path,), name='sonos levels', daemon=True).start()

    def _work_out_levels(self, path):
        from cutemusic.levels import levels
        from cutemusic.sync import _decode_levels
        data = levels(path)
        decoded = _decode_levels(data) if data else None
        with self._lock:
            if self.path == path:
                self.levels = decoded

    def _look(self, volume=False):
        address = self._address
        transport = _soap(address, 'AVTransport', 'GetTransportInfo', InstanceID=0).get('CurrentTransportState')
        info = _soap(address, 'AVTransport', 'GetPositionInfo', InstanceID=0)
        uri = info.get('TrackURI') or ''
        if uri and self._token not in uri:
            log.info(f'[sonos] {self.room} plays something else now ({uri[:80]})')
            self._uri = None
            self._set_anchor(False)
            self.lost.emit(f'{self.room} plays something else now')
            return
        position, duration = _seconds(info.get('RelTime')), _seconds(info.get('TrackDuration'))
        if duration:
            self.duration = duration
        if transport == 'PLAYING':
            if not self._played:
                self._played = True
                self.playing.emit(self.path or '')
            self._set_anchor(True, position)
        elif transport == 'PAUSED_PLAYBACK':
            self._set_anchor(False, position)
        elif transport == 'STOPPED' and self._played and self._anchor[2]:
            # it played and stopped by itself: the song's end
            self._uri = None
            self._set_anchor(False, 0.0)
            self.ended.emit()
            return
        if volume:
            self._report_volume()

    def _report_volume(self, force=False):
        if self._group > 1:
            value = _soap(self._address, 'GroupRenderingControl', 'GetGroupVolume', InstanceID=0).get('CurrentVolume')
        else:
            value = _soap(self._address, 'RenderingControl', 'GetVolume', InstanceID=0, Channel='Master').get('CurrentVolume')
        try:
            value = int(value)
        except (TypeError, ValueError):
            return
        if force or value != self._volume:
            self._volume = value
            self.volume.emit(value)
