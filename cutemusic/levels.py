"""A song's levels worked out ahead, for the mobile app's VU meter (its player gives no levels): the file decoded
by GStreamer as fast as it goes, its samples worked out with numpy (_analyze_numpy: as GStreamer's level and
spectrum would post them; without numpy, through those elements and their messages, many times slower), the result kept in
~/.ag-cute-music/levels/ by the file's path, size and time. Served by the library on the LAN (sharing.py,
GET /levels?path=, gzipped); the headless service works out those of all its songs ahead, after each scan
(headless.py), so a song's first play has them at once.

The JSON: {interval: ms a frame, frames, rms, peak: base64 of a byte a channel a frame (L R, -dB x 2: 0 is
0 dBFS, 120 is -60 and less), bands, low, high (Hz), spectrum: base64 of a byte a band a frame (the strongest
magnitude in each of the bands, equal on a log scale from low to high, -dB x 2: 0 is 0 dB, 180 is -90)}.
"""

import base64
import hashlib
import json
import math
import os
import queue
import subprocess
import sys
import threading

from cutemusic import util
from cutemusic.util import log

try:
    import gi
    gi.require_version('Gst', '1.0')
    from gi.repository import Gst
    Gst.init([])
except (ImportError, ValueError):
    Gst = None


__all__ = ['levels', 'find', 'available', 'ready', 'work_out']


INTERVAL = 50           # ms a frame: 20 a second (the app's meters ease between them)
FFT_BANDS = 512
BANDS = 32
LOW, HIGH = 30.0, 16000.0
FLOOR, SPECTRUM_FLOOR = -60.0, -90.0
try:
    import numpy
except ImportError:
    numpy = None

# 2: worked out with numpy from the decoded samples (_analyze_numpy); 1: from GStreamer's level and spectrum messages
VERSION = 2 if numpy is not None else 1
RATE = 44100            # the samples analysed (numpy): resampled to it, the bands then the same for every file
FFT = 2 * FFT_BANDS - 2         # as GStreamer's spectrum: 1022 samples an FFT, FFT_BANDS magnitudes out

_lock = threading.Lock()        # one song at a time (a NAS: not every core for the phones)


def available():
    return Gst is not None and Gst.ElementFactory.find('level') is not None


def _numpy_ready():
    return numpy is not None and Gst is not None and Gst.ElementFactory.find('appsink') is not None


def _cache_path(path):
    info = os.stat(path)
    key = hashlib.sha1(f'{VERSION}\0{path}\0{info.st_size}\0{info.st_mtime_ns}'.encode()).hexdigest()
    return os.path.join(util.CONFIG_DIR, 'levels', key[:2], key + '.json')


def ready(path):
    """Whether path's levels are worked out already (in the cache)."""
    try:
        return os.path.exists(_cache_path(path))
    except OSError:
        return False


def _make(path):
    """path's levels worked out into the cache, as JSON bytes (from the cache when there); None when it cannot be done.
    Written through a .part of this process's own: the service's workers and a request on demand never clash."""
    cache = _cache_path(path)
    try:
        with open(cache, 'rb') as f:
            return f.read()
    except OSError:
        pass
    data = _worked_out(path)
    if data is not None:
        _save(cache, data)
    return data


def _worked_out(path):
    try:
        return json.dumps((_analyze_numpy if _numpy_ready() else _analyze)(path), separators=(',', ':')).encode()
    except Exception as e:
        log.warning(f'[levels] {path}: {e}')
        return None


def _save(cache, data):
    os.makedirs(os.path.dirname(cache), exist_ok=True)
    partial = f'{cache}.{os.getpid()}.{threading.get_ident()}.part'
    with open(partial, 'wb') as f:
        f.write(data)
    os.replace(partial, cache)


def levels(path):
    """The levels of path as JSON bytes (worked out once, then from the cache); None when it cannot be done. Asked by
    a client: one at a time in this process (the service's own pass runs in processes of its own: work_out)."""
    if not available():
        return None
    cache = _cache_path(path)
    try:
        with open(cache, 'rb') as f:
            return f.read()
    except OSError:
        pass
    with _lock:
        return _make(path)


