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

__all__ = ['ADDED', 'Cancelled', 'plan', 'analyze', 'chosen', 'copy_in', 'PreviewWindow', 'ProgressWindow']

SHORT = 30          # s: a song shorter, flagged (a jingle, a voice note, a sound effect?)
MEMO_GENRE = 'My Memos'     # as the Recorder tags its recordings (window._record), the phone's too
# a folder named so (any case): what is in it is voice memos, recordings (as the phone tells them: Browser.tsx)
MEMO_NAMES = re.compile(r'^(my |voice )?(memos?|recordings?)$', re.IGNORECASE)
# artists that are no one: a recorder's default ("My Recording": Sony's)
NO_ONE = {'', 'my recording', 'my recordings', 'recording', 'unknown', 'unknown artist', 'voice memo', 'memo'}

ADDED = AUDIO_EXTENSIONS | set(IMAGE_EXTENSIONS) | {'.lrc', '.txt'}


def _wanted(name):
    return not name.startswith('.') and os.path.splitext(name)[1].lower() in ADDED


def _files(paths, ignored=None):
    """[(file, its path as added: a folder's under the folder's name)], in order, the kinds added only (the others
    in ignored, when given: [file])."""
    found = []
    ignored = [] if ignored is None else ignored
    for path in paths:
        path = os.path.normpath(path)
        if os.path.isdir(path):
            top = os.path.basename(path)
            for folder, folders, names in os.walk(path):
                folders[:] = sorted(name for name in folders if not name.startswith('.'))
                for name in sorted(names, key=str.lower):
                    file = os.path.join(folder, name)
                    if _wanted(name):
                        found.append((file, '/'.join([top] + os.path.relpath(file, path).split(os.sep))))
                    elif not name.startswith('.'):
                        ignored.append(file)
        elif os.path.isfile(path) and _wanted(os.path.basename(path)):
            found.append((path, os.path.basename(path)))
        elif os.path.isfile(path):
            ignored.append(path)
    return found


def _name(text, default):
    """A folder name from a tag: no slashes, nothing a file system refuses, not hidden."""
    text = re.sub(r'[/\\:*?"<>|\x00-\x1f]+', ' ', text or '').strip().strip('.').strip()
    return re.sub(r'\s+', ' ', text)[:120] or default


def _key(text):
    return re.sub(r'[^\w]+', ' ', (text or '').lower()).strip()


def libraries_for(libraries):
    """(the music's library, the memos' library) among a server's libraries (several: its parts' names), files
    by their tags going there: memos into the one named as memos are (MEMO_NAMES: Memos, Recordings...), music into
    the first other one. (None, None): one library (no name in the paths)."""
    if not libraries or len(libraries) < 2:
        return None, None
    memos = next((name for name in libraries if MEMO_NAMES.match(name)), None)
    music = next((name for name in libraries if name != memos), None)
    return music, memos


