"""A file on the Internet played while it is fetched (a podcast's episode): playbin is given appsrc://, and Stream
feeds it the file's bytes read over HTTP(S) by Python. Not GStreamer's own HTTP source (souphttpsrc): the standalone
Mac app has neither it nor the TLS module it needs (macos/prune_app.py), appsrc it has.

Seeking asks the server for the rest of the file from there (Range). A connection lost (a long pause, the network
changing) is made again from the same byte, a few times before the player is told it failed. The address the first
answer came from, after its redirects, is the one asked again: a podcast's host may stitch other advertisements into
the file at the next one, with other lengths.
"""

import http.client
import os
import threading
import time
import urllib.error
import urllib.request

from cutemusic import __version__
from cutemusic.util import log


__all__ = ['Stream', 'fetch', 'open_url']


USER_AGENT = f'AGCuteMusic/{__version__}'
TIMEOUT = 15            # s, for a connection and for each read
CHUNK = 64 * 1024
AHEAD = 4 * 1024 * 1024         # bytes fetched ahead of what plays (about 4 minutes at 128 kbit/s)
RETRIES = 6             # connections in a row that gave nothing, before giving up (1, 2, 4, 8, 8... s apart)

_opener = None


def open_url(url, headers=None, timeout=TIMEOUT):
    """A GET of an http(s) URL (nothing else: an address comes from a feed), certificates verified as sharing.py does."""
    global _opener
    if not url.lower().startswith(('http://', 'https://')):
        raise ValueError(f'not a web address: {url[:80]}')
    if _opener is None:
        from cutemusic.sharing import _ssl_context
        _opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=_ssl_context()))
    return _opener.open(urllib.request.Request(url, headers=dict({'User-Agent': USER_AGENT}, **(headers or {}))), timeout=timeout)


def fetch(url, destination, said=None, stopped=None):
    """The file at url whole into destination (through a .part file). None when done, else why not ('stopped' when
    stopped() says so). said(text): how far. A connection lost: gone on from there at the address it came from."""
    partial, at, total, resolved, failures = destination + '.part', 0, None, None, 0
    log.info(f'[stream] fetching {url} into {destination}')
    while True:
        try:
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            headers = {'Accept-Encoding': 'identity'}
            if at:
                headers['Range'] = f'bytes={at}-'
            with open_url(resolved or url, headers) as response:
                length = response.headers.get('Content-Length')
                whole = int(length) + (at if response.status == 206 else 0) if length and length.isdigit() else None
                if response.status != 206 or whole != total:    # (not the file begun: another one from its start)
                    if at and response.status == 206:
                        at, resolved = 0, None
                        continue
                    at = 0
                total, resolved = whole, response.geturl()
                with open(partial, 'ab' if at else 'wb') as f:
                    while True:
                        if stopped is not None and stopped():
                            return 'stopped'
                        data = response.read1(CHUNK)
                        if not data:
                            break
                        f.write(data)
                        at += len(data)
                        failures = 0
                        if said is not None:
                            said(f'fetching the episode, {at / 1e6:.0f}' + (f' of {total / 1e6:.0f}' if total else '') + ' MB')
            if total is not None and at < total:
                raise OSError('the connection ended before the file did')
            os.replace(partial, destination)
            log.info(f'[stream] fetched {url}: {at:,} bytes')
            return None
        except (OSError, ValueError, http.client.HTTPException) as e:
            code = getattr(e, 'code', None)
            failures += 1
            if failures > RETRIES or isinstance(e, ValueError) or (code is not None and 400 <= code < 500 and
                                                                   code not in (408, 429) and resolved is None):
                log.warning(f'[stream] fetching {url}: {e}, given up')
                return str(getattr(e, 'reason', None) or e)
            if code is not None:        # (an address signed for a while: asked again at its url, from the start)
                at, resolved = 0, None
            log.info(f'[stream] fetching {url}: {e} at {at:,}, tried again ({failures})')
            time.sleep(min(8, 2 ** (failures - 1)))


