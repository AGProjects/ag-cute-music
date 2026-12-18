"""The transcriptions asked (Lyrics -> Transcribe): a queue, done one after the other in a thread (transcribe.py:
Whisper on this computer), and its window (File -> Transcriptions...): each one's progress and state, Pause / Resume
and Remove it, Pause all / Resume all.

- Each entry ({key, track, duration, state, segments, until, error}): queued, running, paused, error; done ones
  leave the queue (their .lrc saved: next to this computer's file; another computer's sent to it, sharing.upload,
  the copy fetched here having it too). Never over an .lrc a song has.
- Kept in transcribe.PENDING as it goes, each line as it comes: after a quit, a pause, an error, it goes on from
  the end of its last line (Whisper's clip_timestamps), never from the start. At the next start the ones not done
  are offered again (window.py); one running then: queued.
"""

import os
import threading
import time

from PyQt6.QtCore import QObject, QTimer, pyqtSignal
from PyQt6.QtWidgets import (QDialog, QDialogButtonBox, QHBoxLayout, QHeaderView, QLabel, QPushButton, QTreeWidget,
                             QTreeWidgetItem, QVBoxLayout, QWidget)

from cutemusic.library import Track
from cutemusic.transcribe import ENV_DIR, Transcription, install, key_of, pending, python_for, segments_lrc, set_pending
from cutemusic.util import log

__all__ = ['TranscribeQueue', 'TranscribeWindow']

STATES = {'queued': 'Waiting', 'running': 'Transcribing', 'paused': 'Paused', 'error': 'Not done'}


def _length(track):
    if track.get('duration'):
        return float(track['duration'])
    try:
        import mutagen
        return float(mutagen.File(track.path).info.length)
    except Exception:
        return 0.0


def _time(seconds):
    seconds = int(seconds or 0)
    return f'{seconds // 3600}:{seconds // 60 % 60:02d}:{seconds % 60:02d}' if seconds >= 3600 else \
        f'{seconds // 60}:{seconds % 60:02d}'


