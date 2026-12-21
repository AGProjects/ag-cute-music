"""Libraries on the LAN: one AG CuteMusic shares its music folder (read only, over HTTP), the others find it
(Bonjour/mDNS, _agcutemusic._tcp) and browse it, play its songs here (each fetched first into a cache) and copy
artists, albums or songs into their own music folder.

- LibraryServer: the music folder shared (File -> Share my library on the LAN; always with --headless):
    GET /info                   {name, id, app, version, tracks, public, access}; access: the asker's own, answered
                                even when refused: {state: approved|allowed|pending|denied|revoked, number, message}
    GET /library                {name, id, public, tracks: [{tags..., path: relative to the music folder}]}
                                public: its addresses away from home (public.py), lan: its addresses on the
                                LAN; the clients keep them. Both told only to a client allowed (approved, or
                                approval off): one waiting or refused knows only the address it came by (the LAN's,
                                or the tunnel's); the public ones never in the Bonjour announcement
    GET /file?path=<relative>   a music file (or its .lrc/.txt, or an image of its folder); ranges served
    GET /file/<relative>        the same, the path in the URL (players that go by the URL's extension: AVPlayer)
    GET /extras?path=<relative> the .lrc/.txt of the same name and the images in its folder: [relative paths]
    GET /cover?path=<relative>  a song's cover as the player shows it (in the file, next to it, online, else the
                                artist's picture): the image; 404 when none (for the mobile app, which has no tags)
    GET /lyrics?path=<relative> a song's lyrics as the player reads them (.lrc/.txt, in the tags, online): text/plain
    GET /levels?ref=<JSON> the same for a song asked by its tags (sync.ref: library_id, rel, fp), whoever plays it
    GET /levels?path=<relative> a song's levels and spectrum, worked out ahead (levels.py): the app's VU meter
    GET /scan?libraries=a,b     its libraries read again now (all: none named); this computer only, as /clients;
                                {ok, libraries, message} (ag-cute-music --scan)
    GET /clients                the computers and phones that fetched from it, since it started (this computer
                                only: 127.0.0.1 and header X-AGCuteMusic-Local: the secret in its status file;
                                ag-cute-music --clients)
    POST /tags                  {path, title?, artist?, albumartist?, album?, genre?, year?, track?, disc?}: written in
                                the song's file ('' removes a tag); {ok, track} (its tags as read again), else
                                {ok: false, error}
    POST /rename                {path, name}: the song renamed in its folder (its extension kept when name has none;
                                its .lrc/.txt with it); {ok, path, track}, else {ok: false, error}
    POST /renamefolder          {path, name}: the folder of the song at path renamed (not a library's own folder); its
                                songs read again: {ok, path: the folder's, tracks: [{old, track}]}, else {ok: false, error}
    POST /markers               {path, markers: [[seconds, name, note?]]}: written as the song's chapters (chapters.py), in place
                                of the ones it had ([]: none); {ok, markers}, else {ok: false, error}
    PUT /upload?path=           the request's body written as the file at path (a song, its .lrc/.txt, an image; its folders
                                made), never over another (409); a song added to the library: {ok, path, track?}.
                                &replace=1, for an .lrc or .txt only (a transcript cleaned up): the one there moved to
                                the library's Trash first (trash.py's folder), then this one written
    POST /trash                 {path}: the song moved to its music folder's Trash (trash.py: put back by hand, File ->
                                Empty Trash there deletes it), out of the library; {ok}, else {ok: false, error}
  The POSTs need write rights (access.py: --write N; this computer always): a client without gets 403
  {error: 'read-only', message}. /info's access tells a client whether it has them (write).
  Only files under the music folder, of those kinds. Who may use it: access.py (approval off, as by default: anyone
  on the LAN but the clients refused with --deny or --revoke; on: only those approved); a client refused gets 403
  with {error: 'access', state, number, message}. Clients tell who they are: header X-AGCuteMusic-Client-Id (or
  ?client=<id>, the phone's players and images fetching without our headers), X-AGCuteMusic-Client (user@computer,
  the phone's name; percent-encoded), X-AGCuteMusic-Device (what it is: "Pixel 7, Android 14"). While it runs, its
  state is in ~/.ag-cute-music/sharing/<pid>.json (port, folder, tracks, the scans: ag-cute-music --status).
- Discovery: the shared libraries found on the LAN (python3-zeroconf; without it, File -> Connect to a library...
  by address only).
- fetch_library(): a library's tracks, as Tracks whose path is where they go in the cache
  (~/.ag-cute-music/remote/<id>/<relative path>), with 'remote' (the library's address) and 'rel'.
- Downloader: files fetched one after the other in a thread (to the cache to play, or into the music folder).
"""

import getpass
import http.client
import http.server
import ipaddress
import json
import os
import queue
import socket
import socketserver
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from PyQt6.QtCore import QObject, pyqtSignal

from cutemusic import APP_NAME, __version__, access, util
from cutemusic.library import AUDIO_EXTENSIONS, IMAGE_EXTENSIONS, Track
from cutemusic.util import log

try:
    import zeroconf
except ImportError:
    zeroconf = None


__all__ = ['LibraryServer', 'Discovery', 'Downloader', 'fetch_library', 'library_id', 'library_name', 'post', 'PORT']