def analyze(paths, target, exists=lambda relative: False, known=None, progress=None, libraries=None):
    """What adding paths at target would do, file by file, before anything is copied (PreviewWindow): ([item],
    ignored files). An item: {file, rel (where it would go), size, song (else a .lrc/.txt/image, going with its
    folder's songs), title, artist, album, genres, year, duration, tagged, notes: [why to look], checked (what is
    proposed: not one there already, nor one that looks like a song the library has)}. exists(rel): a file there
    already; known: {(title, artist) keys: the library's song}; progress(done, count) as the tags are read;
    libraries: the server's libraries (several: by their tags, memos into its memos library, without My Memos/,
    the rest into its music library, libraries_for)."""
    music_library, memos_library = libraries_for(libraries)
    ignored = []
    found = _files(paths, ignored)
    relatives = dict(plan(paths, target, found))
    known = known or {}
    items = []
    for index, (file, _) in enumerate(found):
        if progress is not None:
            progress(index, len(found))
        if file not in relatives:
            ignored.append(file)        # (by their tags: an image, a .lrc in a folder without songs)
            continue
        relative = relatives[file]
        song = os.path.splitext(file)[1].lower() in AUDIO_EXTENSIONS
        memos = _memo_folder(file)
        if memos is not None and target is None:     # by their tags: My Memos/<the folders it was in under Memos>/
            under = os.path.relpath(os.path.dirname(file), memos)
            relative = '/'.join(([memos_library] if memos_library else [music_library, MEMO_GENRE] if music_library
                                 else [MEMO_GENRE]) + ([] if under == '.' else under.split(os.sep)) +
                                [os.path.basename(file)])
        elif target is None and music_library:      # (several libraries: the music's)
            relative = f'{music_library}/{relative}'
        item = dict(file=file, rel=relative, size=os.path.getsize(file), song=song, notes=[], checked=True)
        if song:
            track = read_track(file, os.path.dirname(file), durations=False)
            item.update(title=track.get('title') or '', artist=track.get('albumartist') or track.get('artist') or '',
                        album=track.get('album') or '', genres=list(track.get('genres') or []),
                        year=int(track.get('year') or 0), duration=float(track.get('duration') or 0))
            item['tagged'] = bool(track.get('artist') or track.get('album'))
            same = known.get((_key(item['title']), _key(track.get('artist') or item['artist'])))
            if memos is not None:       # a memo: tagged as one (no tags and short are what memos are)
                item['memo'] = True
                item['tags'] = memo_tags(file, item, memos)
                name = memo_name(file, item)
                if name:
                    folder = os.path.dirname(relative)
                    taken = {other['rel'] for other in items}
                    candidate, number = f'{folder}/{name}' if folder else name, 2
                    while candidate in taken:   # (250710_2007 and 250710_2007_01: the same minute)
                        stem, extension = os.path.splitext(name)
                        candidate = (f'{folder}/' if folder else '') + f'{stem}-{number}{extension}'
                        number += 1
                    item['rel'] = relative = candidate
                same = None if item['title'] == os.path.splitext(os.path.basename(file))[0] else same
            else:
                if not item['tagged']:
                    item['notes'].append('no tags')
                if item['duration'] and item['duration'] < SHORT:
                    item['notes'].append(f'short ({item["duration"]:.0f} s)')
            if same:
                item['notes'].append(f'like {same}')
                item['checked'] = False
        if exists(relative):
            item['notes'].insert(0, 'there already')
            item['checked'] = False
        items.append(item)
    return items, ignored


def _memo_folder(file):
    """The nearest folder above file named as memos are (MEMO_NAMES: Memos, Voice Recordings...), else None."""
    folder = os.path.dirname(os.path.abspath(file))
    while folder and folder != os.path.dirname(folder):
        if MEMO_NAMES.match(os.path.basename(folder)):
            return folder
        folder = os.path.dirname(folder)
    return None


def memo_stamp(name):
    """When a recording was made, from its file name: (year, month, day, hour, minute, second or None), else None.
    2020_01_21_12_42_35, 2020-01-21 12.42, 20201122_1346-robin, Recording 2021.04.02; 250623_0851 (YYMMDD_HHMM:
    Sony's recorders); a date alone (hour None)."""
    import datetime
    stem = os.path.splitext(os.path.basename(name))[0]
    for pattern, short in ((r'(?<!\d)((?:19|20)\d\d)[-_. ]?(\d\d)[-_. ]?(\d\d)(?:[-_. T]+(\d\d)[-_.:h]?(\d\d)'
                            r'(?:[-_.:m]?(\d\d))?)?(?!\d)', False),
                           (r'(?<!\d)(\d\d)(\d\d)(\d\d)[-_ ](\d\d)(\d\d)(\d\d)?(?!\d)', True)):
        match = re.search(pattern, stem)
        if not match:
            continue
        year, month, day = (int(match.group(i)) for i in (1, 2, 3))
        year += 2000 if short else 0
        hour, minute, second = (int(match.group(i)) if match.group(i) else None for i in (4, 5, 6))
        try:
            datetime.datetime(year, month, day, hour or 0, minute or 0, second or 0)
        except ValueError:
            continue
        if not 1990 <= year <= datetime.date.today().year:
            continue
        return year, month, day, hour, minute, second
    return None