class TranscribeQueue(QObject):
    """The transcriptions, kept (transcribe.PENDING) and done in turn. changed(): the entries (a window shows them
    again); done(track): one saved (its lyrics shown again); lines(track): one's lines so far are more."""

    changed = pyqtSignal()
    done = pyqtSignal(object)
    lines = pyqtSignal(object)          # (track): more lines of it written, every LINES_EVERY s at most (partial_lrc)

    LINES_EVERY = 5.0

    def __init__(self, parent=None):
        super().__init__(parent)
        self._lock = threading.RLock()
        self.entries = pending()
        for entry in self.entries:      # (running at the last quit: from its last line, when resumed)
            entry.setdefault('state', 'paused')
            if entry['state'] == 'running':
                entry['state'] = 'paused'
            entry.setdefault('segments', [])
            entry.setdefault('until', 0.0)
        self._worker = None
        self._current = None            # (key, Transcription) going
        self.at = {}                    # key: how far now (s), as it goes (not kept)
        self.installing = None          # Whisper being installed (its first use): pip's last line
        self.said = {}                  # key: what Whisper says meanwhile (its model downloaded...)

    def partial_lrc(self, track):
        """What is written of track so far, as synced lyrics, how far it is on a last line of its own; None when it is
        not in the queue, or nothing is written yet."""
        key = key_of(track)
        with self._lock:
            entry = self._entry(key)
            if entry is None or not entry['segments']:
                return None
            segments, until, state = list(entry['segments']), float(entry.get('until') or 0.0), entry['state']
        what = 'transcribing' if state == 'running' else 'transcription waiting' if state == 'queued' else 'transcription paused'
        return segments_lrc([tuple(segment) for segment in segments] + [(until, until, f'… {what}, {_time(until)} so far')])

    # what the window and the menus do

    def add(self, tracks):
        with self._lock:
            known = {entry['key']: entry for entry in self.entries}
            for track in tracks:
                key = key_of(track)
                if key in known:
                    if known[key]['state'] in ('paused', 'error'):
                        known[key]['state'] = 'queued'
                    continue
                entry = dict(key=key, track=dict(track), duration=_length(track), state='queued', segments=[],
                             until=0.0)
                self.entries.append(entry)
                log.info(f'[transcribe] queued: {track.get("rel") or track.path}')
            self._save()
        self.changed.emit()
        self.start()

    def pause(self, key):
        with self._lock:
            entry = self._entry(key)
            if entry is None or entry['state'] not in ('queued', 'running'):
                return
            entry['state'] = 'paused'
            self._save()
            if self._current and self._current[0] == key:
                self._current[1].stop()
        log.info(f'[transcribe] paused: {key}')
        self.changed.emit()

    def resume(self, key):
        with self._lock:
            entry = self._entry(key)
            if entry is None or entry['state'] not in ('paused', 'error'):
                return
            entry['state'], entry['error'] = 'queued', ''
            self._save()
        log.info(f'[transcribe] resumed: {key}')
        self.changed.emit()
        self.start()

    def remove(self, key):
        with self._lock:
            self.entries = [entry for entry in self.entries if entry['key'] != key]
            self._save()
            if self._current and self._current[0] == key:
                self._current[1].stop()
        log.info(f'[transcribe] removed: {key}')
        self.changed.emit()

    def pause_all(self):
        for entry in list(self.entries):
            self.pause(entry['key'])

    def resume_all(self):
        for entry in list(self.entries):
            self.resume(entry['key'])

    def running(self):
        return self._worker is not None and self._worker.is_alive()

    def start(self):
        with self._lock:
            if self.running() or not any(entry['state'] == 'queued' for entry in self.entries):
                return
            self._worker = threading.Thread(target=self._work, name='transcribe', daemon=True)
            self._worker.start()

    def stop(self):
        """The application quitting: the one going stopped (kept: resumed next time)."""
        with self._lock:
            if self._current:
                self._current[1].stop()

    # the thread

    def _entry(self, key):
        return next((entry for entry in self.entries if entry['key'] == key), None)

    def _save(self):
        set_pending(self.entries)

    def _set(self, entry, state, error=''):
        with self._lock:
            if entry in self.entries and entry['state'] == 'running':     # (paused or removed meanwhile: as it is)
                entry['state'], entry['error'] = state, error
            self._save()
        self.changed.emit()

    def _work(self):
        python, engine = python_for()
        if python is None and engine == 'install':      # its first use: into a venv of its own (as the negatives')
            self.installing = 'starting...'
            self.changed.emit()

            def said(line):
                self.installing = line
            why = install(said)
            self.installing = None
            python, engine = python_for() if why is None else (None, f'Whisper not installed ({ENV_DIR}): {why}')
            self.changed.emit()
        while True:
            with self._lock:
                entry = next((entry for entry in self.entries if entry['state'] == 'queued'), None)
                if entry is None:
                    self._worker = None
                    break
                entry['state'] = 'running'
                self._save()
            self.changed.emit()
            if python is None:
                self._set(entry, 'error', engine)
                continue
            self._run(entry)
        self.changed.emit()

    def _run(self, entry):
        from cutemusic.sharing import download, upload
        track = Track(entry['track'])
        shown = track.get('rel') or os.path.basename(track.path)
        base = os.path.splitext(track.path)[0]
        if any(os.path.exists(base + extension) for extension in ('.lrc', '.LRC')):
            log.info(f'[transcribe] {shown}: an .lrc already, left as it is')
            with self._lock:
                self.entries = [other for other in self.entries if other is not entry]
                self._save()
            self.changed.emit()
            return
        if track.get('remote') and not os.path.isfile(track.path):
            if not download(track['remote'], track['rel'], track.path):
                self._set(entry, 'error', 'not fetched')
                return
        if track.get('stream') and not os.path.isfile(track.path):
            # a podcast's episode: fetched whole first, and kept: the next time it is played from this file, the one
            # the times written are of (its host may stitch other advertisements into it at each request)
            from cutemusic.streaming import fetch
            why = fetch(track['stream'], track.path, lambda text: self.said.__setitem__(entry['key'], text),
                        lambda: entry not in self.entries or entry['state'] != 'running')
            self.said.pop(entry['key'], None)
            if why is not None:
                self._set(entry, 'error', why)      # (paused or removed meanwhile: left so)
                return
        if not entry.get('duration'):
            entry['duration'] = _length(track)
        start = float(entry.get('until') or 0.0)
        if start:
            log.info(f'[transcribe] {shown}: resumed at {start:.1f} s ({len(entry["segments"])} lines kept)')

        shown_at = 0.0

        def kept(begin, end, text):         # each line at once: resumed from it
            nonlocal shown_at
            with self._lock:
                entry['segments'].append([begin, end, text])
                entry['until'] = end
                self._save()
            if time.monotonic() - shown_at > self.LINES_EVERY:
                shown_at = time.monotonic()
                self.lines.emit(track)

        def going(seconds):
            self.at[entry['key']] = seconds

        def said(text):
            self.said[entry['key']] = text
        transcription = Transcription(track.path, going, start=start, segment=kept, status=said)
        with self._lock:
            self._current = (entry['key'], transcription)
        segments, why = transcription.run()
        with self._lock:
            self._current = None
            self.at.pop(entry['key'], None)
            self.said.pop(entry['key'], None)
        if segments is None:
            if why == 'stopped':        # paused, removed, the application quitting: as it is (kept)
                self._set(entry, 'paused')
            else:
                self._set(entry, 'error', why)
            return
        text = segments_lrc([tuple(segment) for segment in entry['segments']])
        try:
            with open(base + '.lrc', 'x', encoding='utf-8') as f:        # (this computer's, or the copy fetched)
                f.write(text)
        except OSError as e:
            self._set(entry, 'error', str(e))
            return
        if track.get('remote'):
            relative = os.path.splitext(track['rel'])[0] + '.lrc'
            answer = upload(track['remote'], relative, base + '.lrc')
            if not answer.get('ok'):
                why = 'an .lrc there already' if answer.get('status') == 409 else answer.get('error')
                self._set(entry, 'error', f'written here, not there: {why}')
                return
        log.info(f'[transcribe] {shown}: {len(entry["segments"])} lines, saved')
        with self._lock:
            self.entries = [other for other in self.entries if other is not entry]
            self._save()
        self.changed.emit()
        self.done.emit(track)


