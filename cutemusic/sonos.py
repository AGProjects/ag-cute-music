"""Sonos rooms as outputs (doc/sonos.md): the music goes on there as files the room fetches, not as a stream.

Sonos players are UPnP renderers with a queue of their own. A room chosen ("Sonos: <room>", Player.set_output) is
given this player's queue, from the song playing on: the room's queue is replaced by it (AddURIToQueue, each song
a URL), and plays it itself (x-rincon-queue:), gapless, on its own whatever this computer does meanwhile. This
computer is the room's remote: play, pause, seek, next (a jump in the room's queue), volume and mute as SOAP calls,
the queue's changes made there too, and the room looked at every POLL s for its position, the song it plays (the
window's queue moved on with it: Player.started) and the end of its queue (Player.finished).

- Rooms: SSDP (ZonePlayer:1) finds a player, its ZoneGroupTopology tells the rooms, their groups and their
  coordinators (a stereo pair is one room; a room grouped with others is played through its group's coordinator:
  the whole group plays). Hosts may be named by hand too (settings sonos/hosts, CUTEMUSIC_SONOS_HOSTS: a few IP
  addresses, comma separated), for networks where multicast does not pass (a VPN).
- Where the room fetches each song from: the device that has it. A song of a library on the LAN not fetched here:
  that library (its /file, ?client= this computer's id: its access rules apply, as to this computer); a file
  here: the FileServer of this module (port 47103, else any free one), to the Sonos players only, a random token
  each, with Range. Formats Sonos does not play (Opus, APE, WavPack, DSD...) and rates over 48 kHz, of the files
  here: converted to FLAC (16 bit, 44.1 or 48 kHz) when the room first asks for them (the next ones ahead), into
  ~/.ag-cute-music/sonos/ (the last KEEP kept).
- Meters: the room gives no levels; the song's precomputed ones (levels.py, or its library's /levels) are shown at
  the position the room reports. No spectrum.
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


__all__ = ['PREFIX', 'room_of', 'output_name', 'rooms', 'refresh', 'same_room', 'groups', 'label', 'group', 'group_all', 'Renderer',
           'known_volume', 'room_volume', 'set_room_volume',
           'SonosError']


PREFIX = 'Sonos: '
PORT = 47103
POLL = 0.5              # s between two looks at the room while playing (2 s otherwise)
LOOK_FAST = 0.2         # s between two looks while waiting for the room to do what was asked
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
    'ContentDirectory': ('/MediaServer/ContentDirectory/Control', 'urn:schemas-upnp-org:service:ContentDirectory:1'),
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
on_groups = []          # called (in the thread looking) when the rooms or their groups are others than before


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
                rooms[member['name']] = dict(member, coordinator=head['address'], coordinator_uuid=head['uuid'],
                                             group=names)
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
            regrouped = groups(found) != groups(_rooms)
            _rooms, _rooms_at = found, time.monotonic()
        if changed:
            log.info(f'[sonos] rooms: {", ".join(sorted(found)) or "none"}')
        if regrouped and found:         # (none found: one look lost, the names shown left as they are)
            for told in list(on_groups):
                told()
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


def same_room(room, other):
    """Whether two rooms are one, or play in one group (as last found)."""
    if not room or not other:
        return False
    with _rooms_lock:
        return room == other or other in (_rooms.get(room) or {}).get('group', ())


def groups(found):
    """[(the room played through, [its rooms, it first])] of found (rooms()): a group once, not each of its rooms with
    the others; a room on its own a group of one. By the room played through's name."""
    by = {}
    for name, room in found.items():
        by.setdefault(room['coordinator_uuid'], []).append(name)
    result = []
    for names in by.values():
        head = next((name for name in names if found[name]['address'] == found[name]['coordinator']), sorted(names)[0])
        result.append((head, [head] + sorted((name for name in names if name != head), key=str.lower)))
    return sorted(result, key=lambda item: item[0].lower())


def label(output):
    """An output's name as shown: a Sonos room with all those of its group ("Sonos: Deck + Bedroom + Play Room", the one
    played through first), as last found; any other output's as it is."""
    room = room_of(output)
    if room is None:
        return output
    members = next((members for _, members in groups(rooms()) if room in members), [room])
    return output_name(' + '.join(members))