def memo_tags(file, item, memos):
    """The tags a memo is given ({field: value}: only what changes): genre My Memos; its year and, without a title of
    its own, the time it was made (from its name: memo_stamp) as the Recorder titles them; an artist that is no one
    (Sony's "My Recording", none): this computer's user; no album, or a recorder's: the folder it was in under Memos
    (Caterpillar, Sony, Conferences), else Memos."""
    import getpass
    stem = os.path.splitext(os.path.basename(file))[0]
    stamp = memo_stamp(file)
    tags = {}
    if MEMO_GENRE not in (item.get('genres') or []):
        tags['genre'] = MEMO_GENRE
    titled = item.get('title') and item['title'] != stem and not memo_stamp(item['title'] + '.x')
    if stamp and not titled:
        year, month, day, hour, minute, second = stamp
        tags['title'] = f'{year:04d}-{month:02d}-{day:02d}' + (f' {hour:02d}:{minute:02d}' if hour is not None else '') + \
            (f':{second:02d}' if second is not None else '')
        rest = re.sub(r'^[-_ ]+|[-_ ]+$', '', stem[len(re.match(r'[\d_\-. T]*', stem).group(0)):])
        if rest and not rest.isdigit():     # 2020_11_22_13_46-robin: who, kept in the title
            tags['title'] += f' {rest}'
    if stamp and item.get('year') != stamp[0]:
        tags['year'] = str(stamp[0])
    if (item.get('artist') or '').strip().lower() in NO_ONE:
        try:
            tags['artist'] = getpass.getuser()
        except Exception:
            tags['artist'] = 'me'
    if (item.get('album') or '').strip().lower() in NO_ONE | {'memos', 'my memos'}:
        folder = os.path.basename(os.path.dirname(file))
        tags['album'] = folder if os.path.dirname(file) != memos else os.path.basename(memos)
    return tags


def shown(item, field):
    """An item's field as it will be (its tags to write, else as the file has it): title, artist, album, year, genre."""
    tags = item.get('tags') or {}
    if field in tags:
        return tags[field]
    if field == 'genre':
        return '; '.join(item.get('genres') or [])
    if field == 'year':
        return str(item['year']) if item.get('year') else ''
    return item.get(field) or ''


def memo_name(file, item):
    """A memo's file name, the same for all: YYYY-MM-DD_HH:MM:SS-what.ext (when it was made, from its name:
    memo_stamp; the minutes alone, or the day alone, when that is all its name says; -what: its own title, else
    what its name has after the time: 2020_11_22_13_46-robin), its extension kept. None: no time in its name."""
    stamp = memo_stamp(file)
    if not stamp:
        return None
    year, month, day, hour, minute, second = stamp
    stem, extension = os.path.splitext(os.path.basename(file))
    name = f'{year:04d}-{month:02d}-{day:02d}' + (f'_{hour:02d}:{minute:02d}' if hour is not None else '') + \
        (f':{second:02d}' if second is not None else '')
    title = item.get('title') or ''
    own = title and title != stem and not memo_stamp(title + '.x')
    rest = re.sub(r'^[-_ ]+|[-_ ]+$', '', stem[len(re.match(r'[\d_\-. T]*', stem).group(0)):])
    what = title if own else rest
    what = re.sub(r'[/\\:*?"<>|\x00-\x1f]+', ' ', what or '').strip().strip('.')
    what = re.sub(r'\s+', ' ', what)[:80]
    return name + (f'-{what}' if what else '') + extension.lower()


def chosen(items):
    """[(file, rel, tags to write)] to copy: the songs checked (their tags: a memo's), and the other files of the
    folders they go to."""
    folders = {os.path.dirname(item['rel']) for item in items if item['song'] and item['checked']}
    return [(item['file'], item['rel'], item.get('tags') or {}) for item in items
            if (item['checked'] if item['song'] else os.path.dirname(item['rel']) in folders and
                'there already' not in item['notes'])]