def worker(nice=10):
    """A worker of work_out(), a process of its own (nice: 10 by default, serving and playing first): paths on stdin, a
    line each; each one's levels worked out into the cache, then 'ok' or 'no', a tab and the path, on stdout."""
    try:
        if nice:
            os.nice(nice)
    except OSError:
        pass
    for line in sys.stdin:
        path = line.rstrip('\n')
        if not path:
            continue
        done = available() and _make(path) is not None
        sys.stdout.write(('ok' if done else 'no') + '\t' + path + '\n')
        sys.stdout.flush()


def work_out(paths, workers=None, progress=None, nice=10):
    """The levels of paths worked out ahead: one at a time in this process (workers 1: the default, server.ini
    levels_workers), or in as many worker processes (workers; 0/None: one a core), each fed a path at a time.
    progress(done, total, path) after each (from a thread). A frozen build: one at a time here. -> how many were made.
    Several at once help only when the files are on fast storage: on one disk they read slower together."""
    paths = list(paths)
    if not paths or not available():
        return 0
    made = [0]
    count = threading.Lock()

    def one_done(ok, path):
        with count:
            made[0] += 1 if ok else 0
            done = progress_done[0] = progress_done[0] + 1
        if progress is not None:
            progress(done, len(paths), path)
    progress_done = [0]
    if workers == 1 or util.self_executable() is not None:
        # one at a time, here (as on demand: levels(), its lock): one worker, or a frozen build (no Python to run them)
        for path in paths:
            one_done(levels(path) is not None, path)
        return made[0]
    root = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
    workers = max(1, min(workers or os.cpu_count() or 1, len(paths)))
    todo = queue.Queue()
    for path in paths:
        todo.put(path)
    log.info(f'[levels] {len(paths)} songs, {workers} workers at nice {nice}')

    def feed():
        process = subprocess.Popen([sys.executable, '-c', f'import sys; sys.path.insert(0, {root!r}); '
                                    f'from cutemusic.levels import worker; worker({int(nice)})'],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
        try:
            while True:
                try:
                    path = todo.get_nowait()
                except queue.Empty:
                    break
                process.stdin.write(path + '\n')
                process.stdin.flush()
                answer = process.stdout.readline()
                if not answer:          # the worker died: its song and the rest left to the others
                    log.warning(f'[levels] a worker stopped, at {path}')
                    one_done(False, path)
                    break
                one_done(answer.startswith('ok\t'), path)
        finally:
            try:
                process.stdin.close()
                process.wait(10)
            except (OSError, subprocess.TimeoutExpired):
                process.kill()
    threads = [threading.Thread(target=feed, name=f'levels {number}', daemon=True) for number in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    return made[0]


def _bytes(db, floor):
    """_byte() for an array of dB (numpy): -dB x 2, between 0 and -floor x 2."""
    db = numpy.nan_to_num(numpy.asarray(db, dtype=numpy.float64), nan=floor, neginf=floor, posinf=0.0)
    return numpy.rint(numpy.clip(db, floor, 0.0) * -2).astype(numpy.uint8).tobytes()


class _Frames(object):
    """The levels of stereo float samples (RATE), INTERVAL ms a frame, worked out a block of frames at a time
    (numpy): what GStreamer's level (rms, peak a channel) and spectrum (mono, a Hamming window, FFT of FFT samples,
    those of a frame averaged, power / FFT^2 in dB, its floor SPECTRUM_FLOOR) would post, grouped into BANDS as
    _analyze does."""

    def __init__(self, rate=RATE):
        self.size = int(rate * INTERVAL / 1000)         # samples a frame (2205)
        self.ffts = max(1, self.size // FFT)            # FFTs a frame (2)
        self.window = numpy.hamming(FFT).astype(numpy.float32)
        self.pending = numpy.zeros((0, 2), dtype=numpy.float32)
        self.rms, self.peak, self.spectrum = bytearray(), bytearray(), bytearray()
        width = rate / 2 / FFT_BANDS        # Hz a magnitude
        low, high = math.log2(LOW), math.log2(HIGH)
        edges = [2 ** (low + (high - low) * index / BANDS) for index in range(BANDS + 1)]
        self.plan = []          # each band: ('lerp', below, fraction) or ('max', start, end), as _analyze
        for index in range(BANDS):
            i0, i1 = edges[index] / width, edges[index + 1] / width
            if i1 - i0 < 1:
                centre = min(FFT_BANDS - 1.001, max(0.0, (i0 + i1) / 2 - 0.5))
                self.plan.append(('lerp', int(centre), centre - int(centre)))
            else:
                self.plan.append(('max', int(i0), min(FFT_BANDS, int(math.ceil(i1)))))

    def add(self, samples):
        """samples: float32, interleaved stereo (n, 2)."""
        self.pending = numpy.concatenate((self.pending, samples)) if len(self.pending) else samples
        count = len(self.pending) // self.size
        if count:
            self._frames(self.pending[:count * self.size].reshape(count, self.size, 2))
            self.pending = self.pending[count * self.size:]

    def _frames(self, frames):
        floor = 10 ** (FLOOR / 20)
        squares = numpy.mean(frames.astype(numpy.float64) ** 2, axis=1)            # (frames, 2)
        rms = 10 * numpy.log10(numpy.maximum(squares, floor ** 2))
        peak = 20 * numpy.log10(numpy.maximum(numpy.max(numpy.abs(frames), axis=1), floor))
        self.rms += _bytes(rms, FLOOR)          # L R a frame
        self.peak += _bytes(peak, FLOOR)
        mono = frames.mean(axis=2)          # (frames, size)
        windows = mono[:, :self.ffts * FFT].reshape(len(frames), self.ffts, FFT) * self.window
        power = numpy.abs(numpy.fft.rfft(windows, axis=2)) ** 2 / (FFT * FFT)         # (frames, ffts, FFT_BANDS)
        power = power.mean(axis=1)
        magnitudes = numpy.maximum(10 * numpy.log10(numpy.maximum(power, 1e-30)), SPECTRUM_FLOOR)
        bands = numpy.empty((len(frames), BANDS))
        for index, (kind, a, b) in enumerate(self.plan):
            if kind == 'lerp':
                bands[:, index] = magnitudes[:, a] + (magnitudes[:, a + 1] - magnitudes[:, a]) * b
            else:
                bands[:, index] = magnitudes[:, a:b].max(axis=1)
        self.spectrum += _bytes(bands, SPECTRUM_FLOOR)      # BANDS a frame

    def result(self):
        frames = len(self.rms) // 2
        return {'version': VERSION, 'interval': INTERVAL, 'frames': frames,
                'rms': base64.b64encode(bytes(self.rms)).decode(), 'peak': base64.b64encode(bytes(self.peak)).decode(),
                'bands': BANDS, 'low': LOW, 'high': HIGH, 'spectrum': base64.b64encode(bytes(self.spectrum)).decode()}


# The levels of a song whose file may not be here (a Sonos room fetches it itself: the player hears nothing of it)

SOURCE_TIMEOUT = 30     # s: where the song comes from (it may have to work them out first)
NEAR_TIMEOUT = 5        # s: a library, when the player followed can be asked too
OTHERS_TIMEOUT = 15     # s: each of the others asked

_origins = {}           # path: where its levels were found last, as logged (the Info panel: playinginfo.py)
_finding = {}           # path: [its lock, how many use it] (the song before it getting them ahead, and the song itself)
_finding_lock = threading.Lock()


def origin(path):
    """Where the levels of the song at path were found, for the Info panel."""
    where = _origins.get(path)
    return where[0].upper() + where[1:] if where else 'Worked out from the song'


def _received_path(entry):
    """Where the levels received for a song not here are kept: by its path in this computer's cache of its library."""
    key = hashlib.sha1(f'received\0{entry["path"]}\0{round(float(entry.get("duration") or 0))}'.encode()).hexdigest()
    return os.path.join(util.CONFIG_DIR, 'levels', key[:2], key + '.json')


def _ask(url, timeout):
    """The levels (JSON bytes) at url; raises OSError or ValueError with the reason."""
    import gzip
    import http.client
    import urllib.request
    from cutemusic.sharing import _opener
    try:
        with _opener.open(urllib.request.Request(url, headers={'Accept-Encoding': 'gzip'}), timeout=timeout) as response:
            data = response.read()
            if response.headers.get('Content-Encoding') == 'gzip':
                data = gzip.decompress(data)
    except (http.client.HTTPException, EOFError) as e:
        raise OSError(repr(e))
    answer = json.loads(data)
    if not isinstance(answer, dict) or not answer.get('frames'):
        raise ValueError('no levels in its answer')
    return data


def _fetch_and_work_out(url):
    """The song's file fetched from url into a temporary one, only to work out its levels (the room goes on fetching
    it from there too: nothing is kept in the library's cache)."""
    import http.client
    import shutil
    import tempfile
    import urllib.request
    from cutemusic.sharing import _opener
    if not available():
        raise OSError('no GStreamer to work them out')
    handle, temporary = tempfile.mkstemp(prefix='cute-levels-')
    try:
        with os.fdopen(handle, 'wb') as f:
            try:
                with _opener.open(urllib.request.Request(url), timeout=SOURCE_TIMEOUT) as response:
                    shutil.copyfileobj(response, f)
            except http.client.HTTPException as e:
                raise OSError(repr(e))
        with _lock:
            data = _worked_out(temporary)
    finally:
        os.unlink(temporary)
    if data is None:
        raise OSError('not decoded')
    return data


def _stream_levels(url, partly, wanted):
    """The levels of an episode streamed elsewhere (a Sonos room plays it itself), its sound fetched into a temporary file.
    Its host may put other advertisements in it for this one than for the room: the meters then a little off from there."""
    import glob
    import tempfile
    import time
    from cutemusic.streaming import fetch
    if not available():
        raise OSError('no GStreamer to work them out')
    for left in glob.glob(os.path.join(tempfile.gettempdir(), 'cute-levels-*')):       # (the app quit in the middle of one)
        try:
            if time.time() - os.path.getmtime(left) > 86400:
                os.unlink(left)
        except OSError:
            pass
    handle, temporary = tempfile.mkstemp(prefix='cute-levels-')
    os.close(handle)
    try:
        why = fetch(url, temporary, stopped=lambda: not wanted())
        if why is not None:
            raise OSError(why)

        def so_far(frames):
            if not wanted():
                raise OSError('no longer wanted')
            if partly is not None:
                partly(dict(interval=INTERVAL / 1000.0, frames=len(frames.rms) // 2, rms=bytes(frames.rms), peak=bytes(frames.peak)))
        # (without numpy: all at once, at the end)
        return json.dumps(_analyze_numpy(temporary, so_far) if _numpy_ready() else _analyze(temporary), separators=(',', ':')).encode()
    finally:
        for left in (temporary, temporary + '.part'):
            if os.path.exists(left):
                os.unlink(left)


def find(entry, ahead=False, near=False, partly=None, wanted=None):
    """The levels of a song as JSON bytes, wherever they are (None: nowhere), in a thread of the caller's. entry: path
    (its file, if here), duration, and from the window (levels_entry) copy: the same song in this computer's library;
    levels: where the library or the player it comes from gives them; others: [(name, url)] the same song in the
    other libraries read; libraries: [(name, address)] those on the LAN, asked by ref; players: [(name, address)] asked by ref; url: its file, fetched as the last resort (on the
    LAN only). Always one line in the log: where they are from, else what was tried. ahead: for the next song.
    stream: an episode's address: fetched whole, only to work them out (not ahead), partly(levels so far: {interval (s), frames,
    rms, peak}) told as they come, as long as wanted() says so.
    near: only where it is quick (here, its library, the other libraries), nothing logged when not found."""
    path = entry.get('path') or ''
    with _finding_lock:
        mine = _finding.setdefault(path, [threading.Lock(), 0])
        mine[1] += 1
    try:
        with mine[0]:
            return _find(entry, path, ahead, near, partly, wanted)
    finally:
        with _finding_lock:
            mine[1] -= 1
            if not mine[1]:
                _finding.pop(path, None)


def _find(entry, path, ahead, near, partly=None, wanted=None):
    import time
    import urllib.parse
    from cutemusic.sharing import on_lan
    started, tried = time.monotonic(), []
    name = os.path.basename(path) + (' (next)' if ahead else '')

    def found(where):
        _origins.pop(path, None)
        _origins[path] = where
        while len(_origins) > 100:
            _origins.pop(next(iter(_origins)), None)
        log.info(f'[levels] {name}: {where}, {time.monotonic() - started:.1f} s')

    # here: the song's file, else the same song in the library
    for what, candidate in (('its file', path), ('the copy here', entry.get('copy'))):
        if candidate and os.path.isfile(candidate):
            try:
                saved = ready(candidate)
                data = levels(candidate)
            except OSError as e:
                tried.append(f'{what}: {e}')
                continue
            if data is not None:
                found(('saved' if saved else 'worked out here') + ('' if candidate == path else f', from {candidate}'))
                return data
            tried.append(f'{what}: cannot be worked out')
    if not tried:
        tried.append('no copy here')
    received = _received_path(entry)
    try:
        with open(received, 'rb') as f:
            data = f.read()
        found('saved, received before')
        return data
    except OSError:
        pass

    def keep(data):
        try:
            _save(received, data)
        except OSError as e:
            log.warning(f'[levels] {name}: not saved: {e}')
        return data

    # around: where it comes from, the other libraries (always on, levels worked out ahead), the other players
    asked = [(urllib.parse.urlsplit(entry['levels']).netloc, entry['levels'], SOURCE_TIMEOUT)] if entry.get('levels') else []
    asked += [(who, url, OTHERS_TIMEOUT) for who, url in entry.get('others') or []]
    ref = entry.get('ref') or {}
    ref = {key: ref.get(key) for key in ('library_id', 'rel', 'fp')}
    if ref['fp'] or ref['rel']:         # the libraries on the LAN, by its tags (an older one: 404 at once)
        from cutemusic.sharing import library_id
        question = urllib.parse.urlencode(dict(ref=json.dumps(ref), client=library_id()))
        asked += [(who, f'{address.rstrip("/")}/levels?{question}', OTHERS_TIMEOUT) for who, address in entry.get('libraries') or []]
    if near:
        asked = [(who, url, NEAR_TIMEOUT) for who, url, _ in asked]
    elif entry.get('ref'):
        question = urllib.parse.urlencode(dict(ref=json.dumps(entry['ref'])))
        asked += [(who, f'{address.rstrip("/")}/player/levels?{question}', OTHERS_TIMEOUT)
                  for who, address in entry.get('players') or []]
    for who, url, timeout in asked:
        try:
            data = _ask(url, timeout)
        except (OSError, ValueError) as e:
            tried.append(f'{who}: {e}')
            continue
        found(f'from {who}')
        return keep(data)
    if near:
        return None
    # nobody has them: worked out here from its file
    url = entry.get('url')
    if url and on_lan(url):
        who = urllib.parse.urlsplit(url).netloc
        try:
            data = _fetch_and_work_out(url)
        except OSError as e:
            tried.append(f'its file from {who}: {e}')
        else:
            found(f'worked out here, its file fetched from {who}')
            return keep(data)
    if entry.get('stream') and not ahead:
        log.info(f'[levels] {name}: worked out from its stream, read here for them: {entry["stream"]}')
        try:
            data = _stream_levels(entry['stream'], partly, wanted or (lambda: True))
        except Exception as e:          # (the network, a decoder)
            tried.append(f'its stream: {e}')
        else:
            found('worked out here from its stream')
            return keep(data)
    (log.info if ahead else log.warning)(f'[levels] {name}: {"none yet" if ahead else "NONE, meters dead"} ({"; ".join(tried)}), {time.monotonic() - started:.1f} s')
    return None


def _analyze_numpy(path, so_far=None):
    """path decoded by GStreamer to RATE stereo floats, pulled from an appsink and worked out with numpy (_Frames):
    the same JSON as _analyze, from the samples rather than thousands of messages parsed as text."""
    pipeline = Gst.parse_launch(
        f'filesrc name=src ! decodebin ! audioconvert ! audioresample ! '
        f'audio/x-raw,format=F32LE,layout=interleaved,channels=2,rate={RATE} ! '
        f'appsink name=sink sync=false max-buffers=64 emit-signals=false')
    pipeline.get_by_name('src').set_property('location', path)
    sink = pipeline.get_by_name('sink')
    bus = pipeline.get_bus()
    frames = _Frames(RATE)
    pipeline.set_state(Gst.State.PLAYING)
    try:
        chunks, size = [], 0
        while True:
            sample = sink.emit('try-pull-sample', 30 * Gst.SECOND)
            if sample is None:
                message = bus.pop_filtered(Gst.MessageType.ERROR)
                if message is not None:
                    error, debug = message.parse_error()
                    raise RuntimeError(error.message)
                if sink.get_property('eos'):
                    break
                raise TimeoutError('no samples')
            buffer = sample.get_buffer()
            ok, info = buffer.map(Gst.MapFlags.READ)
            if not ok:
                continue
            try:
                chunks.append(numpy.frombuffer(bytes(info.data), dtype=numpy.float32).reshape(-1, 2))
            finally:
                buffer.unmap(info)
            size += len(chunks[-1])
            if size >= frames.size * 200:          # 10 s of audio a block
                frames.add(numpy.concatenate(chunks))
                chunks, size = [], 0
                if so_far is not None:
                    so_far(frames)
        if chunks:
            frames.add(numpy.concatenate(chunks))
    finally:
        pipeline.set_state(Gst.State.NULL)
    return frames.result()


def _byte(db, floor):
    if db is None or math.isnan(db):
        return int(-floor * 2)
    return int(round(min(0.0, max(floor, db)) * -2))


def _analyze(path):
    from cutemusic.player import _doubles
    pipeline = Gst.parse_launch(
        f'filesrc name=src ! decodebin ! audioconvert ! audioresample ! audio/x-raw,channels=2 ! '
        f'level name=level interval={INTERVAL * Gst.MSECOND} post-messages=true peak-ttl=0 ! '
        f'spectrum name=spectrum bands={FFT_BANDS} threshold={int(SPECTRUM_FLOOR)} interval={INTERVAL * Gst.MSECOND} '
        f'post-messages=true message-magnitude=true message-phase=false multi-channel=false ! fakesink sync=false')
    pipeline.get_by_name('src').set_property('location', path)
    rms, peak, spectrum = bytearray(), bytearray(), bytearray()
    rate = 44100
    low, high = math.log2(LOW), math.log2(HIGH)
    edges = [2 ** (low + (high - low) * index / BANDS) for index in range(BANDS + 1)]
    bus = pipeline.get_bus()
    pipeline.set_state(Gst.State.PLAYING)
    try:
        while True:
            message = bus.timed_pop_filtered(60 * Gst.SECOND, Gst.MessageType.ELEMENT | Gst.MessageType.EOS | Gst.MessageType.ERROR)
            if message is None:
                raise TimeoutError('no progress')
            if message.type == Gst.MessageType.EOS:
                break
            if message.type == Gst.MessageType.ERROR:
                error, debug = message.parse_error()
                raise RuntimeError(error.message)
            structure = message.get_structure()
            name = structure.get_name() if structure is not None else ''
            if name == 'level':
                values, peaks = _doubles(structure, 'rms'), _doubles(structure, 'peak')
                values, peaks = (values * 2)[:2] if values else [None, None], (peaks * 2)[:2] if peaks else [None, None]
                rms += bytes(_byte(v, FLOOR) for v in values)
                peak += bytes(_byte(v, FLOOR) for v in peaks)
            elif name == 'spectrum':
                if len(spectrum) == 0:
                    pad = pipeline.get_by_name('spectrum').get_static_pad('sink')
                    caps = pad.get_current_caps() if pad is not None else None
                    if caps is not None:
                        ok, value = caps.get_structure(0).get_int('rate')
                        rate = value if ok else rate
                magnitudes = _doubles(structure, 'magnitude') or [SPECTRUM_FLOOR] * FFT_BANDS
                width = rate / 2 / len(magnitudes)
                row = []
                for index in range(BANDS):
                    i0, i1 = edges[index] / width, edges[index + 1] / width
                    if i1 - i0 < 1:         # narrower than an FFT band (the low ones): the one at its centre
                        centre = min(len(magnitudes) - 1.001, max(0.0, (i0 + i1) / 2 - 0.5))
                        below = int(centre)
                        db = magnitudes[below] + (magnitudes[below + 1] - magnitudes[below]) * (centre - below)
                    else:
                        db = max(magnitudes[int(i0):min(len(magnitudes), int(math.ceil(i1)))])
                    row.append(_byte(db, SPECTRUM_FLOOR))
                spectrum += bytes(row)
    finally:
        pipeline.set_state(Gst.State.NULL)
    frames = len(rms) // 2
    return {'version': VERSION, 'interval': INTERVAL, 'frames': frames,
            'rms': base64.b64encode(bytes(rms)).decode(), 'peak': base64.b64encode(bytes(peak)).decode(),
            'bands': BANDS, 'low': LOW, 'high': HIGH, 'spectrum': base64.b64encode(bytes(spectrum)).decode()}
