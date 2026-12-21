"""A phone's memo written down here (its Recorder's Transcribe: mobile/src/transcribe.ts): sent to the player service
(sync.py), done by Whisper on this computer (transcribe.py), its synced lines given back; nothing of it kept here.
With control from the LAN allowed only.

    GET  /player/transcribe             {ok}: this computer does it (Whisper installed at its first use)
    POST /player/transcribe?name=       the audio (.m4a, .wav): {ok, id}
    GET  /player/transcribe?id=         {ok, state: queued | running | done | error, seconds: written down so far,
                                        said: what it does meanwhile, lrc: its lines when done, error}

One at a time, in a thread. The audio is removed once done; a result not fetched, or a job nobody asked about, after
KEPT s. The language is the one Whisper hears (the desktop's own memos: transcribe.LANGUAGE).
"""

import os
import shutil
import tempfile
import threading
import time
import uuid

from cutemusic.util import log

__all__ = ['add', 'job']

LIMIT = 2 * 1024 * 1024 * 1024      # bytes of one
KEPT = 6 * 3600                     # s
EXTENSIONS = ('.m4a', '.wav', '.mp3', '.aac')
ANY_MODEL = 'small'                 # faster-whisper's for any language (transcribe.FASTER_MODEL: English alone)

_lock = threading.Lock()
_jobs = {}              # id: {state, seconds, said, lrc, error, path, asked}
_worker = None


def _forget_old():
    for identifier, entry in list(_jobs.items()):
        if entry['state'] != 'running' and time.time() - entry['asked'] > KEPT:
            _jobs.pop(identifier)
            shutil.rmtree(os.path.dirname(entry['path']), ignore_errors=True)


def add(stream, length, name):
    """The audio read from stream (length bytes), called name: (its job's id, None), else (None, why not)."""
    global _worker
    extension = os.path.splitext(name)[1].lower()
    if extension not in EXTENSIONS:
        return None, f'not audio: {name}'
    if not 0 < length <= LIMIT:
        return None, 'no audio, or too long'
    folder = tempfile.mkdtemp(prefix='ag-cute-memo-')
    path = os.path.join(folder, 'memo' + extension)
    try:
        with open(path, 'wb') as f:
            left = length
            while left > 0:
                data = stream.read(min(left, 256 * 1024))
                if not data:
                    raise OSError('cut short')
                f.write(data)
                left -= len(data)
    except OSError as e:
        shutil.rmtree(folder, ignore_errors=True)
        return None, f'not received: {e}'
    identifier = uuid.uuid4().hex
    with _lock:
        _forget_old()
        _jobs[identifier] = dict(state='queued', seconds=0.0, said='', lrc=None, error='', path=path, asked=time.time())
        if _worker is None:
            _worker = threading.Thread(target=_work, name='phone transcriptions', daemon=True)
            _worker.start()
    log.info(f'[transcribe] a memo of a phone: {name}, {length} bytes')
    return identifier, None


def job(identifier):
    """A job as it is told; None: not known (done long ago, or this application started again since)."""
    with _lock:
        entry = _jobs.get(identifier)
        if entry is None:
            return None
        entry['asked'] = time.time()
        return {key: entry[key] for key in ('state', 'seconds', 'said', 'lrc', 'error')}


def _work():
    global _worker
    while True:
        with _lock:
            entry = next((entry for entry in _jobs.values() if entry['state'] == 'queued'), None)
            if entry is None:
                _worker = None
                return
            entry['state'] = 'running'
        try:
            lrc, why = _transcribe(entry)
        except Exception as e:
            log.exception('[transcribe] a memo of a phone')
            lrc, why = None, str(e) or repr(e)
        shutil.rmtree(os.path.dirname(entry['path']), ignore_errors=True)
        with _lock:
            entry.update(state='error' if why else 'done', lrc=lrc, error=why or '', said='')


def _transcribe(entry):
    from cutemusic.transcribe import Transcription, install, python_for, segments_lrc

    def said(text):
        entry['said'] = text
    python, which = python_for()
    if python is None and which == 'install':
        said('installing Whisper on the computer, the first time')
        why = install(lambda line: None)
        if why is not None:
            return None, f'Whisper not installed: {why}'
        python, which = python_for()
    if python is None:
        return None, str(which)
    segments, why = Transcription(entry['path'], lambda seconds: entry.__setitem__('seconds', seconds), language=None,
                                  model=ANY_MODEL if which == 'faster' else None, status=said).run()
    if segments is None:
        return None, why
    return segments_lrc(segments), None