def describe(items, ignored, title):
    """The preview as text, for the log (what PreviewWindow shows): its summary, the genres, artists and years with
    their songs (ticked/all), each folder's files with their tags, why to look at them and whether ticked; the files
    left out."""
    songs = [item for item in items if item['song']]
    ticked = [item for item in songs if item['checked']]
    lines = [f'[import] {title}: {len(ticked)} of {len(songs)} songs ticked, {len(items) - len(songs)} other files, '
             f'{len(ignored)} left out']
    for kind, label in (('genres', 'genres'), ('artist', 'artists'), ('year', 'years')):
        counts = {}
        for item in songs:
            for value in PreviewWindow._values(item, kind):
                total, on = counts.get(value, (0, 0))
                counts[value] = (total + 1, on + bool(item['checked']))
        lines.append(f'[import]   {label}: ' + ', '.join(f'{value} {on}/{total}' for value, (total, on) in
                                                         sorted(counts.items(), key=lambda kv: (-kv[1][0], kv[0]))))
    folders = {}
    for item in items:
        folders.setdefault(os.path.dirname(item['rel']) or '(the top)', []).append(item)
    for folder, members in folders.items():
        lines.append(f'[import]   {folder}/')
        for item in members:
            if item['song']:
                lines.append(f'[import]     [{"x" if item["checked"] else " "}] {os.path.basename(item["rel"])} | '
                             f'title {item.get("title")!r} | artist {item.get("artist")!r} | album {item.get("album")!r} | '
                             f'year {item.get("year") or "-"} | genre {"; ".join(item.get("genres") or []) or "-"} | '
                             + (f'to write {item["tags"]} | ' if item.get('tags') else '') +
                             f'{item.get("duration") or 0:.0f} s' + (f' | look at: {", ".join(item["notes"])}'
                                                                     if item['notes'] else '') +
                             f' | from {item["file"]}')
            else:
                lines.append(f'[import]         {os.path.basename(item["rel"])} (with the songs) from {item["file"]}')
    for file in ignored:
        lines.append(f'[import]   left out: {file}')
    return lines


def plan(paths, target, found=None):
    """[(file, path in the library)] for the files and folders at paths added at target (a folder of the library,
    '' its top; None: by their tags)."""
    found = _files(paths) if found is None else found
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
from PyQt6.QtWidgets import (QDialog, QDialogButtonBox, QHBoxLayout, QHeaderView, QLabel,  # noqa: E402
                             QListWidget, QListWidgetItem, QProgressBar, QPushButton, QSplitter, QTreeWidget,
                             QTreeWidgetItem, QVBoxLayout, QWidget)


class ProgressWindow(QDialog):
    """How far adding files is: all of them (bytes, files, speed, time left), the one going, each one done (added,
    there already, not added: why). Cancel stops after the file going (nothing of it left); closed, it goes on
    (shown again: Add Files... while it does). Called from the GUI thread only."""

    MARKS = {'added': '\u2713', 'there': '\u2013', 'error': '\u2717'}

    def __init__(self, name, where, cancel, parent=None, title=None, heading=None, unit='bytes'):
        """unit: what is counted, 'bytes' (files copied) or 'seconds' (audio transcribed: transcribe.py)."""
        super().__init__(parent)
        self.unit = unit
        self.setWindowTitle(title or f'Adding files to {name}')
        self.setWindowFlag(Qt.WindowType.WindowStaysOnTopHint, False)
        self.cancel_requested = cancel
        self.total = self.done = 0
        self.count = self.index = 0
        self.started = None
        self.finished_ = False
        layout = QVBoxLayout(self)
        self.heading = QLabel(heading or f'<b>Adding to {name}</b>: {where}')
        self.heading.setWordWrap(True)
        layout.addWidget(self.heading)
        self.overall = QProgressBar()
        layout.addWidget(self.overall)
        self.numbers = QLabel('Looking at what to add...' if unit == 'bytes' else 'Starting...')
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
        self.current.setText(f'{relative} ({self._amount(size)})')
        self.file_bar.setRange(0, max(int(size), 1))
        self.file_bar.setValue(0)
        self._numbers()

    def progress(self, file_bytes, all_bytes):
        self.done = all_bytes
        self.file_bar.setValue(int(file_bytes))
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

    def _amount(self, value):
        return _size(value) if self.unit == 'bytes' else _time(value)

    def _numbers(self):
        import time
        text = f'File {min(self.index + 1, self.count)} of {self.count} \u00b7 {self._amount(self.done)} of {self._amount(self.total)}'
        elapsed = time.monotonic() - self.started if self.started else 0
        if elapsed > 1 and self.done:
            speed = self.done / elapsed
            text += (f' \u00b7 {_size(speed)}/s' if self.unit == 'bytes' else f' \u00b7 {speed:.1f}\u00d7 real time') + \
                f' \u00b7 {_time((self.total - self.done) / speed)} left'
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