SERVICE = '_agcutemusic._tcp.local.'
PORT = 47100
SIDECARS = ('.lrc', '.LRC', '.txt')
SERVED = AUDIO_EXTENSIONS | set(IMAGE_EXTENSIONS) | {'.lrc', '.txt'}
TIMEOUT = 20
STATUS_DIR = os.path.join(util.CONFIG_DIR, 'sharing')      # <pid>.json, one per process sharing (cutemusic.cli)
LOOPBACK = ('127.0.0.1', '::1', '::ffff:127.0.0.1')
CLIENT_HEADER = 'X-AGCuteMusic-Client'      # user@computer (the phone: its name), percent-encoded
CLIENT_ID_HEADER = 'X-AGCuteMusic-Client-Id'        # the installation's id (also ?client=<id>)
DEVICE_HEADER = 'X-AGCuteMusic-Device'      # what it is: "Linux, x86_64", "Pixel 7, Android 14"
CHUNK = 256 * 1024
ENDPOINTS = ['info', 'library', 'file', 'file/', 'extras', 'cover', 'lyrics', 'levels', 'fileinfo', 'tags', 'rename', 'renamefolder', 'trash', 'upload', 'markers']     # /info tells them (the mobile app)
MAX_BODY = 64 * 1024        # a POST's JSON at most
MAX_UPLOAD = 4 << 30        # a PUT /upload's file at most
UPLOADED = AUDIO_EXTENSIONS | set(IMAGE_EXTENSIONS) | {'.lrc', '.txt'}
TYPES = {'.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
         '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac', '.alac': 'audio/mp4', '.wav': 'audio/wav',
         '.aif': 'audio/aiff', '.aiff': 'audio/aiff', '.wma': 'audio/x-ms-wma', '.jpg': 'image/jpeg',
         '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
         '.lrc': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8'}


def library_id():
    """This instance's id (kept in the settings): its own library is not listed among the remote ones."""
    value = util.settings().value('sharing/id', '', type=str)
    if not value:
        value = uuid.uuid4().hex[:12]
        util.settings().setValue('sharing/id', value)
    return value


def library_name():
    return util.settings().value('sharing/name', '', type=str) or socket.gethostname().split('.')[0]


def cache_root(identifier):
    return os.path.join(util.CONFIG_DIR, 'remote', identifier)


# Sharing

class _Handler(http.server.BaseHTTPRequestHandler):
    server_version = f'AGCuteMusic/{__version__}'
    protocol_version = 'HTTP/1.1'

    def log_message(self, format, *args):
        pass        # no line a request

    def _json(self, data):
        body = json.dumps(data).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _local(self, relative):
        """The file a relative path names, when under its library's folder and of a kind served; else None."""
        for root, rest in self.server.library.resolve(relative):
            if not root or not rest:
                continue
            path = os.path.realpath(os.path.join(root, rest))
            if not path.startswith(os.path.realpath(root) + os.sep) or os.path.splitext(path)[1].lower() not in SERVED:
                continue
            if os.path.isfile(path):
                return path
        return None

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query)
        relative = (query.get('path') or [''])[0]
        if url.path.startswith('/file/'):
            url, relative = url._replace(path='/file'), urllib.parse.unquote(url.path[len('/file/'):])
        library = self.server.library
        address = self.client_address[0]
        if url.path in ('/clients', '/scan'):
            if address not in LOOPBACK or self.headers.get('X-AGCuteMusic-Local', '') != library.secret:
                self.send_error(403)
                return
            if url.path == '/clients':
                self._json(library.clients())
            else:
                names = [name for name in (query.get('libraries') or [''])[0].split(',') if name]
                self._json(library.scan(names))
            return
        refused = self._identify(query, url.path, relative)
        if refused is not None and url.path != '/info':
            self._refuse(refused)
            return
        try:
            if url.path == '/info':
                self._json({'name': library.name, 'id': library.id, 'app': APP_NAME, 'version': __version__,
                            'tracks': len(library.tracks), 'endpoints': ENDPOINTS,
                            'libraries': library.parts() if refused is None else [],
                            'public': library.public if refused is None else [], 'lan': self._lan(refused),
                            'access': self._access(refused)})
            elif url.path == '/library':
                chosen = [name for name in (query.get('libraries') or [''])[0].split(',') if name] or None
                self._json({'name': library.name, 'id': library.id, 'public': library.public, 'lan': self._lan(None),
                            'libraries': library.parts(self._may_write()), 'tracks': library.shared_tracks(chosen)})
            elif url.path == '/extras':
                path = self._local(relative)
                if path is None:
                    self.send_error(404)
                    return
                self._json(library.extras(path))
            elif url.path == '/levels':
                path = self._local(relative)
                if path is None and query.get('ref'):       # (asked by its tags: a song from elsewhere)
                    try:
                        path = library.find_song(json.loads(query['ref'][0]))
                    except (ValueError, TypeError, AttributeError):
                        path = None
                from cutemusic.levels import levels
                data = levels(path) if path is not None and os.path.splitext(path)[1].lower() in AUDIO_EXTENSIONS else None
                if data is None:
                    self.send_error(404)
                    return
                self._bytes(data, 'application/json', compress=True)
            elif url.path == '/fileinfo':
                from cutemusic.library import file_details
                path = self._local(relative)
                details = file_details(path) if path is not None else None
                if details is None:
                    self.send_error(404)
                    return
                self._json(details)
            elif url.path in ('/cover', '/lyrics'):
                path = self._local(relative)
                if path is None or os.path.splitext(path)[1].lower() not in AUDIO_EXTENSIONS:
                    self.send_error(404)
                    return
                if url.path == '/cover':
                    self._cover(library.track(path))
                else:
                    self._lyrics(library.track(path))
            elif url.path == '/file':
                path = self._local(relative)
                if path is None:
                    self.send_error(404)
                    return
                self._file(path)
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _identify(self, query, endpoint, relative=''):
        """Who asks (self._key: its id, else its address), recorded; None when it may use the library, else its
        access entry (refused)."""
        address = self.client_address[0]
        identifier = self.headers.get(CLIENT_ID_HEADER, '') or (query.get('client') or [''])[0]
        self._key = f'id:{identifier[:64]}' if identifier else f'address:{address}'
        return self.server.library.seen(self._key, address, self.headers.get('User-Agent', ''),
                                        urllib.parse.unquote(self.headers.get(CLIENT_HEADER, ''))[:100],
                                        urllib.parse.unquote(self.headers.get(DEVICE_HEADER, ''))[:100], endpoint, relative)

    def _who(self):
        entry = access.load()['clients'].get(getattr(self, '_key', ''))
        name = (entry or {}).get('name') or self.client_address[0]
        return f'{name} (client {entry["number"]})' if entry and entry.get('number') else name

    def _may_write(self):
        """This computer (trusted), or a client given write rights (access.py)."""
        library = self.server.library
        if self.client_address[0] in LOOPBACK and library.trust_loopback:
            return True
        data = access.load()
        return access.can_write(data, data['clients'].get(getattr(self, '_key', '')))

    def _answer(self, status, data):
        body = json.dumps(data).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_PUT(self):
        """/upload?path=: a file added to the library (a song, its .lrc/.txt, a cover), by a client given write rights
        (read only: 403), its body streamed to disk; never over another file (409)."""
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query)
        library = self.server.library
        relative = (query.get('path') or [''])[0]
        refused = self._identify(query, url.path, relative)
        if refused is not None:
            self._refuse(refused)
            return
        if url.path != '/upload':
            self.send_error(404)
            return
        if not self._may_write():
            log.warning(f'[sharing] {self._who()} upload {relative}: refused (read only)')
            number = (access.load()['clients'].get(self._key) or {}).get('number')
            self._answer(403, dict(error='read-only', ok=False,
                                   message=f'Read only: {library_name()} has not given this device write rights'
                                           + (f' (there: ag-cute-music --write {number})' if number else '')))
            return
        try:
            length = int(self.headers.get('Content-Length') or -1)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_UPLOAD:
            self._answer(413 if length > MAX_UPLOAD else 411, dict(ok=False, error='no length' if length < 0 else 'too big'))
            return
        log.info(f'[sharing] {self._who()} PUT /upload {relative}: {length} bytes')
        try:
            status, answer = library.upload(relative, self.rfile, length,
                                            replace=(query.get('replace') or [''])[0] in ('1', 'yes', 'true'))
        except (BrokenPipeError, ConnectionResetError):
            log.warning(f'[sharing] {self._who()} PUT /upload {relative}: the connection went')
            return
        except Exception as e:
            import traceback
            log.error(f'[sharing] {self._who()} PUT /upload {relative}: {e}\n{traceback.format_exc()}')
            status, answer = 500, dict(ok=False, error=f'{type(e).__name__}: {e}')
        if answer.get('ok'):
            log.info(f'[sharing] {self._who()} uploaded {answer["path"]} ({length} bytes)')
        else:
            log.warning(f'[sharing] {self._who()} upload {relative}: {answer.get("error")}')
        self._answer(status, answer)

    def do_POST(self):
        """/tags, /rename, /renamefolder, /trash: a song's file changed, by a client given write rights (read only: 403)."""
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query)
        library = self.server.library
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY:
            log.warning(f'[sharing] {self.client_address[0]} POST {url.path}: {length} bytes, refused')
            self.send_error(413 if length > MAX_BODY else 400)
            return
        try:
            asked = json.loads(self.rfile.read(length) or b'{}')
            if not isinstance(asked, dict):
                raise ValueError('not an object')
        except ValueError:
            log.warning(f'[sharing] {self.client_address[0]} POST {url.path}: not JSON')
            self._answer(400, dict(ok=False, error='not JSON'))
            return
        relative = str(asked.get('path') or '')
        refused = self._identify(query, url.path, relative)
        log.info(f'[sharing] {self._who()} POST {url.path}: '
                 + ', '.join(f'{key} {str(value)[:120]!r}' for key, value in asked.items()))
        if refused is not None:
            log.warning(f'[sharing] {self._who()} POST {url.path}: refused ({refused.get("state") if isinstance(refused, dict) else refused})')
            self._refuse(refused)
            return
        if url.path not in ('/tags', '/rename', '/renamefolder', '/trash', '/markers'):
            log.warning(f'[sharing] {self._who()} POST {url.path}: no such request')
            self.send_error(404)
            return
        if not self._may_write():
            log.warning(f'[sharing] {self._who()} {url.path} {relative}: refused (read only)')
            number = (access.load()['clients'].get(self._key) or {}).get('number')
            self._answer(403, dict(error='read-only', ok=False,
                                   message=f'Read only: {library_name()} has not given this device write rights'
                                           + (f' (there: ag-cute-music --write {number})' if number else '')))
            return
        path = self._local(relative)
        if path is None or os.path.splitext(path)[1].lower() not in AUDIO_EXTENSIONS:
            log.warning(f'[sharing] {self._who()} POST {url.path}: no song {relative}')
            self._answer(404, dict(ok=False, error=f'no song {relative}'))
            return
        try:
            if url.path == '/tags':
                answer = library.retag(path, {field: asked[field] for field in asked if field != 'path'})
            elif url.path == '/trash':
                answer = library.trash(path)
            elif url.path == '/markers':
                answer = library.set_markers(path, asked.get('markers'))
            elif url.path == '/renamefolder':
                answer = library.rename_folder(path, str(asked.get('name') or ''))
            else:
                answer = library.rename(path, str(asked.get('name') or ''))
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:      # (answered all the same: else the client hears its connection closed, no more)
            import traceback
            log.error(f'[sharing] {self._who()} POST {url.path} {relative}: {e}\n{traceback.format_exc()}')
            answer = dict(ok=False, error=f'{type(e).__name__}: {e}')
        if answer.get('ok'):
            log.info(f'[sharing] {self._who()} {url.path[1:]} {relative}'
                     + (f' -> {answer["path"]}' if url.path in ('/rename', '/renamefolder') else
                        f': {len(answer["markers"])} markers' if url.path == '/markers' else ': to the Trash' if url.path == '/trash' else
                        ': ' + ', '.join(f'{k} {v!r}' for k, v in asked.items() if k != 'path')))
        else:
            log.warning(f'[sharing] {self._who()} {url.path[1:]} {relative}: {answer.get("error")}')
        self._answer(200 if answer.get('ok') else 400, answer)

    def _lan(self, refused):
        """The library's addresses on the LAN, for a client allowed (refused: none)."""
        if refused is not None:
            return []
        bound = self.server.server_address[0]
        if bound in LOOPBACK or bound == 'localhost':      # behind a reverse proxy: reached only at its public URL
            return []
        addresses = [bound] if bound and bound not in ('0.0.0.0', '::') else _addresses()
        return [f'http://{address}:{self.server.library.port}' for address in addresses]

    def _access(self, refused):
        """The asker's access, as /info tells it: {state, number, message}."""
        if refused is not None:
            return self._refusal(refused)
        entry = access.load()['clients'].get(getattr(self, '_key', ''))
        if entry is None:       # this computer (trusted), or not recorded
            return dict(state='allowed', number=None, message='', write=self._may_write())
        state = 'approved' if entry['state'] == 'approved' else 'allowed'
        return dict(state=state, number=entry.get('number'), message='', write=bool(entry.get('write')))

    def _refusal(self, client):
        state, number = client.get('state'), client.get('number')
        if state == 'pending' or (state == 'seen' and access.load().get('approval')):
            state = 'pending'
            message = f'Waiting for approval on {library_name()}: ag-cute-music --approve {number} there'
        else:
            message = f'Access {state} by {library_name()} (client {number})'
        return dict(state=state, number=number, message=message)

    def _refuse(self, client):
        body = json.dumps(dict(error='access', **self._refusal(client))).encode('utf-8')
        self.send_response(403)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _bytes(self, body, kind, compress=False):
        """compress: gzipped when the client takes it (the levels: ~130 KB of JSON a song, a quarter gzipped)."""
        gzipped = compress and 'gzip' in (self.headers.get('Accept-Encoding') or '')
        if gzipped:
            import gzip
            body = gzip.compress(body, compresslevel=6)
        self.send_response(200)
        if gzipped:
            self.send_header('Content-Encoding', 'gzip')
            self.send_header('Vary', 'Accept-Encoding')
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'max-age=3600')
        self.end_headers()
        self.wfile.write(body)

    def _cover(self, track):
        from cutemusic.library import read_artist_image, read_cover
        data, path = read_cover(track)
        path = path or (None if data else read_artist_image(track))
        if data is None and path:
            try:
                with open(path, 'rb') as f:
                    data = f.read()
            except OSError:
                data = None
        if not data:
            self.send_error(404)
            return
        kind = 'image/png' if data[:8] == b'\x89PNG\r\n\x1a\n' else 'image/webp' if data[8:12] == b'WEBP' else 'image/jpeg'
        self._bytes(data, kind)

    def _lyrics(self, track):
        from cutemusic.library import read_lyrics
        text = read_lyrics(track)
        if not text:
            self.send_error(404)
            return
        self._bytes(text.encode('utf-8'), 'text/plain; charset=utf-8')

    def _file(self, path):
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
        with open(path, 'rb') as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                data = f.read(min(CHUNK, left))
                if not data:
                    break
                self.wfile.write(data)
                left -= len(data)
                self.server.library.sent(self._key, len(data))