def group(member, coordinator, on=True):
    """member (a room) made to play with coordinator's group (on: x-rincon:<its coordinator>, the room then plays
    what that group plays, in sync), or on its own again (off: BecomeCoordinatorOfStandaloneGroup). Done on the room
    itself, whoever drives the group; the rooms looked for again after it. Blocking: not from the GUI thread."""
    found = rooms(fresh=True)
    if member not in found or (on and coordinator not in found):
        raise SonosError(f'room {member if member not in found else coordinator} not found')
    if on:
        _soap(found[member]['address'], 'AVTransport', 'SetAVTransportURI', InstanceID=0,
              CurrentURI=f'x-rincon:{found[coordinator]["coordinator_uuid"]}', CurrentURIMetaData='')
        log.info(f'[sonos] {member} plays with {coordinator} now')
    else:
        _soap(found[member]['address'], 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup', InstanceID=0)
        log.info(f'[sonos] {member} plays on its own now')
    time.sleep(0.5)         # (the household's topology updated)
    _look()


def group_all(coordinator, on=True):
    """Every room made to play with coordinator's group (on: everywhere), or every room of it on its own again (off).
    Blocking: not from the GUI thread."""
    found = rooms(fresh=True)
    if coordinator not in found:
        raise SonosError(f'room {coordinator} not found')
    uuid = found[coordinator]['coordinator_uuid']
    for name, room in sorted(found.items()):
        if name == coordinator:
            continue
        if on and room['coordinator_uuid'] != uuid:
            _soap(room['address'], 'AVTransport', 'SetAVTransportURI', InstanceID=0, CurrentURI=f'x-rincon:{uuid}',
                  CurrentURIMetaData='')
        elif not on and room['coordinator_uuid'] == uuid:
            _soap(room['address'], 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup', InstanceID=0)
    log.info(f'[sonos] {"every room plays with " + coordinator if on else coordinator + " plays on its own"} now')
    time.sleep(0.5)
    _look()


def everywhere(found):
    """All the rooms are one group."""
    return len(found) > 1 and len({room['coordinator_uuid'] for room in found.values()}) == 1


# A room's own volume (in a group too: one room louder than the others)

_volumes = {}               # room: its volume as last read or set here
_volumes_wanted = {}        # room: the volume to set, not sent yet
_volumes_lock = threading.Lock()
_volumes_thread = None


def known_volume(room):
    """A room's own volume as last read or set here (None: never)."""
    with _volumes_lock:
        return _volumes.get(room)


def room_volume(room):
    """A room's own volume (0..100), read from the room. Blocking: not from the GUI thread."""
    found = rooms(fresh=True)
    if room not in found:
        raise SonosError(f'room {room} not found')
    value = _soap(found[room]['address'], 'RenderingControl', 'GetVolume', InstanceID=0, Channel='Master').get('CurrentVolume')
    try:
        value = max(0, min(100, int(value)))
    except (TypeError, ValueError):
        raise SonosError(f'{room}: a volume not understood ({value!r})') from None
    with _volumes_lock:
        if room not in _volumes_wanted:     # (one asked for here, on its way: not taken back)
            _volumes[room] = value
    return value


def set_room_volume(room, value):
    """A room's own volume set (0..100), not its group's: sent in a thread, coalesced (a slider dragged is one call
    per room, the last value, not a backlog). From any thread."""
    global _volumes_thread
    value = max(0, min(100, int(round(value))))
    with _volumes_lock:
        _volumes[room] = _volumes_wanted[room] = value
        if _volumes_thread is None:
            _volumes_thread = threading.Thread(target=_send_volumes, name='sonos volumes', daemon=True)
            _volumes_thread.start()


def _send_volumes():
    global _volumes_thread
    while True:
        with _volumes_lock:
            if not _volumes_wanted:
                _volumes_thread = None
                return
            room, value = next(iter(_volumes_wanted.items()))
        found = rooms()
        try:
            if room not in found:
                raise SonosError('not found')
            _soap(found[room]['address'], 'RenderingControl', 'SetVolume', InstanceID=0, Channel='Master',
                  DesiredVolume=value)
            log.info(f'[sonos] {room}: its own volume {value}')
        except SonosError as e:
            log.info(f'[sonos] {room}: volume {value}: {e}')
        with _volumes_lock:
            if _volumes_wanted.get(room) == value:      # (not changed again meanwhile: done)
                del _volumes_wanted[room]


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
        if callable(path):      # (converted when first asked for)
            try:
                path = path()
            except Exception as e:
                log.warning(f'[sonos] {e}')
                path = None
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


def _own_address(toward):
    """This computer's address as seen from the player at toward."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.connect((toward, 1400))
        return sock.getsockname()[0]


class FileServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self):
        try:
            super().__init__(('', PORT), _Handler)
        except OSError:
            super().__init__(('', 0), _Handler)
        self.port = self.server_address[1]
        self.files = {}         # {token: path, or what makes it}, the last 2000
        threading.Thread(target=self.serve_forever, name='sonos files', daemon=True).start()
        log.info(f'[sonos] files served to the rooms on port {self.port}')

    def handle_error(self, request, client_address):
        log.info(f'[sonos] serving {client_address[0]}: an error', exc_info=True)

    def peers(self):
        known = rooms()
        return {room['address'] for room in known.values()} | {room['coordinator'] for room in known.values()} | set(_hosts())

    def url(self, path, toward, name=None):
        """The URL of path (or a function that makes it, called when first asked for) for the player at toward (this
        computer's address as seen from there); name: the file name in it (its extension: what Sonos goes by)."""
        token = secrets.token_urlsafe(12)
        self.files[token] = path
        while len(self.files) > 2000:
            self.files.pop(next(iter(self.files)))
        own = _own_address(toward)
        return f'http://{own}:{self.port}/s/{token}/{urllib.parse.quote(name or os.path.basename(path))}'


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


def _didl(url, entry, cover_url, kind):
    title = entry.get('title') or os.path.splitext(os.path.basename(entry.get('path') or ''))[0]
    from cutemusic.rooms import marked      # (who gave it: for the others, when this one is gone)
    cover_url = marked(cover_url)
    art = f'<upnp:albumArtURI>{escape(cover_url)}</upnp:albumArtURI>' if cover_url else ''
    return ('<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" '
            'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">'
            '<item id="-1" parentID="-1" restricted="true">'
            f'<dc:title>{escape(title)}</dc:title><dc:creator>{escape(entry.get("artist") or "")}</dc:creator>'
            f'<upnp:album>{escape(entry.get("album") or "")}</upnp:album>{art}'
            '<upnp:class>object.item.audioItem.musicTrack</upnp:class>'
            f'<res protocolInfo="http-get:*:{kind}:*" duration="{_clock(entry.get("duration") or 0)}">{escape(url)}</res>'
            '</item></DIDL-Lite>')


# A room played on

class Renderer(QObject):
    """A room driven as the player's output: its queue made of this player's, from the song playing on.

    Entries: [{path: the file here (a remote one's cache path, not there yet), url: where else the room can fetch it
    (a library on the LAN) or None, title, artist, album, duration, cover: its cover's URL elsewhere or None, levels:
    its levels' URL elsewhere or None}], the first one the song to play.

    Asked from the GUI thread (play, upcoming, pause, resume, seek, stop, volume, mute, close), done in a thread of
    its own: play, pause, resume and stop in order; seek, the upcoming songs, volume and mute coalesced (only the last
    one asked for is done: a slider dragged is one call, not a backlog). The room's queue is filled a few songs at a
    time between looks (the first one at once: it plays while the rest go in).

    Signals: playing(path) when the room starts a song of its queue (the first one, then each next), ended() at the
    end of its queue, lost(why) when the room plays something else now (another app took it) or cannot be reached,
    failed(why) when it cannot be played there, taken(path, playing) when the room was found playing its queue (after a
    restart here, or out of reach for a while) and is driven again from here, volume(0..100) when chosen and changed there, status(text) what the
    room is doing while it is not yet doing what was asked (loading, buffering), '' once it is.

    The position: the room reports whole seconds (RelTime). It is carried on here between looks and set again only
    when a look says it is off: when the reported second changes, the position then is that second plus half the
    time since the look before (looks every LOOK_FAST s while waiting for the room, POLL s while playing). While the
    room has not done what was asked (TRANSITIONING: buffering) the position stays where it was: what is shown does
    not run ahead of what is heard."""

    playing = pyqtSignal(str)
    ended = pyqtSignal()
    lost = pyqtSignal(str)
    failed = pyqtSignal(str)
    taken = pyqtSignal(str, bool)
    busy = pyqtSignal(str)          # it plays something else (Spotify, the TV: its name): not replaced till sure
    volume = pyqtSignal(int)
    status = pyqtSignal(str)

    ADD = 5             # songs added to the room's queue between two looks
    MISSES = 3          # times in a row the room does not answer before it is lost
    HOLD = 4.0          # s after the start before the room is looked at (who else plays there is known by then)
    AGAIN = 5.0         # s between two tries of a lost room, for LOST_FOR s
    LOST_FOR = 900.0
    driven = None       # (room) -> whether another player drives it now (asked in the thread)

    def __init__(self, room, parent=None):
        super().__init__(parent)
        self.room = room
        self.path = None                # the song the room plays (its path here)
        self.duration = 0.0
        self.levels = None              # its precomputed levels ({interval, frames, rms, peak}), once worked out
        self._anchor = (0.0, time.monotonic(), False)       # (position, when, playing)
        self._lock = threading.Lock()
        self._commands = _queue.Queue()
        self._wanted = {}               # seek, upcoming, volume, mute: the last asked for, not done yet
        self._address = None            # the coordinator played through
        self._uuid = None               # its id (its queue: x-rincon-queue:<uuid>#0)
        self._group = 1
        self._entries = []              # the room's queue as it is to be: entry i its track i + 1
        self._added = 0                 # how many of them are in it
        self._index = -1                # the one it plays
        self._loaded = False            # the room plays its queue, as given here
        self._played = False            # the room was seen playing since it was loaded
        self._expect = None             # (transport state asked for, until when it is waited for)
        self._said = ''                 # the last status told
        self._last_rel = None           # (the last second reported, when it was looked at)
        self._volume = None
        self._volume_sent = 0.0         # when the last volume went: the room's then not taken back for a while
        self._muted = None
        self._looks = 0
        self._misses = 0
        self.sure = False               # (what else it plays may be replaced)
        self._left = False              # left to another player, or not known to be ours yet: not touched
        self._after = None              # not loaded, the room maybe playing on: (what to do once it answers -- 'take',
                                        # 'pause', 'stop' --, when to try, until when)
        self._thread = threading.Thread(target=self._run, name=f'sonos {room}', daemon=True)
        self._thread.start()

    # GUI thread

    def play(self, entries, start=0.0, paused=False):
        """entries[0] played from start (s); the rest after it."""
        with self._lock:
            self.path, self.levels, self.duration = entries[0]['path'], None, float(entries[0].get('duration') or 0)
            self._anchor = (start, time.monotonic(), False)     # (running once the room plays)
            self._wanted.pop('seek', None)
            self._wanted.pop('upcoming', None)
        self._commands.put(('play', [dict(entry) for entry in entries], start, paused))

    def hold(self, entries, start=0.0, at_once=False):
        """At start: entries[0] to play from start once resumed, the room not touched till then. Playing them already
        (this player quit or was killed while it played there): taken up as it is, taken()."""
        with self._lock:
            self.path, self.levels, self.duration = entries[0]['path'], None, float(entries[0].get('duration') or 0)
            self._anchor = (start, time.monotonic(), False)
        self._commands.put(('hold', [dict(entry) for entry in entries], at_once))
        self._commands.put(('wanted',))     # (the songs next asked for meanwhile: with these, not before them)

    def upcoming(self, entries):
        """The songs after the one playing, as they are now (the queue changed): the room's queue made so."""
        self._want('upcoming', [dict(entry) for entry in entries])

    def pause(self):
        self._set_anchor(False)
        self._commands.put(('pause',))

    def resume(self):
        self._commands.put(('resume',))

    def seek(self, seconds):
        seconds = max(0.0, seconds)
        with self._lock:
            self._anchor = (seconds, time.monotonic(), self._anchor[2])
        self._want('seek', seconds)

    def stop(self):
        with self._lock:
            self.path, self.levels = None, None
            self._anchor = (0.0, time.monotonic(), False)
            self._wanted.pop('seek', None)
            self._wanted.pop('upcoming', None)
        self._commands.put(('stop',))

    def set_volume(self, value):
        self._want('volume', max(0, min(100, int(round(value)))))

    def set_muted(self, muted):
        self._want('mute', bool(muted))

    def release(self):
        """The room left to another player, which drives it now: not touched nor looked at any more, what it plays goes
        on. Resumed here: its queue made again, where it was left."""
        self._set_anchor(False)
        self._commands.put(('release',))

    def close(self, stop=True):
        """Done with the room (another output chosen): what it plays stopped (stop), the thread ended."""
        self._commands.put(('stop',) if stop else ('nothing',))
        self._commands.put(None)

    def quit(self, timeout=3.0):
        """The app quits: the room stopped, waited for (it would go on with its queue by itself, nobody showing it)."""
        with self._lock:
            self._wanted = {}
        stop = True
        try:
            while True:                 # (what was still to do there: no more; left to another player: not stopped)
                stop = self._commands.get_nowait() != ('release',) and stop
        except _queue.Empty:
            pass
        self.close(stop)
        self._thread.join(timeout)
        if self._thread.is_alive():
            log.warning(f'[sonos] {self.room}: not known to have stopped, quitting anyway')

    def position_now(self):
        with self._lock:
            position, at, playing = self._anchor
        return position + (time.monotonic() - at if playing else 0.0)

    def holding(self):
        """Just started: whether the room plays this queue already is not known yet."""
        return bool(self._left and self._after is not None)

    def playing_now(self):
        """The room is heard playing (not only asked to)."""
        return self._anchor[2]

    def describe(self):
        return f'Sonos room {self.room} via {self._address or "?"}' + (f' (a group of {self._group})' if self._group > 1 else '')

    def _want(self, key, value):
        with self._lock:
            pending = bool(self._wanted)
            self._wanted[key] = value
        if not pending:
            self._commands.put(('wanted',))

    def _set_anchor(self, playing, position=None):
        with self._lock:
            now = time.monotonic()
            if position is None:
                old, at, was = self._anchor
                position = old + (now - at if was else 0.0)
            self._anchor = (position, now, playing)

    # the room's thread

    def _say(self, text):
        if text != self._said:
            self._said = text
            self.status.emit(text)

    def _interval(self):
        if self._loaded and self._added < len(self._entries):
            return 0.05             # (the queue still being filled)
        if not self._loaded:
            return 2.0 if self._after is None else max(0.02, min(2.0, self._after[1] - time.monotonic()))
        if self._expect is not None:
            return LOOK_FAST
        return POLL if self._anchor[2] else 2.0

    def _run(self):
        last_look = 0.0
        while True:
            try:
                command = self._commands.get(timeout=self._interval())
            except _queue.Empty:
                command = ()
            if command is None:
                break
            try:
                if command:
                    self._do(*command)
                    self._misses = 0
                elif self._after is not None and not self._loaded and time.monotonic() >= self._after[1]:
                    self._try_after()
                if self._loaded and self._commands.empty():
                    if self._added < len(self._entries):
                        self._fill(self.ADD)
                    now = time.monotonic()
                    wait = LOOK_FAST if self._expect is not None else POLL if self._anchor[2] else 2.0
                    if now - last_look >= wait - 0.01:
                        last_look = now
                        self._look()
                        self._misses = 0
            except SonosError as e:
                log.warning(f'[sonos] {self.room}: {e}')
                if e.unreachable:
                    self._misses += 1
                    if self._loaded and not command and self._misses < self.MISSES:
                        continue        # (one answer missed: looked at again)
                    self._expect = None
                    known = self._loaded
                    self._loaded = False
                    if command and command[0] in ('pause', 'stop'):
                        # (shown paused, stopped here: so it will be there, as soon as it answers)
                        self._later(command[0])
                    elif known or (command and command[0] in ('play', 'resume')):
                        self._set_anchor(False)
                        self._say('')
                        self._later('take')
                        self.lost.emit(f'Sonos {self.room}: not reachable at {self._address or "?"}:1400')
                    continue
                self._expect = None
                if command and command[0] in ('play', 'resume'):
                    self._loaded = False
                    self._say('')
                    self.failed.emit(str(e))
        self._say('')
        log.info(f'[sonos] {self.room}: done')

    def _find(self):
        room = rooms().get(self.room)        # (as last found: looked for again in the background when stale)
        if room is None:
            refresh(wait=True)
            room = rooms().get(self.room)
        if room is None:
            raise SonosError(f'room {self.room} not found', unreachable=True)
        self._group = len(room['group'])          # (rooms added to its group, or taken out: its group's volume then)
        if room['coordinator'] != self._address:
            if self._address is not None:
                self._loaded = False        # (another coordinator now: its queue is another one)
            self._address, self._uuid = room['coordinator'], room['coordinator_uuid']
            log.info(f'[sonos] {self.describe()}')
            try:
                self._report_volume(force=True)
            except SonosError as e:
                log.info(f'[sonos] {self.room}: volume: {e}')
        return self._address

    def _expecting(self, transport, seconds=4.0):
        self._expect = (transport, time.monotonic() + seconds)

    # the room maybe playing this queue, not driven from here: after a start, or when it did not answer

    def _later(self, what, after=None):
        now = time.monotonic()
        self._after = (what, now + (self.AGAIN if after is None else after), now + self.LOST_FOR)

    def _try_after(self):
        what, _, until = self._after
        if time.monotonic() > until:
            self._after = None
            return
        self._after = (what, time.monotonic() + self.AGAIN, until)
        try:
            address = self._find()
            if self._left and self.driven is not None and self.driven(self.room):
                log.info(f'[sonos] {self.room}: played on by another player: left to it')
                self._after = None
                return
            self._take(address, what)
        except SonosError as e:
            if not e.unreachable:
                self._after = None
            log.info(f'[sonos] {self.room}: {e}')
            return
        self._after = None

    def _ours(self, address):
        """(entry's index, the room's track number, how many it has, its position, whether the audio is still there for
        it) when the room plays one of the entries now, else None."""
        if _soap(address, 'AVTransport', 'GetTransportInfo', InstanceID=0).get('CurrentTransportState') not in (
                'PLAYING', 'TRANSITIONING'):
            return None
        media = _soap(address, 'AVTransport', 'GetMediaInfo', InstanceID=0)
        if not (media.get('CurrentURI') or '').startswith(f'x-rincon-queue:{self._uuid}'):
            return None
        info = _soap(address, 'AVTransport', 'GetPositionInfo', InstanceID=0)
        uri = urllib.parse.unquote(info.get('TrackURI') or '')
        try:
            number, total = int(info.get('Track') or 0), int(media.get('NrTracks') or 0)
        except ValueError:
            return None
        if not uri or number < 1:
            return None
        served = re.match(r'http://([^/:]+):\d+/s/[^/]+/(.+)$', uri)        # (a file of this computer: FileServer.url)
        for index, entry in enumerate(self._entries):
            kept = uri in [urllib.parse.unquote(entry.get(key) or '') for key in ('sent', 'url')]
            if not kept and served is not None and served.group(1) == _own_address(address):
                # (given to it before a restart here: that address leads nowhere now)
                stems = [os.path.splitext(name)[0] for name in (served.group(2), os.path.basename(entry['path'] or ''))]
                if entry.get('url') or stems[0] != stems[1]:
                    continue
            elif not kept:
                continue
            return index, number, max(number, total), _seconds(info.get('RelTime')), kept
        return None

    def _take(self, address, what):
        """The room playing one of the entries: driven from here again ('take', 'pause': paused too), or stopped.
        False: it plays something else, or nothing."""
        found = self._ours(address)
        if found is None:
            log.info(f'[sonos] {self.room}: not playing this queue')
            return False
        index, number, total, position, kept = found
        if what == 'stop':
            _soap(address, 'AVTransport', 'Stop', InstanceID=0)
            log.info(f'[sonos] {self.room}: stopped')
            return True
        self._left = False
        entry = self._entries[index]
        with self._lock:
            self.path, self.levels, self.duration = entry['path'], None, float(entry.get('duration') or 0)
            self._anchor = (position, time.monotonic(), False)
        log.info(f'[sonos] {self.room}: playing this queue, taken up at its song {number} of {total}, '
                 f'{os.path.basename(entry["path"] or "")}, {position:.0f} s' + ('' if kept else ', given again'))
        if not kept:
            self._play(address, self._entries[index:], position, what == 'pause')
        else:
            # lined up with the room's queue: its track k is entry k - 1 (those before are not known here)
            self._entries = [dict(path='')] * max(0, number - 1 - index) + self._entries[max(0, index - number + 1):]
            self._index, self._added = number - 1, total
            self._loaded, self._played, self._last_rel, self._expect = True, False, None, None
            if what == 'pause':
                _soap(address, 'AVTransport', 'Pause', InstanceID=0)
            else:
                self._set_anchor(True, position)
            self._levels_of(entry)
        self.taken.emit(entry['path'], what != 'pause')
        return True

    def _do(self, op, *args):
        if op == 'nothing':
            return
        if op == 'hold':
            self._entries, self._index, self._added = args[0], 0, 0
            self._loaded, self._left = False, not args[1]
            self._later('take', 0.0 if args[1] else self.HOLD)      # (at once: the room is known to be nobody's)
            return
        if op != 'wanted':
            self._after = None
        if op == 'release':
            self._loaded, self._expect, self._left = False, None, True
            with self._lock:
                self._wanted = {}
            self._say('')
            log.info(f'[sonos] {self.room}: left to another player, going on')
            return
        address = self._find()
        if op == 'play':
            entries, start, paused = args
            self._left = False
            self._play(address, entries, start, paused)
        elif op == 'pause':
            if self._loaded:
                self._expecting('PAUSED_PLAYBACK')
                _soap(address, 'AVTransport', 'Pause', InstanceID=0)
            elif not self._left and self._entries:
                self._take(address, 'pause')        # (lost meanwhile, playing on)
        elif op == 'resume':
            self._left = False
            if not self._loaded and self._entries and self._take(address, 'take'):
                pass                                # (playing on already)
            elif not self._loaded and self._entries and 0 <= self._index < len(self._entries):
                # (lost meanwhile, or ended: loaded again where it was)
                self._play(address, self._entries[self._index:], self.position_now(), False)
            elif self._loaded:
                self._expecting('PLAYING')
                _soap(address, 'AVTransport', 'Play', InstanceID=0, Speed=1)
        elif op == 'stop':
            self._expect = None
            self._say('')
            try:
                if self._loaded:
                    _soap(address, 'AVTransport', 'Stop', InstanceID=0)
                    self._loaded = False
                elif not self._left and self._entries:
                    self._take(address, 'stop')
            except SonosError as e:
                if e.unreachable:
                    raise
                self._loaded = False
                log.info(f'[sonos] {self.room}: stop: {e}')
        elif op == 'wanted':
            with self._lock:
                wanted, self._wanted = self._wanted, {}
            if 'upcoming' in wanted and self._loaded:
                self._upcoming(address, wanted['upcoming'])
            elif 'upcoming' in wanted and self._entries:        # (for when it plays again)
                self._entries = self._entries[:self._index + 1] + wanted['upcoming']
            elif 'upcoming' in wanted:
                with self._lock:
                    self._wanted.setdefault('upcoming', wanted['upcoming'])
            if 'seek' in wanted and self._loaded:
                if self._anchor[2]:
                    self._expecting('PLAYING')      # (TRANSITIONING while it fetches from there: held)
                    self._set_anchor(False)
                self._last_rel = None
                _soap(address, 'AVTransport', 'Seek', InstanceID=0, Unit='REL_TIME', Target=_clock(wanted['seek']))
            if 'volume' in wanted and wanted['volume'] != self._volume:
                self._volume, self._volume_sent = wanted['volume'], time.monotonic()
                if self._group > 1:
                    _soap(address, 'GroupRenderingControl', 'SetGroupVolume', InstanceID=0, DesiredVolume=self._volume)
                else:
                    _soap(address, 'RenderingControl', 'SetVolume', InstanceID=0, Channel='Master', DesiredVolume=self._volume)
            if 'mute' in wanted and wanted['mute'] != self._muted:
                self._muted = wanted['mute']
                if self._group > 1:
                    _soap(address, 'GroupRenderingControl', 'SetGroupMute', InstanceID=0, DesiredMute=int(self._muted))
                else:
                    _soap(address, 'RenderingControl', 'SetMute', InstanceID=0, Channel='Master', DesiredMute=int(self._muted))

    # the room's queue

    def _url(self, address, entry):
        """(the URL the room fetches entry from, its MIME type, its cover's URL); None when it has none."""
        path, server = entry['path'], file_server()
        cover = _cover(path) if path and os.path.isfile(path) else None
        cover_url = server.url(cover, address) if cover else entry.get('cover') or ''
        if path and os.path.isfile(path):
            media = _info(path)
            if _needs_transcoding(path, media):
                rate = int(getattr(getattr(media, 'info', None), 'sample_rate', 0) or 0)
                rate = 44100 if rate and rate % 44100 == 0 else 48000
                name = os.path.splitext(os.path.basename(path))[0] + '.flac'
                return server.url(lambda: _transcoded(path, rate), address, name), 'audio/flac', cover_url
            from cutemusic.sharing import TYPES
            return server.url(path, address), TYPES.get(os.path.splitext(path)[1].lower(), 'audio/mpeg'), cover_url
        if entry.get('url'):
            from cutemusic.sharing import TYPES
            return entry['url'], TYPES.get(os.path.splitext(path or '')[1].lower(), 'audio/mpeg'), cover_url
        return None

    def _add(self, address, entry, number):
        found = self._url(address, entry)
        if found is None:
            raise SonosError(f'{os.path.basename(entry.get("path") or "")}: nowhere to fetch it from')
        url, kind, cover_url = found
        entry['sent'] = url
        _soap(address, 'AVTransport', 'AddURIToQueue', timeout=10, InstanceID=0, EnqueuedURI=url,
              EnqueuedURIMetaData=_didl(url, entry, cover_url, kind), DesiredFirstTrackNumberEnqueued=number,
              EnqueueAsNext=0)

    def _fill(self, count):
        """count more of the entries into the room's queue (up to the end)."""
        while count > 0 and self._added < len(self._entries):
            try:
                self._add(self._address, self._entries[self._added], self._added + 1)
            except SonosError as e:
                if e.unreachable:
                    raise
                log.warning(f'[sonos] {self.room}: {e}: left out')
                del self._entries[self._added]
                continue
            self._added += 1
            count -= 1

    def _play(self, address, entries, start, paused):
        """entries[0] from start: a jump in the room's queue when it has them as they are, else the room's queue
        made of them."""
        paths = [entry['path'] for entry in entries]
        have = [entry['path'] for entry in self._entries]
        at = None
        if self._loaded and paths[0] in have:
            index = have.index(paths[0])
            if have[index:] == paths:
                at = index
        if at is None and not self.sure:
            other = self._other(address)
            if other:
                log.info(f'[sonos] {self.room} plays {other}: asked first')
                self._entries, self._added, self._index, self._loaded = entries, 0, 0, False
                self._say('')
                self.busy.emit(other)
                return
        if at is None:
            self.sure = False
            self._say(f'Loading on {self.room}...')
            self._expecting('PLAYING' if not paused else 'STOPPED', 10.0)
            _soap(address, 'AVTransport', 'RemoveAllTracksFromQueue', InstanceID=0)
            self._entries, self._added, self._index = entries, 0, 0
            self._fill(1)
            if not self._added:
                raise SonosError(f'{os.path.basename(paths[0])} cannot be played there')
            _soap(address, 'AVTransport', 'SetAVTransportURI', InstanceID=0,
                  CurrentURI=f'x-rincon-queue:{self._uuid}#0', CurrentURIMetaData='')
            at = 0
            log.info(f'[sonos] {self.room}: its queue made of {len(entries)} songs')
        else:
            self._expecting('PLAYING' if not paused else 'PAUSED_PLAYBACK', 6.0)
            while self._added <= at:
                self._fill(1)
        self._loaded, self._played, self._index, self._last_rel = True, False, at, None
        _soap(address, 'AVTransport', 'Seek', InstanceID=0, Unit='TRACK_NR', Target=at + 1)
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
        else:
            self._expect = None
            self._say('')
        log.info(f'[sonos] {self.room}: song {at + 1}, {os.path.basename(paths[0])}' +
                 (f' from {start:.1f} s' if start > 0.5 else '') + (' (paused)' if paused else ''))
        self._levels_of(self._entries[at])

    @staticmethod
    def _other(address):
        """What the room plays now that no CuteMusic gave it (Spotify, a radio, the TV), by name; '' nothing."""
        if _soap(address, 'AVTransport', 'GetTransportInfo', InstanceID=0).get('CurrentTransportState') != 'PLAYING':
            return ''
        uri = _soap(address, 'AVTransport', 'GetMediaInfo', InstanceID=0).get('CurrentURI') or ''
        if uri.startswith('x-rincon-queue:'):
            uri = _soap(address, 'AVTransport', 'GetPositionInfo', InstanceID=0).get('TrackURI') or ''
            if not uri or uri.startswith(('http://', 'https://')):
                return ''
        return ('Spotify' if 'spotify' in uri.lower() else 'the TV' if uri.startswith('x-sonos-htastream') else
                'a line in' if uri.startswith('x-rincon-stream') else 'something else')

    def _upcoming(self, address, entries):
        """The songs after the one playing made as entries (those already there and the same kept)."""
        index = self._index
        have = [entry['path'] for entry in self._entries[index + 1:]]
        wanted = [entry['path'] for entry in entries]
        if have == wanted:
            return
        same = 0
        while same < min(len(have), len(wanted)) and have[same] == wanted[same]:
            same += 1
        first = index + 1 + same            # the first entry to change
        if self._added > first:
            _soap(address, 'AVTransport', 'RemoveTrackRangeFromQueue', InstanceID=0, UpdateID=0,
                  StartingIndex=first + 1, NumberOfTracks=self._added - first)
            self._added = first
        self._entries = self._entries[:first] + entries[same:]
        log.info(f'[sonos] {self.room}: {len(entries)} songs next ({len(entries) - same} changed)')

    def _levels_of(self, entry):
        """The song's levels found, in a thread (levels.find: here, else around); then the next song's, ahead."""
        path = entry['path']
        if not path:
            return

        def work():
            from cutemusic.levels import find
            from cutemusic.sync import _decode_levels

            def partly(levels):         # (an episode's, worked out while it plays)
                with self._lock:
                    if self.path == path:
                        self.levels, self.levels_partial = levels, True
            data = find(entry, partly=partly, wanted=lambda: self.path == path)
            decoded = _decode_levels(data) if data else None
            if data and decoded is None:
                log.warning(f'[levels] {os.path.basename(path or "")}: not readable, meters dead')
            with self._lock:
                if self.path != path:
                    return
                self.levels, self.levels_partial = decoded, False
            self._levels_ahead()
        threading.Thread(target=work, name='sonos levels', daemon=True).start()

    AHEAD = 2           # songs whose levels are found while one plays
    AHEAD_AGAIN = 45    # s before the end of a song: those ahead not found looked for once more
    _ahead_missing = False

    def _levels_ahead(self):
        """In a thread: the next songs' levels found (kept: there at once when they play)."""
        from cutemusic.levels import find
        self._ahead_missing, path = False, self.path
        for entry in self._entries[self._index + 1:self._index + 1 + self.AHEAD]:
            if self.path != path:
                return          # (another song: it looks ahead itself)
            if find(entry, ahead=True) is None:
                self._ahead_missing = True

    # looking at the room

    def _look(self):
        address = self._address
        now = time.monotonic()
        self._looks += 1
        transport = _soap(address, 'AVTransport', 'GetTransportInfo', InstanceID=0).get('CurrentTransportState')
        info = _soap(address, 'AVTransport', 'GetPositionInfo', InstanceID=0)
        position, duration = _seconds(info.get('RelTime')), _seconds(info.get('TrackDuration'))
        try:
            track = int(info.get('Track') or 0)
        except ValueError:
            track = 0
        expect = self._expect
        if expect is not None:
            if transport == expect[0]:
                self._expect = expect = None
                self._say('')
            elif now < expect[1]:
                # not yet what was asked (still TRANSITIONING, or the state before it): held where it is
                if expect[0] == 'PLAYING' and transport == 'TRANSITIONING':
                    self._say(f'Buffering on {self.room}...')
                return
            else:
                log.info(f'[sonos] {self.room}: {transport}, not {expect[0]} as asked')
                self._expect = expect = None
                if transport == 'TRANSITIONING':
                    self._say(f'{self.room} is slow to start...')
                    return
                self._say('')
        if self._looks % VOLUME_LOOK == 1:
            media = _soap(address, 'AVTransport', 'GetMediaInfo', InstanceID=0).get('CurrentURI') or ''
            if not media.startswith(f'x-rincon-queue:{self._uuid}'):
                log.info(f'[sonos] {self.room} plays something else now ({media[:80]})')
                self._loaded = False
                self._set_anchor(False)
                self.lost.emit(f'{self.room} plays something else now')
                return
            self._report_volume()
        if transport == 'STOPPED' and self._played and self._anchor[2]:
            # it played and stopped by itself: the end of its queue (it is back on its first song, stopped)
            self._loaded = False
            self._set_anchor(False, 0.0)
            log.info(f'[sonos] {self.room}: the end of its queue')
            self.ended.emit()
            return
        if (transport in ('PLAYING', 'PAUSED_PLAYBACK') and track and track - 1 != self._index
                and track - 1 < len(self._entries)):
            # the room went on to another song of its queue (the next, or chosen in the Sonos app)
            self._index = track - 1
            entry = self._entries[self._index]
            with self._lock:
                self.path, self.levels = entry['path'], None
            self._last_rel = None
            self._set_anchor(transport == 'PLAYING', position)
            self._levels_of(entry)
            log.info(f'[sonos] {self.room}: song {track}, {os.path.basename(entry["path"] or "")}')
            if self._played:
                self.playing.emit(entry['path'])
        if transport == 'PLAYING' and not (info.get('TrackURI') or 'http').startswith('http'):
            # something else put in the room's queue (Spotify, from the Sonos app): not ours to pause or stop
            log.info(f'[sonos] {self.room} plays something else now ({info["TrackURI"][:80]})')
            self._loaded, self._left = False, True
            self._set_anchor(False)
            self.lost.emit(f'{self.room} plays something else now')
            return
        if duration:
            self.duration = duration
        if transport == 'PLAYING':
            if not self._played:
                self._played = True
                self.playing.emit(self.path or '')
            self._follow(position, now)
            if self._ahead_missing and self.duration and self.duration - position < self.AHEAD_AGAIN:
                self._ahead_missing = False
                threading.Thread(target=self._levels_ahead, name='sonos levels ahead', daemon=True).start()
        elif transport == 'PAUSED_PLAYBACK':
            self._last_rel = None
            self._set_anchor(False, position if abs(self.position_now() - position) > 1.2 else None)

    def _follow(self, position, now):
        """The position carried on here set from the room's whole second, when it is off."""
        shown, was_playing = self.position_now(), self._anchor[2]
        last = self._last_rel
        if last is not None and was_playing and position == last[0] + 1:
            estimate = position + (now - last[1]) / 2       # (the second changed between the two looks)
            if abs(shown - estimate) > 0.3:
                self._set_anchor(True, estimate)
        elif not was_playing:
            # just started: where it was held, when the room's second agrees, else that second
            self._set_anchor(True, shown if position - 0.05 <= shown < position + 1.0 else position)
        elif not position - 0.05 <= shown < position + 1.1:
            self._set_anchor(True, position + 0.5)
        self._last_rel = (position, now)

    def _report_volume(self, force=False):
        if not force and (time.monotonic() - self._volume_sent < 3.0 or 'volume' in self._wanted):
            return              # (ours still on its way: the room's would take the slider back)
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
