"""Files and folders added to a library (dropped on the tree, Add Files.../Add Folder...): copied in, never over
another file (one there already: skipped, listed).

- Where: a folder of the library (the Folder view: the one dropped on; '' its top), a folder dropped keeping its
  name and what is in it; or by their tags (the other views): <album artist or artist>/<album>/<file>, the .lrc,
  .txt and images of a folder with its first song.
- What: songs, their .lrc/.txt, images (covers); nothing else, nothing hidden.
- This computer's library: copied into its folder (then read again). Another computer's (write rights there):
  sent to it (sharing.upload: PUT /upload), as it is read again after.
"""

import os
import re
import shutil
import uuid

from cutemusic.library import AUDIO_EXTENSIONS, IMAGE_EXTENSIONS, read_track

__all__ = ['ADDED', 'Cancelled', 'plan', 'copy_in', 'ProgressWindow']

ADDED = AUDIO_EXTENSIONS | set(IMAGE_EXTENSIONS) | {'.lrc', '.txt'}


def _wanted(name):
    return not name.startswith('.') and os.path.splitext(name)[1].lower() in ADDED


def _files(paths):
    """[(file, its path as added: a folder's under the folder's name)], in order, the kinds added only."""
    found = []
    for path in paths:
        path = os.path.normpath(path)
        if os.path.isdir(path):
            top = os.path.basename(path)
            for folder, folders, names in os.walk(path):
                folders[:] = sorted(name for name in folders if not name.startswith('.'))
                for name in sorted(names, key=str.lower):
                    if _wanted(name):
                        file = os.path.join(folder, name)
                        found.append((file, '/'.join([top] + os.path.relpath(file, path).split(os.sep))))
        elif os.path.isfile(path) and _wanted(os.path.basename(path)):
            found.append((path, os.path.basename(path)))
    return found


def _name(text, default):
    """A folder name from a tag: no slashes, nothing a file system refuses, not hidden."""
    text = re.sub(r'[/\\:*?"<>|\x00-\x1f]+', ' ', text or '').strip().strip('.').strip()
    return re.sub(r'\s+', ' ', text)[:120] or default


def plan(paths, target):
    """[(file, path in the library)] for the files and folders at paths added at target (a folder of the library,
    '' its top; None: by their tags)."""
    found = _files(paths)
    if target is not None:
        prefix = target.strip('/') + '/' if target.strip('/') else ''
        return [(file, prefix + relative) for file, relative in found]
    planned, folders = [], {}
    for file, _ in found:       # songs first: their folder's other files follow the first one
        if os.path.splitext(file)[1].lower() in AUDIO_EXTENSIONS:
            track = read_track(file, os.path.dirname(file), durations=False)
            artist = _name(track.get('albumartist') or track.get('artist'), 'Unknown Artist')
            album = _name(track.get('album'), _name(os.path.basename(os.path.dirname(file)), 'Unknown Album'))
            folder = f'{artist}/{album}'        # (no album tag: the folder it was in)
            folders.setdefault(os.path.dirname(file), folder)
            planned.append((file, f'{folder}/{os.path.basename(file)}'))
    for file, _ in found:
        if os.path.splitext(file)[1].lower() not in AUDIO_EXTENSIONS and os.path.dirname(file) in folders:
            planned.append((file, f'{folders[os.path.dirname(file)]}/{os.path.basename(file)}'))
    return planned


class Cancelled(Exception):
    """Raised by a progress callback: the copy (or the upload) stops there, nothing of the file left."""


def copy_in(file, root, relative, progress=None):
    """file copied to root/relative, its folders made, never over another file, progress(bytes copied) as it goes
    (it may raise Cancelled): None, or why not ('there already')."""
    target = os.path.normpath(os.path.join(root, *relative.split('/')))
    if not target.startswith(os.path.normpath(root).rstrip(os.sep) + os.sep):
        return 'not in the library'
    if os.path.lexists(target):
        return 'there already'
    folder = os.path.dirname(target)
    partial = os.path.join(folder, f'.{os.path.basename(target)}.{uuid.uuid4().hex[:8]}.part')
    try:
        os.makedirs(folder, exist_ok=True)
        with open(file, 'rb') as source, open(partial, 'wb') as copy:
            copied = 0
            while chunk := source.read(1 << 20):
                copy.write(chunk)
                copied += len(chunk)
                if progress is not None:
                    progress(copied)
        shutil.copystat(file, partial)
        try:
            os.link(partial, target)
        except FileExistsError:
            return 'there already'
        except OSError:         # no hard links there
            if os.path.lexists(target):
                return 'there already'
            os.rename(partial, target)
    except OSError as e:
        return e.strerror or str(e)
    finally:
        if os.path.exists(partial):
            os.remove(partial)
    return None


def _size(count):
    for unit in ('bytes', 'KB', 'MB', 'GB'):
        if count < 1024 or unit == 'GB':
            return f'{count:.0f} {unit}' if unit == 'bytes' else f'{count:.1f} {unit}'
        count /= 1024