class TranscribeWindow(QDialog):
    """The transcriptions' queue: each one's progress and state, its Pause / Resume and Remove; all paused or resumed
    at once. Updated as it goes."""

    def __init__(self, queue, parent=None):
        super().__init__(parent)
        self.queue = queue
        self.setWindowTitle('Transcriptions')
        layout = QVBoxLayout(self)
        self.summary = QLabel()
        layout.addWidget(self.summary)
        self.tree = QTreeWidget()
        self.tree.setHeaderLabels(['Memo', 'Progress', 'State', ''])
        self.tree.setRootIsDecorated(False)
        self.tree.header().setSectionResizeMode(0, QHeaderView.ResizeMode.Stretch)
        layout.addWidget(self.tree, 1)
        row = QHBoxLayout()
        self.pause_all = QPushButton('Pause all')
        self.pause_all.clicked.connect(queue.pause_all)
        self.resume_all = QPushButton('Resume all')
        self.resume_all.clicked.connect(queue.resume_all)
        row.addWidget(self.pause_all)
        row.addWidget(self.resume_all)
        row.addStretch(1)
        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Close)
        buttons.rejected.connect(self.hide)
        row.addWidget(buttons)
        layout.addLayout(row)
        self.rows = {}
        queue.changed.connect(self.fill)
        self.timer = QTimer(self, interval=500)
        self.timer.timeout.connect(self.update_progress)
        self.timer.start()
        self.fill()
        self.resize(760, 360)

    def fill(self):
        self.tree.clear()
        self.rows = {}
        for entry in self.queue.entries:
            track = entry['track']
            item = QTreeWidgetItem(self.tree, [track.get('title') or os.path.basename(track.get('path') or ''), '',
                                              STATES.get(entry['state'], entry['state']) +
                                              (f': {entry.get("error")}' if entry.get('error') else ''), ''])
            item.setToolTip(0, track.get('rel') or track.get('path') or '')
            item.setToolTip(2, entry.get('error') or '')
            cell = QWidget()
            buttons = QHBoxLayout(cell)
            buttons.setContentsMargins(0, 0, 0, 0)
            key = entry['key']
            if entry['state'] in ('queued', 'running'):
                toggle = QPushButton('Pause')
                toggle.clicked.connect(lambda _, key=key: self.queue.pause(key))
            else:
                toggle = QPushButton('Resume')
                toggle.clicked.connect(lambda _, key=key: self.queue.resume(key))
            remove = QPushButton('Remove')
            remove.setToolTip('Out of the queue: what it wrote so far forgotten')
            remove.clicked.connect(lambda _, key=key: self.queue.remove(key))
            buttons.addWidget(toggle)
            buttons.addWidget(remove)
            self.tree.setItemWidget(item, 3, cell)
            self.rows[key] = (item, entry)
        for column in (1, 2, 3):
            self.tree.resizeColumnToContents(column)
        self.update_progress()

    def update_progress(self):
        total = done = 0.0
        for key, (item, entry) in self.rows.items():
            duration = entry.get('duration') or 0.0
            at = max(self.queue.at.get(key, 0.0), float(entry.get('until') or 0.0))
            total += duration
            done += min(at, duration) if duration else 0.0
            item.setText(1, f'{_time(at)} of {_time(duration)}' + (f' ({100 * at / duration:.0f}%)' if duration else ''))
            said = self.queue.said.get(key)
            state = STATES.get(entry['state'], entry['state']) + (f': {entry.get("error")}' if entry.get('error') else '')
            item.setText(2, f'{state}: {said}' if said and entry['state'] == 'running' else state)
            item.setToolTip(2, said or entry.get('error') or '')
        states = [entry['state'] for item, entry in self.rows.values()]
        if self.queue.installing:
            self.summary.setText(f'Installing Whisper (its first use, a few minutes): {self.queue.installing}')
            return
        self.summary.setText(f'{len(states)} in the queue' + (f', {states.count("running")} transcribing' if 'running' in states else '')
                             + (f', {states.count("paused")} paused' if 'paused' in states else '')
                             + (f' · {_time(done)} of {_time(total)} of audio done' if total else '')
                             if states else 'No transcriptions: Lyrics -> Transcribe adds the song playing.')
        self.pause_all.setEnabled(any(state in ('queued', 'running') for state in states))
        self.resume_all.setEnabled(any(state in ('paused', 'error') for state in states))
