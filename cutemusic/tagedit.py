"""Edit the tags of songs (the library's context menu, "Edit metadata..."): title, artist, album artist, album, genre,
year, track and disc number, for one song or all those of an album (or any selection; the title and the track number
for one song only). A field the songs disagree on shows "Multiple values" and is left as it is unless typed in; a
field emptied removes the tag. Several genres: separated by ";". This computer's songs written here; another
computer's (a library on the LAN that gave this one write rights) sent to it (writer: sharing.post /tags)."""


from PyQt6.QtCore import Qt, pyqtSignal
from PyQt6.QtWidgets import QCompleter, QDialog, QDialogButtonBox, QFormLayout, QLabel, QLineEdit, QMessageBox, QVBoxLayout

from cutemusic.library import split_genres as _genres, write_tags
from cutemusic.util import log


__all__ = ['TagEditor', 'write_tags']


FIELDS = (('title', 'Title'), ('artist', 'Artist'), ('albumartist', 'Album artist'), ('album', 'Album'), ('genre', 'Genre'),
          ('year', 'Year'), ('track', 'Track'), ('disc', 'Disc'))
SINGLE = ('title', 'track')         # one song's own: not offered for several
NUMBERS = ('year', 'track', 'disc')
MULTIPLE = 'Multiple values'


def _value(track, field):
    if field == 'genre':
        return '; '.join(track.get('genres') or [])
    value = track.get(field) or ''
    return str(value) if value else ''


class TagEditor(QDialog):
    """edited(tracks, changes): written (in the tracks' files; the tracks themselves updated too)."""

    edited = pyqtSignal(list, dict)

    def __init__(self, tracks, title, parent=None, genres=(), writer=None):
        """writer(track, changes): None, or why not (another computer's songs: sent to it); default: the file here."""
        super().__init__(parent)
        self.tracks = tracks
        self.writer = writer or (lambda track, changes: write_tags(track.path, changes))
        self.setWindowTitle('Edit metadata')
        layout = QVBoxLayout(self)
        count = f'{len(tracks)} song' + ('s' if len(tracks) != 1 else '')
        if len(tracks) != 1:
            heading = QLabel(f'<b>{title}</b><br>{count}')
            heading.setWordWrap(True)
            layout.addWidget(heading)
        else:                       # its name in the browser and its file (the tags are not its name), selectable:
            track = tracks[0]       # another computer's, its path there (sharing.fetch_library served_path) or as told
            remote = track.get('remote')
            about = QFormLayout()
            for label, text in (('Shown as:', title),
                                ('File:', track.get('served_path') or track.get('rel') if remote else track.path)):
                value = QLabel(text)
                value.setWordWrap(True)
                value.setTextFormat(Qt.TextFormat.PlainText)
                value.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
                if label == 'File:' and remote:
                    value.setToolTip(f'On {remote}')
                about.addRow(label, value)
            layout.addLayout(about)
        form = QFormLayout()
        self.edits, self.original = {}, {}
        for field, label in FIELDS:
            if field in SINGLE and len(tracks) != 1:
                continue
            values = {_value(track, field) for track in tracks}
            edit = QLineEdit()
            if len(values) == 1:
                edit.setText(values.pop())
                self.original[field] = edit.text()
            else:
                edit.setPlaceholderText(MULTIPLE)
                self.original[field] = None         # untouched: kept as each file has it
            if field == 'year':
                edit.setMaxLength(4)
            elif field in NUMBERS:
                edit.setMaxLength(3)
            if field == 'genre' and genres:       # the library's, offered as typed
                completer = QCompleter(sorted(genres, key=str.lower), edit)
                completer.setCaseSensitivity(Qt.CaseSensitivity.CaseInsensitive)
                edit.setCompleter(completer)
                edit.setToolTip('Several: separated by ";"')
            self.edits[field] = edit
            form.addRow(label, edit)
        layout.addLayout(form)
        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Save | QDialogButtonBox.StandardButton.Cancel)
        buttons.accepted.connect(self._save)
        buttons.rejected.connect(self.reject)
        layout.addWidget(buttons)
        self.setMinimumWidth(420)

    def _changes(self):
        changes = {}
        for field, edit in self.edits.items():
            text = edit.text().strip()
            original = self.original[field]
            if original is None and not text:
                continue
            if field == 'genre':
                text = '; '.join(_genres(text))
            if text != (original or ''):
                changes[field] = text
        return changes

    def _save(self):
        changes = self._changes()
        if not changes:
            self.reject()
            return
        year = changes.get('year')
        if year and not (year.isdigit() and len(year) == 4):
            QMessageBox.warning(self, 'Edit metadata', 'The year: four digits (1970, say).')
            return
        for field in ('track', 'disc'):
            if changes.get(field) and not changes[field].isdigit():
                QMessageBox.warning(self, 'Edit metadata', f'The {field} number: digits only.')
                return
        errors = []
        for track in self.tracks:
            error = self.writer(track, changes)
            if error:
                errors.append(f'{track.get("rel") or track.path}: {error}')
                continue
            for field, text in changes.items():
                if field in NUMBERS:
                    track[field] = int(text) if text else 0
                elif field == 'genre':
                    track['genres'] = _genres(text)
                else:
                    if field == 'artist' and 'albumartist' not in changes and track.get('albumartist') == track.get('artist'):
                        track['albumartist'] = text
                    track[field] = text
        for error in errors:
            log.warning(f'[tags] {error}')
        written = [track for track in self.tracks if not any(e.startswith((track.get('rel') or track.path) + ':') for e in errors)]
        if written:
            self.edited.emit(written, changes)
        if errors:
            QMessageBox.warning(self, 'Edit metadata', f'{len(errors)} of {len(self.tracks)} files not written:\n\n' +
                                '\n'.join(errors[:10]) + ('\n...' if len(errors) > 10 else ''))
        self.accept()