def _time(seconds):
    seconds = int(seconds)
    return f'{seconds // 3600}:{seconds // 60 % 60:02d}:{seconds % 60:02d}' if seconds >= 3600 else \
        f'{seconds // 60}:{seconds % 60:02d}'


from PyQt6.QtCore import Qt  # noqa: E402  (the window: Qt only here)
from PyQt6.QtWidgets import (QDialog, QDialogButtonBox, QLabel, QListWidget, QListWidgetItem,  # noqa: E402
                             QProgressBar, QVBoxLayout)


class ProgressWindow(QDialog):
    """How far adding files is: all of them (bytes, files, speed, time left), the one going, each one done (added,
    there already, not added: why). Cancel stops after the file going (nothing of it left); closed, it goes on
    (shown again: Add Files... while it does). Called from the GUI thread only."""

    MARKS = {'added': '\u2713', 'there': '\u2013', 'error': '\u2717'}

    def __init__(self, name, where, cancel, parent=None):
        super().__init__(parent)
        self.setWindowTitle(f'Adding files to {name}')
        self.setWindowFlag(Qt.WindowType.WindowStaysOnTopHint, False)
        self.cancel_requested = cancel
        self.total = self.done = 0
        self.count = self.index = 0
        self.started = None
        self.finished_ = False
        layout = QVBoxLayout(self)
        self.heading = QLabel(f'<b>Adding to {name}</b>: {where}')
        self.heading.setWordWrap(True)
        layout.addWidget(self.heading)
        self.overall = QProgressBar()
        layout.addWidget(self.overall)
        self.numbers = QLabel('Looking at what to add...')
        layout.addWidget(self.numbers)
        self.current = QLabel('')
        self.current.setTextFormat(Qt.TextFormat.PlainText)
        self.current.setWordWrap(True)
        layout.addWidget(self.current)
        self.file_bar = QProgressBar()
        layout.addWidget(self.file_bar)
        self.list = QListWidget()
        self.list.setMinimumHeight(180)
        layout.addWidget(self.list, 1)
        self.buttons = QDialogButtonBox()
        self.cancel_button = self.buttons.addButton('Stop', QDialogButtonBox.ButtonRole.RejectRole)
        self.cancel_button.clicked.connect(self._cancel)
        self.close_button = self.buttons.addButton('Hide', QDialogButtonBox.ButtonRole.AcceptRole)
        self.close_button.clicked.connect(self.hide)
        layout.addWidget(self.buttons)
        self.resize(560, 420)

    def _cancel(self):
        self.cancel_requested()
        self.cancel_button.setEnabled(False)
        self.numbers.setText(self.numbers.text() + ' \u2014 stopping after this file...')

    def planned(self, count, total):
        import time
        self.count, self.total, self.started = count, max(total, 1), time.monotonic()
        self.overall.setRange(0, 1000)
        self._numbers()

    def file_started(self, index, relative, size):
        self.index = index
        self.current.setText(f'{relative} ({_size(size)})')
        self.file_bar.setRange(0, max(size, 1))
        self.file_bar.setValue(0)
        self._numbers()

    def progress(self, file_bytes, all_bytes):
        self.done = all_bytes
        self.file_bar.setValue(file_bytes)
        self.overall.setValue(int(1000 * all_bytes / self.total))
        self._numbers()

    def file_done(self, relative, outcome, why=None):
        item = QListWidgetItem(f'{self.MARKS[outcome]}  {relative}' + (f'  \u2014 {why}' if why and outcome == 'error' else
                                                                         '  (there already)' if outcome == 'there' else ''))
        if outcome == 'error':
            item.setForeground(Qt.GlobalColor.red)
        elif outcome == 'there':
            item.setForeground(self.palette().placeholderText())
        self.list.addItem(item)
        self.list.scrollToBottom()

    def _numbers(self):
        import time
        text = f'File {min(self.index + 1, self.count)} of {self.count} \u00b7 {_size(self.done)} of {_size(self.total)}'
        elapsed = time.monotonic() - self.started if self.started else 0
        if elapsed > 1 and self.done:
            speed = self.done / elapsed
            text += f' \u00b7 {_size(speed)}/s \u00b7 {_time((self.total - self.done) / speed)} left'
        self.numbers.setText(text)

    def all_done(self, summary, cancelled):
        self.finished_ = True
        self.overall.setValue(self.overall.maximum() if not cancelled else self.overall.value())
        self.current.setText('')
        self.file_bar.hide()
        self.numbers.setText(summary + (' (stopped)' if cancelled else ''))
        self.cancel_button.hide()
        self.close_button.setText('Close')
        self.show()
        self.raise_()

    def closeEvent(self, event):        # closed while it goes on: hidden (it carries on)
        event.ignore()
        self.hide()