class Stream(object):
    """Feeds source (an appsrc, as playbin made it: its source-setup signal) with the file at url, in a thread of its
    own: a read that waits for the network never holds the pipeline, nor the window stopping it."""

    def __init__(self, source, url):
        self.source = source
        self.url = url
        self.resolved = None            # where url led to (its redirects followed)
        self.size = None
        self._position = 0              # the next byte to give
        self._generation = 0            # one more at each seek: what was being read for before it is dropped
        self._lock = threading.Lock()
        self._wanted = threading.Event()
        self._closed = False
        self._response = None
        self._at = 0                    # the byte _response is at
        source.set_property('stream-type', 1)           # GST_APP_STREAM_TYPE_SEEKABLE
        source.set_property('format', 2)                # GST_FORMAT_BYTES
        source.set_property('max-bytes', AHEAD)
        source.set_property('min-percent', 50)          # asked for more before it runs out
        source.set_property('block', False)
        source.connect('need-data', self._need_data)
        source.connect('enough-data', self._enough_data)
        source.connect('seek-data', self._seek_data)
        self._thread = threading.Thread(target=self._run, name='stream', daemon=True)
        self._thread.start()

    def close(self):
        """No more: the thread ends by itself (a read it waits in: at its end or its timeout)."""
        self._closed = True
        self._wanted.set()

    # appsrc's signals, on its threads: nothing here may wait

    def _need_data(self, source, length):
        self._wanted.set()

    def _enough_data(self, source):
        if not self._closed:
            self._wanted.clear()

    def _seek_data(self, source, offset):
        # appsrc drops what it holds only after this returns: nothing is given until it asks again (need-data)
        with self._lock:
            self._generation += 1
            self._position = offset
            if not self._closed:
                self._wanted.clear()
        return True

    # the thread

    def _run(self):
        try:
            self._feed()
        except Exception as e:
            log.exception(f'[stream] {self.url}')
            self._fail(str(e))
        finally:
            self._drop()

    def _feed(self):
        from cutemusic.player import Gst
        failures = 0
        while True:
            self._wanted.wait()
            if self._closed:
                return
            with self._lock:
                generation, position = self._generation, self._position
            data = b''
            if self.size is None or position < self.size:
                try:
                    data = self._read(position)
                    if not data and self.size is not None and position < self.size:
                        raise OSError('the connection ended before the file did')
                except (OSError, http.client.HTTPException) as e:         # (URLError, HTTPError, timeouts: OSErrors)
                    self._drop()
                    if self._closed:
                        return
                    code = getattr(e, 'code', None)
                    moved = self.resolved is not None       # (an address signed for a while: asked again at its url)
                    self.resolved = None
                    failures += 1
                    if failures > RETRIES or (code is not None and 400 <= code < 500 and code not in (408, 429) and not moved):
                        log.warning(f'[stream] {self.url} at {position}: {e}, given up')
                        self._fail(str(getattr(e, 'reason', None) or e))
                        return
                    log.info(f'[stream] {self.url} at {position}: {e}, tried again ({failures})')
                    self._rest(min(8, 2 ** (failures - 1)) if not (code and moved) else 0)
                    continue
                failures = 0
            with self._lock:
                if self._closed:
                    return
                if generation != self._generation:
                    continue
                if data:
                    self._position = position + len(data)
                    buffer = Gst.Buffer.new_wrapped(data)
                    buffer.offset, buffer.offset_end = position, self._position
                    self.source.emit('push-buffer', buffer)
                else:
                    self._wanted.clear()        # the end: until a seek back
                    self.source.emit('end-of-stream')

    def _rest(self, seconds):
        until = time.monotonic() + seconds
        while not self._closed and time.monotonic() < until:
            time.sleep(0.1)

    def _read(self, position):
        if self._response is None or self._at != position:
            self._open(position)
        data = self._response.read1(CHUNK)
        self._at += len(data)
        return data

    def _open(self, position):
        self._drop()
        headers = {'Accept-Encoding': 'identity'}
        if position:
            headers['Range'] = f'bytes={position}-'
        response = open_url(self.resolved or self.url, headers)
        self._response, self._at = response, 0
        length = response.headers.get('Content-Length')
        size = int(length) if length and length.isdigit() else None
        if response.status == 206:
            self._at = position
            total = (response.headers.get('Content-Range') or '').rpartition('/')[2]
            size = int(total) if total.isdigit() else size + position if size is not None else None
        if self.resolved is None:
            self.resolved = response.geturl()
            log.info(f'[stream] {self.url} from byte {position} of {size or "?"}'
                     + (f', at {self.resolved}' if self.resolved != self.url else ''))
        if size is not None and size != self.size:
            self.size = size
            self.source.set_property('size', size)
        while self._at < position and not self._closed:         # no Range there: read up to it
            skipped = len(response.read1(min(CHUNK, position - self._at)))
            if not skipped:
                raise OSError('the file is shorter now')
            self._at += skipped

    def _drop(self):
        response, self._response = self._response, None
        if response is not None:
            try:
                response.close()
            except OSError:
                pass

    def _fail(self, why):
        """Said on the pipeline's bus, as GStreamer's own sources do: the player handles it there."""
        if self._closed:
            return
        from gi.repository import GLib
        from cutemusic.player import Gst
        error = GLib.Error.new_literal(Gst.ResourceError.quark(), why, int(Gst.ResourceError.READ))
        self.source.post_message(Gst.Message.new_error(self.source, error, self.url))