class PreviewWindow(QDialog):
    """What adding files would do, before anything is copied (analyze): where each song goes, under its folder,
    with its tags and why to look at it (there already, like a song the library has, no tags, short); the genres,
    artists and years they bring, each to tick or untick all its songs at once; the files left out. Add: the ones
    ticked (chosen), else nothing."""

    COLUMNS = ['Where it goes', 'Title', 'Artist', 'Album', 'Year', 'Genre', 'Look at']
    INDEX = Qt.ItemDataRole.UserRole

    def __init__(self, name, where, items, ignored, parent=None):
        super().__init__(parent)
        self.items, self.ignored = items, ignored
        self.songs = [index for index, item in enumerate(items) if item['song']]
        self._syncing = False
        self.setWindowTitle(f'Add to {name}?')
        layout = QVBoxLayout(self)
        heading = QLabel(f'<b>Add to {name}</b>: {where}. Nothing is copied before Add; untick what is not wanted, double-click a title, artist, album, year or genre to change it.')
        heading.setWordWrap(True)
        layout.addWidget(heading)
        self.summary = QLabel()
        self.summary.setWordWrap(True)
        layout.addWidget(self.summary)
        splitter = QSplitter()
        side = QWidget()
        column = QVBoxLayout(side)
        column.setContentsMargins(0, 0, 0, 0)
        self.lists = {}
        for kind, label in (('genres', 'Genres'), ('artist', 'Artists'), ('year', 'Years')):
            column.addWidget(QLabel(f'<b>{label}</b> (all their songs)'))
            widget = QListWidget()
            widget.itemChanged.connect(lambda entry, kind=kind: self._category_changed(kind, entry))
            column.addWidget(widget, 1)
            self.lists[kind] = widget
        splitter.addWidget(side)
        self.tree = QTreeWidget()
        self.tree.setHeaderLabels(self.COLUMNS)
        self.tree.setUniformRowHeights(True)
        self.tree.itemChanged.connect(self._item_changed)
        splitter.addWidget(self.tree)
        splitter.setStretchFactor(1, 1)
        splitter.setSizes([220, 900])
        layout.addWidget(splitter, 1)
        self.left_out = QLabel()
        self.left_out.setWordWrap(True)
        layout.addWidget(self.left_out)
        buttons = QHBoxLayout()
        for label, state in (('Tick all', True), ('Untick all', False)):
            button = QPushButton(label)
            button.clicked.connect(lambda _, state=state: self._set(self.songs, state))
            buttons.addWidget(button)
        flagged = QPushButton('Untick the ones to look at')
        flagged.setToolTip('There already, like a song the library has, without tags, short')
        flagged.clicked.connect(lambda: self._set([i for i in self.songs if self.items[i]['notes']], False))
        buttons.addWidget(flagged)
        buttons.addStretch(1)
        box = QDialogButtonBox()
        self.add_button = box.addButton('Add', QDialogButtonBox.ButtonRole.AcceptRole)
        box.addButton(QDialogButtonBox.StandardButton.Cancel)
        box.accepted.connect(self.accept)
        box.rejected.connect(self.reject)
        buttons.addWidget(box)
        layout.addLayout(buttons)
        self._fill()
        self.resize(1200, 700)

    # the songs' values for a category: [key], as shown
    FIELDS = {1: 'title', 2: 'artist', 3: 'album', 4: 'year', 5: 'genre'}     # the columns edited (double-click)

    @staticmethod
    def _values(item, kind):        # (as they will be: the tags to write too)
        if kind == 'genres':
            return [genre.strip() for genre in shown(item, 'genre').split(';') if genre.strip()] or ['(no genre)']
        if kind == 'year':
            return [shown(item, 'year') or '(no year)']
        return [shown(item, 'artist') or '(no artist)']

    def _show_row(self, row, item):
        """A song's row: its fields as they will be, the ones changed (tags to write) in italics, the file's own value
        in their tooltip."""
        tags = item.get('tags') or {}
        for column, field in self.FIELDS.items():
            row.setText(column, shown(item, field))
            font = row.font(column)
            font.setItalic(field in tags)
            row.setFont(column, font)
            if field in tags:
                own = item.get(field) if field not in ('genre', 'year') else \
                    ('; '.join(item.get('genres') or []) if field == 'genre' else (str(item['year']) if item.get('year') else ''))
                row.setToolTip(column, f'Will be written (the file has: {own or "nothing"}); double-click: change it')
            else:
                row.setToolTip(column, 'Double-click: change it')
        row.setText(6, ', '.join(item['notes'] + (['memo'] if item.get('memo') else [])))

    def _fill(self):
        self._syncing = True
        folders = {}
        for index in self.songs:
            item = self.items[index]
            folder = os.path.dirname(item['rel']) or '(the top)'
            parent = folders.get(folder)
            if parent is None:
                parent = folders[folder] = QTreeWidgetItem(self.tree, [folder + '/'])
                parent.setFlags(parent.flags() | Qt.ItemFlag.ItemIsUserCheckable | Qt.ItemFlag.ItemIsAutoTristate)
                parent.setExpanded(True)
                font = parent.font(0)
                font.setBold(True)
                parent.setFont(0, font)
            row = QTreeWidgetItem(parent, [os.path.basename(item['rel'])] + [''] * 6)
            self._show_row(row, item)
            row.setData(0, self.INDEX, index)
            row.setFlags(row.flags() | Qt.ItemFlag.ItemIsUserCheckable | Qt.ItemFlag.ItemIsEditable)
            row.setCheckState(0, Qt.CheckState.Checked if item['checked'] else Qt.CheckState.Unchecked)
            row.setToolTip(0, item['file'])
            if item['notes']:
                row.setForeground(6, Qt.GlobalColor.red if not item['checked'] else Qt.GlobalColor.darkYellow)
        extras = [item for item in self.items if not item['song']]
        if extras:
            for item in extras:     # (shown under their folder, greyed: they go with its songs)
                folder = os.path.dirname(item['rel']) or '(the top)'
                if folder in folders:
                    row = QTreeWidgetItem(folders[folder], [os.path.basename(item['rel']), '', '', '', '', '',
                                                           'goes with the songs here'])
                    row.setForeground(0, self.palette().placeholderText())
                    row.setToolTip(0, item['file'])
        header = self.tree.header()
        header.setSectionResizeMode(QHeaderView.ResizeMode.Interactive)
        for column in range(len(self.COLUMNS)):
            self.tree.resizeColumnToContents(column)
            self.tree.setColumnWidth(column, min(self.tree.columnWidth(column), 320))
        if self.ignored:
            kinds = {}
            for file in self.ignored:
                kinds[os.path.splitext(file)[1].lower() or '(no extension)'] = kinds.get(
                    os.path.splitext(file)[1].lower() or '(no extension)', 0) + 1
            self.left_out.setText(f'Left out: {len(self.ignored)} file' + ('s' if len(self.ignored) != 1 else '') +
                                  ' (' + ', '.join(f'{count} {kind}' for kind, count in sorted(kinds.items())) +
                                  ') \u2014 not music, or nothing to go with')
            self.left_out.setToolTip('\n'.join(self.ignored[:200]) + ('\n...' if len(self.ignored) > 200 else ''))
        self._syncing = False
        self._refresh()

    def _rows(self):
        for top in range(self.tree.topLevelItemCount()):
            parent = self.tree.topLevelItem(top)
            for child in range(parent.childCount()):
                row = parent.child(child)
                if row.data(0, self.INDEX) is not None:
                    yield row

    def _set(self, indexes, state):
        for index in indexes:
            self.items[index]['checked'] = state
        self._syncing = True
        wanted = set(indexes)
        for row in self._rows():
            if row.data(0, self.INDEX) in wanted:
                row.setCheckState(0, Qt.CheckState.Checked if state else Qt.CheckState.Unchecked)
        self._syncing = False
        self._refresh()

    def _item_changed(self, row, column):
        if self._syncing:
            return
        if column in self.FIELDS and row.data(0, self.INDEX) is not None:
            return self._field_edited(row, column)
        if column != 0:
            return
        index = row.data(0, self.INDEX)
        if index is not None:
            self.items[index]['checked'] = row.checkState(0) == Qt.CheckState.Checked
            self._refresh()
        else:       # a folder: Qt ticks its songs (auto tristate), each one an itemChanged of its own
            pass

    def _field_edited(self, row, column):
        """A field typed in a row: written with the others (a tag to write), or none when it is the file's own again.
        A year: 4 digits, else back as it was."""
        item = self.items[row.data(0, self.INDEX)]
        field = self.FIELDS[column]
        text = row.text(column).strip()
        if field == 'genre':
            text = '; '.join(genre.strip() for genre in re.split(r'[;,]', text) if genre.strip())
        own = item.get(field) or '' if field not in ('genre', 'year') else \
            ('; '.join(item.get('genres') or []) if field == 'genre' else (str(item['year']) if item.get('year') else ''))
        tags = item.setdefault('tags', {})
        if field == 'year' and text and not re.fullmatch(r'\d{4}', text):
            pass        # (not a year: as it was)
        elif text == own:
            tags.pop(field, None)
        else:
            tags[field] = text
        self._syncing = True
        self._show_row(row, item)
        self._syncing = False
        self._refresh()

    def _category_changed(self, kind, entry):
        if self._syncing:
            return
        value = entry.data(self.INDEX)
        state = entry.checkState() == Qt.CheckState.Checked
        self._set([index for index in self.songs if value in self._values(self.items[index], kind)], state)

    def _refresh(self):
        """The lists' ticks (all, some, none of their songs ticked), the summary, the Add button, from the items."""
        self._syncing = True
        for kind, widget in self.lists.items():
            counts = {}
            for index in self.songs:
                for value in self._values(self.items[index], kind):
                    total, ticked = counts.get(value, (0, 0))
                    counts[value] = (total + 1, ticked + bool(self.items[index]['checked']))
            order = sorted(counts, key=(lambda v: (-counts[v][0], v.lower())) if kind != 'year' else (lambda v: v))
            if widget.count() != len(order):
                widget.clear()
                for value in order:
                    entry = QListWidgetItem()
                    entry.setData(self.INDEX, value)
                    entry.setFlags(entry.flags() | Qt.ItemFlag.ItemIsUserCheckable)
                    widget.addItem(entry)
            for row in range(widget.count()):
                entry = widget.item(row)
                total, ticked = counts[entry.data(self.INDEX)]
                entry.setText(f'{entry.data(self.INDEX)}  ({ticked}/{total})' if ticked != total else
                              f'{entry.data(self.INDEX)}  ({total})')
                entry.setCheckState(Qt.CheckState.Checked if ticked == total else
                                    Qt.CheckState.Unchecked if not ticked else Qt.CheckState.PartiallyChecked)
        self._syncing = False
        ticked = [self.items[index] for index in self.songs if self.items[index]['checked']]
        copied = chosen(self.items)
        going = {(file, relative) for file, relative, _ in copied}
        size = sum(item['size'] for item in self.items if (item['file'], item['rel']) in going)
        artists = {shown(item, 'artist') or '(no artist)' for item in ticked}
        genres = {genre for item in ticked for genre in self._values(item, 'genres') if genre != '(no genre)'}
        years = sorted({int(shown(item, 'year')) for item in ticked if shown(item, 'year').isdigit()})
        retagged = sum(1 for item in ticked if item.get('tags'))
        flagged = {}
        for index in self.songs:
            for note in self.items[index]['notes']:
                note = note.split(' (')[0] if not note.startswith('like ') else 'like a song of the library'
                flagged[note] = flagged.get(note, 0) + 1
        self.summary.setText(
            f'<b>{len(ticked)} of {len(self.songs)} songs</b> ticked, {len(copied) - len(ticked)} other files with them, '
            f'{_size(size)}: {len(artists)} artist' + ('s' if len(artists) != 1 else '') +
            f', {len(genres)} genre' + ('s' if len(genres) != 1 else '') +
            (f', {years[0]}' + (f'\u2013{years[-1]}' if years[-1] != years[0] else '') if years else '') +
            (f'; {retagged} to be tagged (<i>in italics</i>)' if retagged else '') +
            ('<br>To look at: ' + ', '.join(f'{count} {note}' for note, count in sorted(flagged.items())) if flagged else ''))
        self.add_button.setText(f'Add {len(ticked)} song' + ('s' if len(ticked) != 1 else ''))
        self.add_button.setEnabled(bool(ticked))