class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        """A client that went away (the connection reset or broken): no traceback on the console; anything else logged."""
        import sys
        error = sys.exc_info()[1]
        if isinstance(error, (ConnectionError, TimeoutError)):
            return
        log.warning(f'[sharing] request from {client_address[0]}: {error!r}')


class LibraryServer(object):
    """The music folder shared on the LAN, and announced (Bonjour) when python3-zeroconf is there."""

    def __init__(self):
        self.libraries = {}         # name -> (folder, [Track]): one (the window's, a --music) or several (server.ini)
        self.name = library_name()
        self.id = library_id()
        self.port = None
        self._server = None
        self._announcement = None
        self._lock = threading.Lock()
        self._shared = None
        self._by_path = None
        self._by_key = None         # find_song's
        self._clients = {}
        self._clients_lock = threading.Lock()
        self._state = dict(headless=False)
        self._started = None
        self.public = []                # its public addresses (public.py), told to the clients
        self.trust_loopback = True      # False while tunnelled: the visitors from the Internet come from 127.0.0.1
        self.secret = uuid.uuid4().hex      # /clients, /scan: only who can read the status file (cli.py)
        self.on_scan = None         # the headless service's: its libraries read again (names; none: all) -> message
        self.on_changed = None      # a client changed files ([old path, new path]): called in the GUI thread (the window)

    def set_public(self, urls, tunnelled):
        if list(urls) != self.public or self.trust_loopback == tunnelled:
            self.public, self.trust_loopback = list(urls), not tunnelled
            self._write_status()

    def set_library(self, tracks, root, name=None):
        """A library's tracks: without a name, the only one (the window's music folder: any other dropped); with one,
        that library of several (the headless service, server.ini). With one library alone the paths told are
        relative to its folder (as ever); with several, <library name>/<path>, each track with its library."""
        with self._lock:
            if name is None:
                self.libraries = {}
                name = os.path.basename(root.rstrip(os.sep)) or 'Music'
            self.libraries[name] = (root, list(tracks))
            self._shared, self._by_path, self._by_key = None, None, None
        self._write_status()

    def set_libraries(self, names):
        """Only these libraries (the others dropped)."""
        with self._lock:
            self.libraries = {name: self.libraries.get(name, (folder, [])) for name, folder in names}
            self._shared, self._by_path, self._by_key = None, None, None
        self._write_status()

    def find_song(self, ref):
        """The file here of the song a ref names (sync.ref: {library_id, rel, fp}): by its path when it is of this
        library, else the same song by its tags, its length within 2 s; None."""
        if ref.get('library_id') == self.id and ref.get('rel'):
            for root, rest in self.resolve(ref['rel']):
                path = os.path.realpath(os.path.join(root, rest)) if root and rest else ''
                if path.startswith(os.path.realpath(root or '') + os.sep) and os.path.isfile(path):
                    return path
        fp = ref.get('fp')
        if not isinstance(fp, list) or len(fp) != 6:
            return None
        from cutemusic.library import song_key
        with self._lock:
            by_key = self._by_key
            if by_key is None:
                by_key = {}
                for track in self.tracks:
                    key = song_key(track)
                    if key is not None:
                        by_key.setdefault(key, []).append((track['path'], float(track.get('duration') or 0)))
                self._by_key = by_key
        length = float(fp[5] or 0)
        return next((path for path, duration in by_key.get(tuple(fp[:5]), ())
                     if (not length or not duration or abs(duration - length) <= 2) and os.path.isfile(path)), None)

    @property
    def tracks(self):
        return [track for _, tracks in self.libraries.values() for track in tracks]

    @property
    def root(self):
        """The first library's folder ('' none): the window's one."""
        return next(iter(self.libraries.values()))[0] if self.libraries else ''

    def scan(self, names):
        """/scan: the libraries named (none: all) read again now, by the service (in its thread); {ok, message}."""
        unknown = [name for name in names if name not in self.libraries]
        if unknown:
            return dict(ok=False, message=f'no library {", ".join(unknown)} (they are: {", ".join(self.libraries)})')
        if self.on_scan is None:
            return dict(ok=False, message='only the headless service reads its libraries on request')
        done = threading.Event()
        answer = {}

        def ask():
            answer.update(self.on_scan(names))
            done.set()
        util.call_in_gui_thread(ask)
        if not done.wait(10):
            return dict(ok=False, message='the service did not answer')
        return answer

    def parts(self, folders=False):
        """The libraries as told (to a client allowed only): [{name, tracks}]; their folders here too (folder) to one
        that may change them (Edit metadata: the file there)."""
        with self._lock:
            return [dict(name=name, tracks=len(tracks), **(dict(folder=folder) if folders else {}))
                    for name, (folder, tracks) in self.libraries.items()]

    def resolve(self, relative):
        """[(folder, path in it)] a path as told may name, tried in turn: <library>/<path> with several, the path
        alone with one; with several, a path whose first part is no library's (told before there were several: a
        client's queue, its saved songs) looked for in each library's folder."""
        with self._lock:
            folders = [folder for folder, _ in self.libraries.values()]
            if len(folders) == 1:
                return [(folders[0], relative)]
            name, _, rest = (relative or '').partition('/')
            if name in self.libraries:
                return [(self.libraries[name][0], rest)]
            return [(folder, relative) for folder in folders]

    def note(self, **state):
        """What the status file tells besides the port and the folder (headless, scanning, scanned, rescan...)."""
        self._state.update(state)
        self._write_status()

    def _status_path(self):
        return os.path.join(STATUS_DIR, f'{os.getpid()}.json')

    def _write_status(self):
        if self._server is None:
            return
        libraries = [dict(name=name, root=folder, tracks=len(tracks)) for name, (folder, tracks) in self.libraries.items()]
        status = dict(self._state, pid=os.getpid(), port=self.port, root=self.root, name=self.name, id=self.id, libraries=libraries,
                      version=__version__, started=self._started, tracks=len(self.tracks), public=self.public,
                      trust_loopback=self.trust_loopback, secret=self.secret)
        try:
            os.makedirs(STATUS_DIR, mode=0o700, exist_ok=True)
            partial = self._status_path() + '.part'
            with os.fdopen(os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
                json.dump(status, f)
            os.replace(partial, self._status_path())
        except OSError as e:
            log.warning(f'[sharing] cannot write {self._status_path()}: {e}')

    def seen(self, key, address, agent, name, device, endpoint, relative):
        """A request from the client key (its id, else its address): who it is, when, what it fetched; recorded in
        access.py when new or changed. None when it may use the library, else its access entry (refused)."""
        now = time.time()
        local = address in LOOPBACK and self.trust_loopback     # this computer: never refused, not in access.json
        entry = None
        if not local:
            data = access.load()
            entry = data['clients'].get(key)
            if entry is None or (name and entry.get('name') != name) or (device and entry.get('device') != device) \
                    or entry.get('address') != address:
                try:
                    entry = access.seen(key, name, device, address)
                    if entry['state'] == 'pending' and entry.get('first', 0) >= now - 1:
                        log.info(f'[sharing] {name or address} asks for access: ag-cute-music --approve {entry["number"]}')
                except OSError as e:
                    log.warning(f'[sharing] cannot record client {key}: {e}')
                data = access.load()
        # how it came: through the tunnel (ag-cute-tunnels' client connects from here), on the LAN, or from here
        route = 'this computer' if local else 'the tunnel' if address in LOOPBACK else f'the LAN ({address})'
        refused = entry is not None and not access.allowed(data, entry)
        said = []
        with self._clients_lock:
            client = self._clients.get(key)
            if client is None:
                client = self._clients[key] = dict(key=key, address=address, name='', device='', agent='', first=now, requests=0,
                                                   files=0, bytes=0, file=None, file_at=None, refused=0, route=None, told=0.0)
            client['last'] = now
            client['requests'] += 1
            client['address'] = address
            client['agent'] = agent or client['agent']
            client['name'] = name or client['name']
            client['device'] = device or client['device']
            who = client['name'] or (entry or {}).get('name') or address
            number = f' (client {entry["number"]})' if entry and entry.get('number') else ''
            if refused:
                client['refused'] += 1
                if now - client['told'] > 60:       # at most a line a minute for one refused
                    client['told'] = now
                    said.append(f'{who}{number} refused ({entry.get("state")}), through {route}')
                return_value = entry
            else:
                if client['route'] != route:        # connected (first time since the service started, or another way)
                    state = 'approved' if entry and entry.get('state') == 'approved' else 'allowed'
                    said.append(f'{who}{number} connected through {route}, {state}' +
                                (f' ({client["device"]})' if client['device'] else ''))
                    client['route'] = route
                if endpoint == '/library':
                    said.append(f'{who}{number} reads the library ({len(self.tracks)} tracks) through {route}')
                if endpoint == '/file' and relative and os.path.splitext(relative)[1].lower() in AUDIO_EXTENSIONS:
                    if relative != client['file']:
                        client['files'] += 1
                        said.append(f'{who}{number} plays {os.path.splitext(os.path.basename(relative))[0]} through {route}')
                    client['file'], client['file_at'] = relative, now
                return_value = None
        for line in said:
            log.info(f'[sharing] {line}')
        return return_value

    def sent(self, key, count):
        with self._clients_lock:
            client = self._clients.get(key)
            if client is not None:
                client['bytes'] += count

    def clients(self):
        with self._clients_lock:
            return sorted((dict(client) for client in self._clients.values()), key=lambda client: -client['last'])

    def track(self, path):
        """The library's Track of path (its tags, for what is looked up online), else one with the path alone."""
        with self._lock:
            if self._by_path is None:
                self._by_path = {os.path.realpath(track.path): track for _, tracks in self.libraries.values() for track in tracks}
            return self._by_path.get(path) or Track(path=path)

    def _folder_of(self, path):
        """(library name, folder) path is in, else (None, None)."""
        with self._lock:
            for name, (folder, _) in self.libraries.items():
                if path.startswith(os.path.realpath(folder).rstrip(os.sep) + os.sep) or \
                        path.startswith(folder.rstrip(os.sep) + os.sep):
                    return name, folder
        return None, None

    def _replaced(self, old, track):
        """The library's track of path old replaced by track (read again: tags changed, renamed); it as told."""
        with self._lock:
            for name, (folder, tracks) in self.libraries.items():
                for index, known in enumerate(tracks):
                    if known.path == old or os.path.realpath(known.path) == old:
                        if not track.get('duration'):
                            track['duration'] = known.get('duration') or 0.0
                        tracks[index] = track
                        self._shared, self._by_path, self._by_key = None, None, None
                        several = len(self.libraries) > 1
                        prefix = folder.rstrip(os.sep) + os.sep
                        told = dict(track, path=(f'{name}/' if several else '') + track.path[len(prefix):], library=name)
                        break
                else:
                    continue
                break
            else:
                told = None
        self._write_status()
        if self.on_changed is not None:
            util.call_in_gui_thread(self.on_changed, [old, track.path])
        return told

    def retag(self, path, changes):
        """POST /tags: changes written in path's tags (library.write_tags), the track read again. {ok, track}."""
        from cutemusic.library import TAG_FIELDS, read_track, write_tags
        changes = {field: value for field, value in changes.items() if field in TAG_FIELDS}
        if not changes:
            return dict(ok=False, error=f'nothing to change (the tags: {", ".join(TAG_FIELDS)})')
        for field in ('year', 'track', 'disc'):
            value = str(changes.get(field, '') or '').strip()
            if value and not value.isdigit():
                return dict(ok=False, error=f'{field}: a number')
            if field == 'year' and value and len(value) != 4:
                return dict(ok=False, error='year: four digits')
        error = write_tags(path, changes)
        if error:
            return dict(ok=False, error=error)
        _, folder = self._folder_of(path)
        track = read_track(path, folder or os.path.dirname(path), durations=False)
        return dict(ok=True, track=self._replaced(path, track))

    def rename(self, path, name):
        """POST /rename: library.rename_song (in its folder, its .lrc/.txt with it, never over another file), the
        track read again. {ok, path, track}."""
        from cutemusic.library import read_track, rename_song
        target, error = rename_song(path, name)
        if error:
            return dict(ok=False, error=error)
        library, folder = self._folder_of(target)
        track = read_track(target, folder or os.path.dirname(target), durations=False)
        told = self._replaced(path, track)
        return dict(ok=True, path=told['path'] if told else os.path.basename(target), track=told)

    def set_markers(self, path, markers):
        """POST /markers: the song's markers (chapters.write_markers), in place of its own. {ok, markers}."""
        from cutemusic.chapters import normalized, writable, write_markers
        try:
            markers = [(seconds, name[:200], note[:20000]) for seconds, name, note in normalized(markers)]
        except (TypeError, ValueError, IndexError):
            return dict(ok=False, error='markers: [[seconds, name, note?]]')
        if len(markers) > 500 or any(marker[0] < 0 for marker in markers):
            return dict(ok=False, error='markers: at most 500, from 0 s')
        if not writable(path):
            return dict(ok=False, error=f'no markers in a {os.path.splitext(path)[1]} file')
        if not write_markers(path, markers):
            return dict(ok=False, error='not written (its tags)')
        return dict(ok=True, markers=[list(marker) for marker in markers])

    def upload(self, relative, stream, length, replace=False):
        """PUT /upload: length bytes of stream written as the file relative names (as told: <library>/... with
        several), its folders made, never over another file; a song added to the library. (status, {ok, path,
        track?}) or (status, {ok: false, error})."""
        from cutemusic.library import read_track
        parts = (relative or '').split('/')
        if not relative or any(not part or part.startswith('.') or '\\' in part or '\0' in part for part in parts) or \
                os.path.splitext(relative)[1].lower() not in UPLOADED:
            return 400, dict(ok=False, error=f'not a path for a song: {relative}')
        places = [(root, rest) for root, rest in self.resolve(relative) if root and rest]
        if not places:
            return 404, dict(ok=False, error='no library for it')
        root, rest = places[0]
        target = os.path.normpath(os.path.join(root, rest))
        if not target.startswith(os.path.normpath(root).rstrip(os.sep) + os.sep):
            return 400, dict(ok=False, error=f'not in the library: {relative}')
        replace = replace and os.path.splitext(target)[1].lower() in ('.lrc', '.txt') and os.path.isfile(target)
        if os.path.lexists(target) and not replace:
            return 409, dict(ok=False, error=f'{relative} is there already')
        folder = os.path.dirname(target)
        try:
            os.makedirs(folder, exist_ok=True)
            if not os.path.realpath(folder).startswith(os.path.realpath(root).rstrip(os.sep) + os.sep) and \
                    os.path.realpath(folder) != os.path.realpath(root):
                return 400, dict(ok=False, error=f'not in the library: {relative}')
            partial = os.path.join(folder, f'.{os.path.basename(target)}.{uuid.uuid4().hex[:8]}.part')
            left = length
            with open(partial, 'wb') as f:
                while left:
                    chunk = stream.read(min(left, 1 << 20))
                    if not chunk:
                        break
                    f.write(chunk)
                    left -= len(chunk)
            if left:
                os.remove(partial)
                return 400, dict(ok=False, error=f'{length - left} of {length} bytes received')
            if replace:                         # the one there: into the Trash (put back by hand), then this one
                from cutemusic.trash import FOLDER
                trashed = os.path.join(root, FOLDER, rest)
                if os.path.lexists(trashed):
                    trashed = f'{os.path.splitext(trashed)[0]}.{time.strftime("%Y%m%d-%H%M%S")}{os.path.splitext(trashed)[1]}'
                os.makedirs(os.path.dirname(trashed), exist_ok=True)
                os.replace(target, trashed)
                log.info(f'[sharing] {rest}: the one before in the Trash ({trashed})')
            try:
                os.link(partial, target)        # (never over another, even one arrived meanwhile)
                os.remove(partial)
            except FileExistsError:
                os.remove(partial)
                return 409, dict(ok=False, error=f'{relative} is there already')
            except OSError:                     # no hard links there
                if os.path.lexists(target):
                    os.remove(partial)
                    return 409, dict(ok=False, error=f'{relative} is there already')
                os.rename(partial, target)
        except OSError as e:
            return 500, dict(ok=False, error=e.strerror or str(e))
        told = None
        if os.path.splitext(target)[1].lower() in AUDIO_EXTENSIONS:
            track = read_track(target, root, durations=False)
            with self._lock:
                for name, (folder_of, tracks) in self.libraries.items():
                    if folder_of == root:
                        tracks.append(track)
                        told = dict(track, path=(f'{name}/' if len(self.libraries) > 1 else '') + rest.replace(os.sep, '/'),
                                    library=name)
                        break
                self._shared, self._by_path, self._by_key = None, None, None
            self._write_status()
        if self.on_changed is not None:
            util.call_in_gui_thread(self.on_changed, [target])
        return 200, dict(ok=True, path=relative, **(dict(track=told) if told else {}))

    def rename_folder(self, path, name):
        """POST /renamefolder: the folder of the song at path renamed (library.rename_folder), its songs read again
        (an album named by its folder). {ok, path: the folder as told, tracks: [{old: path as told, track}]}."""
        from cutemusic.library import read_track, rename_folder
        library, root = self._folder_of(path)
        if not root:
            return dict(ok=False, error='not in a library')
        folder = os.path.dirname(path)
        target, error = rename_folder(folder, name, root)
        if error:
            return dict(ok=False, error=error)
        old_prefix, new_prefix = folder.rstrip(os.sep) + os.sep, target.rstrip(os.sep) + os.sep
        several = len(self.libraries) > 1
        told = lambda absolute: (f'{library}/' if several else '') + os.path.relpath(absolute, root).replace(os.sep, '/')
        changed = []
        with self._lock:
            tracks = self.libraries[library][1]
            for index, known in enumerate(tracks):
                for prefix in {old_prefix, os.path.realpath(folder).rstrip(os.sep) + os.sep}:
                    if known.path.startswith(prefix):
                        new_path = new_prefix + known.path[len(prefix):]
                        track = read_track(new_path, root, durations=False)
                        if not track.get('duration'):
                            track['duration'] = known.get('duration') or 0.0
                        tracks[index] = track
                        changed.append(dict(old=told(known.path) if known.path.startswith(old_prefix) else
                                            told(old_prefix + known.path[len(prefix):]),
                                            track=dict(track, path=told(new_path), library=library)))
                        break
            self._shared, self._by_path, self._by_key = None, None, None
        self._write_status()
        if self.on_changed is not None:
            util.call_in_gui_thread(self.on_changed, [folder, target])
        return dict(ok=True, path=told(target), tracks=changed)

    def trash(self, path):
        """POST /trash: path moved to its music folder's Trash (trash.py), out of the library. {ok}."""
        from cutemusic.trash import move_to_trash
        _, folder = self._folder_of(path)
        if not folder:
            return dict(ok=False, error='not in a library')
        moved, errors = move_to_trash([path], folder)
        if not moved:
            return dict(ok=False, error=errors[0] if errors else 'not moved')
        with self._lock:
            for name, (root, tracks) in self.libraries.items():
                kept = [track for track in tracks if track.path != path and os.path.realpath(track.path) != path]
                if len(kept) != len(tracks):
                    self.libraries[name] = (root, kept)
            self._shared, self._by_path, self._by_key = None, None, None
        self._write_status()
        if self.on_changed is not None:
            util.call_in_gui_thread(self.on_changed, [path])
        return dict(ok=True)

    def shared_tracks(self, chosen=None):
        """The tracks as told (chosen: of these libraries only; None, all)."""
        with self._lock:
            if self._shared is None:
                several = len(self.libraries) > 1
                self._shared = []
                for name, (folder, tracks) in self.libraries.items():
                    prefix = folder.rstrip(os.sep) + os.sep
                    self._shared += [dict(track, path=(f'{name}/' if several else '') + track.path[len(prefix):], library=name)
                                     for track in tracks if track.path.startswith(prefix)]
            shared = self._shared
        return shared if not chosen else [track for track in shared if track.get('library') in chosen]

    def extras(self, path):
        folder, base = os.path.dirname(path), os.path.splitext(path)[0]
        found = [base + extension for extension in SIDECARS if os.path.isfile(base + extension)]
        try:
            found += [os.path.join(folder, name) for name in sorted(os.listdir(folder))
                      if name.lower().endswith(IMAGE_EXTENSIONS) and not name.startswith('.')]
        except OSError:
            pass
        with self._lock:
            several = len(self.libraries) > 1
            name, folder = next(((name, folder) for name, (folder, _) in self.libraries.items()
                                 if path.startswith(folder.rstrip(os.sep) + os.sep)), ('', self.root))
        return [(f'{name}/' if several else '') + os.path.relpath(item, folder) for item in found]

    @property
    def running(self):
        return self._server is not None

    def start(self, port=PORT, listen=''):
        if self._server is not None:
            return True
        for candidate in (port, 0):         # taken: any free one (it is announced)
            try:
                self._server = _Server((listen, candidate), _Handler)
                break
            except OSError as e:
                log.warning(f'[sharing] port {candidate}: {e}')
        if self._server is None:
            return False
        self._server.library = self
        self.port = self._server.server_address[1]
        try:
            from cutemusic import public
            self.public, self.trust_loopback = public.public_urls(), not public.tunnel_on()
        except Exception as e:
            log.warning(f'[sharing] public addresses: {e!r}')
        self._started = time.time()
        threading.Thread(target=self._server.serve_forever, name='sharing', daemon=True).start()
        log.info(f'[sharing] {", ".join(folder for folder, _ in self.libraries.values())} shared as {self.name!r} on '
                 f'{listen or "every address"}, port {self.port}')
        self._write_status()
        self._announce()
        return True

    def _announce(self):
        if zeroconf is None:
            log.info('[sharing] no python3-zeroconf: not announced (others connect by address)')
            return
        self._announcement = Announcement('sharing', 'library', self._service)
        self._announcement.start()

    def _service(self, addresses):
        return zeroconf.ServiceInfo(SERVICE, f'{self.name} ({self.id}).{SERVICE}', port=self.port, addresses=addresses,
                                    server=announced_host(self.id),
                                    properties={'id': self.id, 'name': self.name, 'version': __version__})

    def stop(self):
        if self._announcement is not None:
            self._announcement.stop()
            self._announcement = None
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
            try:
                os.unlink(self._status_path())
            except OSError:
                pass
            log.info('[sharing] stopped')


VIRTUAL = ('lxc', 'lxd', 'docker', 'br-', 'virbr', 'veth', 'vnet', 'vmnet', 'vboxnet', 'tun', 'tap', 'wg', 'zt', 'tailscale',
           'utun', 'awdl', 'llw', 'bridge', 'anpi')     # containers, VMs, VPNs: not where the LAN reaches us


def _primary():
    """The address the default route leaves from (nothing is sent): the LAN's, as a rule."""
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.connect(('10.255.255.255', 1))
        address = probe.getsockname()[0]
        probe.close()
        return address
    except OSError:
        return None


def _addresses():
    """This computer's IPv4 addresses on the LAN: the default route's first (the others find it there), then those of
    the other real interfaces; not loopback, link-local, nor the bridges of containers and VMs (LXC's 10.0.3.1)."""
    primary = _primary()
    found = []
    try:
        import ifaddr
        for adapter in ifaddr.get_adapters():
            name = (adapter.nice_name or adapter.name or '').lower()
            if name.startswith(VIRTUAL):
                continue
            for ip in adapter.ips:
                if isinstance(ip.ip, str) and not ip.ip.startswith(('127.', '169.254.')) and ip.ip not in found:
                    found.append(ip.ip)
    except ImportError:
        pass
    if primary and not primary.startswith('127.'):
        found = [primary] + [address for address in found if address != primary]
    return found


def _one_per_network(addresses, prefixes):
    """addresses without those on the network of one before them; prefixes: {address: its network's length}."""
    kept, networks = [], []
    for address in addresses:
        ip = ipaddress.ip_address(address)
        if any(ip in network for network in networks):
            continue
        kept.append(address)
        networks.append(ipaddress.ip_network(f'{address}/{prefixes.get(address, 32)}', strict=False))
    return kept


def announced_addresses():
    """Those of _addresses to announce: on Ethernet and Wi-Fi of the same LAN, the default route's only. Bonjour's have no
    order: given both, the others took one or the other, and changed from one to the other as the answers came."""
    prefixes = {}
    try:
        import ifaddr
        for adapter in ifaddr.get_adapters():
            for ip in adapter.ips:
                if isinstance(ip.ip, str):
                    prefixes[ip.ip] = ip.network_prefix
    except ImportError:
        pass
    return _one_per_network(_addresses(), prefixes)


def announced_host(identifier):
    """The host name our services are announced at: one of our own. The computer's (ag-xps.local) is Avahi's too, which
    answers with the address of each interface."""
    return f'{socket.gethostname().split(".")[0]}-{identifier}.local.'


class _OnLan(object):
    """Something kept on the LAN by a thread of its own, which looks at this computer's addresses (_look): made again
    when they change, as a Zeroconf listens on the interfaces there were when it was made."""

    INTERVAL = 10       # s between two looks at the addresses
    doing = ''          # (what fails, in the log)

    def __init__(self, tag, what):
        self.tag, self.what = tag, what
        self._wake = threading.Event()
        self._stopped = False
        self._zeroconf = None
        self._addresses = None
        self._thread = threading.Thread(target=self._run, name=f'{tag} {self.doing}', daemon=True)

    def start(self):
        self._thread.start()

    def stop(self):
        self._stopped = True
        self._wake.set()
        if self._thread.is_alive():
            self._thread.join(5)

    def _run(self):
        while not self._stopped:
            try:
                self._look()
            except Exception as e:
                log.warning(f'[{self.tag}] cannot {self.doing} the {self.what}: {e!r}')
                self._withdraw()
            self._wake.wait(self.INTERVAL)
            self._wake.clear()
        self._withdraw()

    def _look(self):
        raise NotImplementedError

    def _withdraw(self):
        zc, self._zeroconf, self._addresses = self._zeroconf, None, None
        if zc is not None:
            try:
                zc.close()
            except Exception:
                pass


class Announcement(_OnLan):
    """A service announced (Bonjour), again when this computer's addresses change (a cable plugged in or out, the network
    there only after we started). service(addresses): its ServiceInfo, as it is now."""

    doing = 'announce'

    def __init__(self, tag, what, service):
        super().__init__(tag, what)
        self.service = service
        self._changed = False
        self._info = None

    def update(self):
        """What it tells changed (its properties): announced again."""
        self._changed = True
        self._wake.set()

    def _look(self):
        addresses = announced_addresses()
        if addresses != self._addresses:
            if not addresses:
                log.info(f'[{self.tag}] no address on the LAN: the {self.what} not announced')
            self._withdraw()
            self._addresses = addresses
            if addresses:
                self._changed = False
                self._info = self.service([socket.inet_aton(address) for address in addresses])
                self._zeroconf = zeroconf.Zeroconf()        # (a new one: it listens on the interfaces there were when made)
                self._zeroconf.register_service(self._info, allow_name_change=True)
                log.info(f'[{self.tag}] {self.what} announced on {", ".join(addresses)}')
        elif self._changed and self._zeroconf is not None:
            self._changed = False
            info = self.service(self._info.addresses)       # (one's properties cannot be changed)
            info.name = self._info.name                     # (as it was taken)
            self._info = info
            self._zeroconf.update_service(info)
            log.info(f'[{self.tag}] {self.what} announced again')

    def _withdraw(self):
        if self._zeroconf is not None:
            try:
                self._zeroconf.unregister_service(self._info)
            except Exception:
                pass
        super()._withdraw()


# Finding

class Search(_OnLan):
    """The services of a kind looked for (Bonjour), again when this computer's addresses change. found(zeroconf, kind,
    name): one there, or changed; lost(name): gone; both from zeroconf's thread. Looked for again, those known stay as
    they are; the ones not seen in a while are then lost too: only(names) is given those that are there."""

    LOOKS = 3           # looks after which those not seen again are lost: 30 s (a phone asleep answers late)
    doing = 'look for'

    def __init__(self, tag, what, kind, found, lost, only):
        super().__init__(tag, what)
        self.kind, self.found, self.lost, self.only = kind, found, lost, only
        self._seen = set()
        self._again = 0             # looked for again: the looks left before only() is told
        self._browser = None

    def _look(self):
        addresses = _addresses()
        if self._addresses is None or set(addresses) != set(self._addresses):
            before = self._addresses
            self._withdraw()
            self._addresses = addresses
            if not addresses:
                log.info(f'[{self.tag}] no address on the LAN: not looking for the {self.what}')
                self._again = self.LOOKS
                return
            if self._again or before is not None:
                self._again = self.LOOKS
            self._seen = set()
            self._zeroconf = zeroconf.Zeroconf()
            self._browser = zeroconf.ServiceBrowser(self._zeroconf, self.kind, self)
            log.info(f'[{self.tag}] looking for the {self.what} on {", ".join(addresses)}')
        elif self._again and self._zeroconf is not None:
            self._again -= 1
            if not self._again:
                self.only(set(self._seen))

    # (zeroconf's listener; one closed may still tell something: left out)
    def add_service(self, zc, kind, name):
        if zc is self._zeroconf:
            self._seen.add(name)
            self.found(zc, kind, name)

    def update_service(self, zc, kind, name):
        self.add_service(zc, kind, name)

    def remove_service(self, zc, kind, name):
        if zc is self._zeroconf:
            self._seen.discard(name)
            self.lost(name)


class Discovery(QObject):
    """The libraries shared on the LAN: changed([{name, id, address}]) as they come and go (not this one's)."""

    changed = pyqtSignal(list)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.libraries = {}         # service name: {name, id, address}
        self._search = None

    @property
    def available(self):
        return zeroconf is not None

    def start(self):
        if zeroconf is None or self._search is not None:
            return
        own = library_id()
        discovery = self

        def found(zc, kind, name):
            info = zc.get_service_info(kind, name, timeout=2000)
            if info is None:
                return
            properties = {key.decode(): (value or b'').decode() for key, value in (info.properties or {}).items()}
            if properties.get('id') == own:
                return
            addresses = info.parsed_addresses()
            if not addresses:
                return
            entry = {'name': properties.get('name') or name.split('.')[0], 'id': properties.get('id', name),
                     'address': f'http://{addresses[0]}:{info.port}'}

            util.call_in_gui_thread(discovery._add, name, entry)

        def lost(name):
            util.call_in_gui_thread(discovery._remove, name)

        def only(names):
            util.call_in_gui_thread(discovery._only, names)
        self._search = Search('sharing', 'libraries', SERVICE, found, lost, only)
        self._search.start()

    def _add(self, name, entry):
        if self.libraries.get(name) != entry:
            self.libraries[name] = entry
            log.info(f'[sharing] found {entry["name"]} at {entry["address"]}')
            self.changed.emit(list(self.libraries.values()))

    def _remove(self, name):
        if self.libraries.pop(name, None) is not None:
            self.changed.emit(list(self.libraries.values()))

    def _only(self, names):
        for name in [name for name in self.libraries if name not in names]:
            log.info(f'[sharing] {self.libraries[name]["name"]} not found again')
            self._remove(name)

    def stop(self):
        if self._search is not None:
            self._search.stop()
            self._search = None


# Using a remote library

def _ssl_context():
    """certifi's certificates when there (python.org's Python, in the standalone Mac app, has none of its own): a
    library's public https address (a tunnel, a reverse proxy) verified."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),      # the LAN directly: no proxy
                                      urllib.request.HTTPSHandler(context=_ssl_context()))


def on_lan(url):
    """Whether url is an address on a LAN: a private, link-local or loopback IP, or a host name (a name is taken as
    local: one reached on the Internet is among the library's public addresses). A public IP is not one: a server
    on the Internet (its 'lan' addresses, as it tells them, are its own interfaces) has no LAN address for us."""
    host = urllib.parse.urlsplit(url or '').hostname
    if not host:
        return False
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return True
    return ip.is_private or ip.is_link_local or ip.is_loopback


about_errors = {}       # address -> why about() got no answer last (the Libraries dialog logs it)


def _get(address, endpoint, _headers=None, _timeout=TIMEOUT, **params):
    url = address.rstrip('/') + endpoint + ('?' + urllib.parse.urlencode(params) if params else '')
    headers = {'User-Agent': f'AGCuteMusic/{__version__}', CLIENT_ID_HEADER: library_id(),
               CLIENT_HEADER: urllib.parse.quote(_whoami()), DEVICE_HEADER: urllib.parse.quote(_device())}
    headers.update(_headers or {})
    try:
        return _opener.open(urllib.request.Request(url, headers=headers), timeout=_timeout)
    except urllib.error.HTTPError as e:
        if e.code == 403:       # refused (access.py): its reason, as the window shows errors
            try:
                message = json.loads(e.read()).get('message')
            except (OSError, ValueError):
                message = None
            if message:
                raise AccessRefused(message) from None
        raise


def post(address, endpoint, body, timeout=TIMEOUT):
    """A POST of body (JSON) to the library at address (/tags, /rename: write rights there): its answer, {ok, ...},
    else {ok: false, error} (read only: its message, as the window shows it)."""
    headers = {'User-Agent': f'AGCuteMusic/{__version__}', CLIENT_ID_HEADER: library_id(),
               CLIENT_HEADER: urllib.parse.quote(_whoami()), DEVICE_HEADER: urllib.parse.quote(_device()),
               'Content-Type': 'application/json'}
    request = urllib.request.Request(address.rstrip('/') + endpoint, data=json.dumps(body).encode('utf-8'),
                                     headers=headers, method='POST')
    asked = ', '.join(f'{key} {str(value)[:120]!r}' for key, value in body.items())
    log.info(f'[sharing] POST {address}{endpoint}: {asked}')
    started = time.monotonic()
    try:
        with _opener.open(request, timeout=timeout) as response:
            answer = json.loads(response.read())
            log.info(f'[sharing] POST {address}{endpoint}: HTTP {response.status} in {time.monotonic() - started:.2f} s, '
                     + ', '.join(f'{key} {str(value)[:120]!r}' for key, value in answer.items()))
            return answer
    except urllib.error.HTTPError as e:
        try:
            answer = json.loads(e.read())
        except (OSError, ValueError):
            answer = {}
        error = answer.get('message') or answer.get('error') or f'HTTP {e.code}'
    except (OSError, ValueError, http.client.HTTPException) as e:
        error = str(getattr(e, 'reason', None) or e)
    log.warning(f'[sharing] POST {address}{endpoint} {body.get("path", "")}: failed in {time.monotonic() - started:.2f} s: {error}')
    return dict(ok=False, error=error)


def upload(address, relative, path, progress=None, timeout=TIMEOUT, replace=False):
    """The file at path sent to the library at address as relative (PUT /upload: write rights there, never over
    another file), progress(bytes sent) as it goes: its answer, {ok, path, track?}, else {ok: false, error}."""
    parsed = urllib.parse.urlsplit(address)
    secure = parsed.scheme == 'https'
    connection = (http.client.HTTPSConnection if secure else http.client.HTTPConnection)(
        parsed.hostname, parsed.port or (443 if secure else 80), timeout=max(timeout, 30),
        **(dict(context=_ssl_context()) if secure else {}))
    size = os.path.getsize(path)
    log.info(f'[sharing] PUT {address}/upload {relative}: {size} bytes from {path}')
    started = time.monotonic()
    headers = {'User-Agent': f'AGCuteMusic/{__version__}', CLIENT_ID_HEADER: library_id(),
               CLIENT_HEADER: urllib.parse.quote(_whoami()), DEVICE_HEADER: urllib.parse.quote(_device()),
               'Content-Length': str(size), 'Content-Type': 'application/octet-stream'}
    try:
        connection.putrequest('PUT', (parsed.path.rstrip('/') + '/upload?' +
                                      urllib.parse.urlencode(dict(path=relative, **(dict(replace='1') if replace else {})))),
                              skip_accept_encoding=True)
        for key, value in headers.items():
            connection.putheader(key, value)
        connection.endheaders()
        sent = 0
        with open(path, 'rb') as f:
            while chunk := f.read(1 << 20):
                connection.send(chunk)
                sent += len(chunk)
                if progress is not None:
                    progress(sent)
        response = connection.getresponse()
        try:
            answer = json.loads(response.read() or b'{}')
        except ValueError:
            answer = {}
        if response.status != 200 or not answer.get('ok'):
            error = answer.get('message') or answer.get('error') or f'HTTP {response.status}'
            log.warning(f'[sharing] PUT {address}/upload {relative}: HTTP {response.status}: {error}')
            return dict(ok=False, status=response.status, error=error)
        log.info(f'[sharing] PUT {address}/upload {relative}: HTTP {response.status}, {size} bytes in '
                 f'{time.monotonic() - started:.1f} s' + (', a song of the library' if answer.get('track') else ''))
        return answer
    except (OSError, http.client.HTTPException) as e:
        log.warning(f'[sharing] PUT {address}/upload {relative}: {e}')
        return dict(ok=False, error=str(getattr(e, 'reason', None) or e))
    finally:
        connection.close()


_endpoints = {}     # address: the endpoints its /info told (an older server: not all of them)


def supports(address, endpoint):
    """Whether the library at address has endpoint (its /info's endpoints; asked once an address); None: no answer."""
    if endpoint not in _endpoints.get(address, ()):      # (not told yet, or told before it was updated)
        log.info(f'[sharing] GET {address}/info: its endpoints (has it /{endpoint}?)')
        try:
            with _get(address, '/info', _timeout=4) as response:
                _endpoints[address] = list(json.loads(response.read()).get('endpoints') or [])
        except (OSError, ValueError) as e:
            log.warning(f'[sharing] {address}/info (its endpoints): {e}')
            return None
    if endpoint not in _endpoints[address]:
        log.info(f'[sharing] {address} has no /{endpoint} (an older version): {", ".join(_endpoints[address])}')
    return endpoint in _endpoints[address]


class AccessRefused(OSError):
    """The library refused this computer (sharing.access): str() is its message (approve it there)."""


def _device():
    import platform
    system = {'Darwin': 'macOS', 'Windows': 'Windows'}.get(platform.system(), platform.system())
    if system == 'macOS':
        system += f' {platform.mac_ver()[0]}'
    return f'AG CuteMusic {__version__}, {system}, {platform.machine()}'


def _whoami():
    """user@computer, as the library shared lists this one (--clients)."""
    try:
        user = getpass.getuser()
    except Exception:
        user = ''
    computer = socket.gethostname().split('.')[0]
    return f'{user}@{computer}' if user else computer


def _urls(value):
    return [url.rstrip('/') for url in value or [] if isinstance(url, str) and url.startswith(('http://', 'https://'))]


def fetch_library(address, parts=None):
    """The library shared at address (http://host:port): {name, id, tracks: [Track], public: its addresses away from
    home (public.py), lan: its addresses on the LAN, parts: [{name, tracks}] its libraries (several: parts chooses
    some of them, by name; None, all)}."""
    endpoint = '/library' + (f'?libraries={",".join(urllib.parse.quote(name) for name in parts)}' if parts else '')
    with _get(address, endpoint) as response:
        data = json.loads(response.read())
    identifier = data.get('id') or address
    cache = cache_root(identifier)
    tracks = []
    for entry in data.get('tracks') or []:
        relative = entry.get('path') or ''
        if not relative or relative.startswith('/') or '..' in relative.split('/'):
            continue
        track = Track(entry)
        track['rel'] = relative
        track['remote'] = address
        track['library'] = identifier       # its library's id: the player sync's refs (sync.py)
        track['path'] = os.path.join(cache, *relative.split('/'))
        tracks.append(track)
    libraries = [dict(name=str(part.get('name')), tracks=int(part.get('tracks') or 0)) for part in data.get('libraries') or []
                 if isinstance(part, dict) and part.get('name')]
    folders = {str(part.get('name')): part['folder'] for part in data.get('libraries') or []
               if isinstance(part, dict) and isinstance(part.get('folder'), str)}
    if folders:     # (write rights there) each song's file there: served_path, as it is told (Edit metadata)
        for track in tracks:
            name, _, rest = track['rel'].partition('/')
            if len(folders) == 1:
                track['served_path'] = next(iter(folders.values())).rstrip('/') + '/' + track['rel']
            elif name in folders and rest:
                track['served_path'] = folders[name].rstrip('/') + '/' + rest
    return dict(name=data.get('name') or address, id=identifier, tracks=tracks, public=_urls(data.get('public')),
                lan=_urls(data.get('lan')), parts=libraries)


def about(address, timeout=4):
    """What a server tells this computer about itself now (/info): {access, libraries: [{name, tracks}], version,
    tracks}; None: no answer (why: about_errors)."""
    try:
        url = address.rstrip('/') + '/info'
        headers = {'User-Agent': f'AGCuteMusic/{__version__}', CLIENT_ID_HEADER: library_id(),
                   CLIENT_HEADER: urllib.parse.quote(_whoami()), DEVICE_HEADER: urllib.parse.quote(_device())}
        with _opener.open(urllib.request.Request(url, headers=headers), timeout=timeout) as response:
            data = json.loads(response.read())
    except (OSError, ValueError) as e:
        about_errors[address] = str(getattr(e, 'reason', None) or e)
        return None
    about_errors.pop(address, None)
    return dict(access=data.get('access'), libraries=[dict(name=str(part.get('name')), tracks=int(part.get('tracks') or 0))
                                                     for part in data.get('libraries') or [] if isinstance(part, dict)],
                version=str(data.get('version') or ''), tracks=int(data.get('tracks') or 0))


def access_of(address):
    """This computer's access to the library at address, as it tells it (/info: answered even when refused): {state:
    approved|allowed|pending|denied|revoked, number, message}; None: no answer, or an older one."""
    try:
        with _get(address, '/info') as response:
            return json.loads(response.read()).get('access')
    except (OSError, ValueError):
        return None


def typed_address(text):
    """An address typed by hand (Connect to a library, Libraries' By address), as the phone's (mobile/src/protocol.ts
    normalizeAddress): https:// when no scheme is given; its port as given, else https's 443, http's PORT."""
    text = text.strip()
    if not text.lower().startswith(('http://', 'https://')):
        text = 'https://' + text
    parts = urllib.parse.urlsplit(text)
    scheme = parts.scheme.lower()
    host = parts.hostname or ''
    if ':' in host:         # IPv6
        host = f'[{host}]'
    try:
        port = parts.port
    except ValueError:
        port = None
    return f'{scheme}://{host}:{port or (443 if scheme == "https" else PORT)}'


def known_libraries():
    """The libraries seen with public addresses: {id: {name, address (on the LAN), public}} (sharing/known)."""
    try:
        known = json.loads(util.settings().value('sharing/known', '{}', type=str))
        return known if isinstance(known, dict) else {}
    except ValueError:
        return {}


def remember_library(identifier, name, address, public):
    """A library read: its public addresses kept, with its LAN address (forgotten when it has none any more)."""
    if not identifier:
        return
    known = known_libraries()
    if public:
        lan = address if address not in public else (known.get(identifier) or {}).get('address', '')
        known[identifier] = dict(name=name, address=lan if on_lan(lan) else '', public=public)
    elif identifier in known and address not in known[identifier].get('public', []):
        del known[identifier]
    else:
        return
    util.settings().setValue('sharing/known', json.dumps(known))


def forget_library(identifier):
    """A library known away from home (or a public server) forgotten: its addresses, roaming and libraries chosen."""
    known = known_libraries()
    if known.pop(identifier, None) is not None:
        util.settings().setValue('sharing/known', json.dumps(known))
    for key in ('roaming', 'parts'):
        kept = _by_id(f'sharing/{key}')
        if kept.pop(identifier, None) is not None:
            util.settings().setValue(f'sharing/{key}', json.dumps(kept))


ROAMING = (('off', 'Off: on the LAN only'), ('auto', 'Auto: on the LAN, else its public address'),
           ('always', 'Always: its public address only (the tunnel tried from home)'))


def _by_id(key):
    try:
        value = json.loads(util.settings().value(key, '{}', type=str))
        return value if isinstance(value, dict) else {}
    except ValueError:
        return {}


def roaming(identifier):
    """How a library is reached (by its id): off, auto (the default), always."""
    mode = _by_id('sharing/roaming').get(identifier) if identifier else None
    return mode if mode in ('off', 'always') else 'auto'


def set_roaming(identifier, mode):
    modes = _by_id('sharing/roaming')
    if mode == 'auto':
        modes.pop(identifier, None)
    else:
        modes[identifier] = mode
    util.settings().setValue('sharing/roaming', json.dumps(modes))


def chosen_parts(identifier):
    """The libraries chosen of a server sharing several (by its id): their names; [] all of them."""
    return list(_by_id('sharing/parts').get(identifier) or []) if identifier else []


def set_parts(identifier, names):
    parts = _by_id('sharing/parts')
    if names:
        parts[identifier] = list(names)
    else:
        parts.pop(identifier, None)
    util.settings().setValue('sharing/parts', json.dumps(parts))


def addresses_to_try(library):
    """The addresses a library is tried at, in turn, as its roaming says: off, its LAN address only; auto, it, then
    its public ones; always, its public ones only. Its public ones: the library's (as read last), else as kept."""
    known = known_libraries().get(library.get('id')) or {}
    public = [url for url in (library.get('public') or known.get('public') or []) if url]
    lan = library.get('lan') or library['address']
    if lan in public or not on_lan(lan):
        lan = known.get('address') or ''
    if not on_lan(lan):
        lan = ''
    if not lan:         # a public server (no LAN address): its public ones, whatever the roaming
        return public
    mode = roaming(library.get('id'))
    if mode == 'always':
        return public
    if mode == 'off':
        return [lan] if lan else []
    return ([lan] if lan else []) + [url for url in public if url != lan]


RESUMES = 8             # a download stalled or cut: taken up again where it stopped (Range), this many times
PUBLIC_TIMEOUT = 60     # s without a byte before a read gives up, on the Internet (a slow, uneven path)


def download(address, relative, destination):
    """The file relative of the library at address into destination (through a .part file): True when done. A read
    timing out or the connection cut: resumed from what arrived (Range), RESUMES times at most."""
    os.makedirs(os.path.dirname(destination), exist_ok=True)
    partial = destination + '.part'
    url = address.rstrip('/') + '/file?' + urllib.parse.urlencode(dict(path=relative))
    timeout = TIMEOUT if on_lan(address) and not address.startswith('https:') else PUBLIC_TIMEOUT
    log.info(f'[sharing] fetching {url}')
    started = time.monotonic()
    size = os.path.getsize(partial) if os.path.exists(partial) else 0     # left by an earlier try: taken up
    total = None
    attempt = 0
    while True:
        headers = {'Range': f'bytes={size}-'} if size else {}
        try:
            with _get(address, '/file', _headers=headers, _timeout=timeout, path=relative) as response:
                if size and response.status != 206:     # the range not honoured: from the start
                    size = 0
                length = response.headers.get('Content-Length')
                total = size + int(length) if length and length.isdigit() else total
                with open(partial, 'ab' if size else 'wb') as f:
                    while True:
                        data = response.read(CHUNK)
                        if not data:
                            break
                        f.write(data)
                        size += len(data)
            if total is not None and size < total:
                raise ConnectionError(f'cut at {size:,} of {total:,} bytes')
            break
        except AccessRefused:
            raise
        except urllib.error.HTTPError as e:
            if e.code == 416 and size:      # the .part already whole (or stale): from the start
                size = 0
                continue
            log.warning(f'[sharing] fetching {url}: {e}')
            raise
        except (OSError, ValueError, http.client.HTTPException) as e:      # (IncompleteRead: cut)
            attempt += 1
            elapsed = time.monotonic() - started
            if attempt > RESUMES:
                log.warning(f'[sharing] fetching {url}: {e} (after {size:,} bytes, {elapsed:.1f} s, {RESUMES} resumes)')
                raise
            log.info(f'[sharing] fetching {url}: {e} at {size:,} bytes after {elapsed:.1f} s; resuming ({attempt}/{RESUMES})')
            time.sleep(min(2 * attempt, 10))
    os.replace(partial, destination)
    seconds = time.monotonic() - started
    log.info(f'[sharing] fetched {url}: {size:,} bytes in {seconds:.1f} s ({size / max(seconds, 0.001) / 1e6:.2f} MB/s)'
             + (f', {attempt} resumes' if attempt else ''))
    return True


def extras(address, relative):
    with _get(address, '/extras', path=relative) as response:
        return json.loads(response.read())


class Downloader(QObject):
    """Files fetched one after the other in a thread: fetch(track, destination, tag), with the track's .lrc/.txt and
    its folder's images next to it (when not there yet). done(tag, track, ok) after each song (before its extras: played
    at once); idle() when none is left."""

    done = pyqtSignal(object, object, bool)
    idle = pyqtSignal()

    def __init__(self, parent=None):
        super().__init__(parent)
        self._jobs = queue.Queue()
        self._thread = None
        self.pending = 0

    def fetch(self, track, destination, tag=None):
        self.pending += 1
        self._jobs.put((track, destination, tag))
        if self._thread is None:
            self._thread = threading.Thread(target=self._run, name='downloads', daemon=True)
            self._thread.start()

    def _run(self):
        while True:
            track, destination, tag = self._jobs.get()
            try:
                if not os.path.exists(destination):
                    download(track['remote'], track['rel'], destination)
            except Exception as e:
                log.warning(f'[sharing] {track.get("rel")}: {e}')
                util.call_in_gui_thread(self._finished, tag, track, False)
                continue
            # the song there: played now (done), its lyrics and its folder's images fetched after it
            util.call_in_gui_thread(self._finished, tag, track, True)
            try:
                folder = os.path.dirname(destination)
                remote_folder = os.path.dirname(track['rel'])
                for relative in extras(track['remote'], track['rel']):
                    if os.path.dirname(relative) != remote_folder:
                        continue
                    name = os.path.basename(relative)
                    if os.path.splitext(name)[1] in SIDECARS:       # its lyrics: named after where it went
                        name = os.path.splitext(os.path.basename(destination))[0] + os.path.splitext(name)[1]
                    if not os.path.exists(os.path.join(folder, name)):
                        download(track['remote'], relative, os.path.join(folder, name))
            except Exception as e:          # whatever it is, the thread goes on with the next one
                log.warning(f'[sharing] {track.get("rel")} extras: {e}')

    def _finished(self, tag, track, ok):
        self.pending -= 1
        self.done.emit(tag, track, ok)
        if self.pending == 0:
            self.idle.emit()
