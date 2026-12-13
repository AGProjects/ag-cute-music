"""Edit the tags of songs (the library's context menu, "Edit metadata..."): year, artist, album and genre, for one song or
all those of an album (or any selection). A field the songs disagree on shows "Multiple values" and is left as it
is unless typed in; a field emptied removes the tag. Several genres: separated by ";"."""


from PyQt6.QtCore import Qt, pyqtSignal
from PyQt6.QtWidgets import QCompleter, QDialog, QDialogButtonBox, QFormLayout, QLabel, QLineEdit, QMessageBox, QVBoxLayout

from cutemusic.library import split_genres as _genres, write_tags
from cutemusic.util import log


__all__ = ['TagEditor', 'write_tags']


FIELDS = (('year', 'Year'), ('artist', 'Artist'), ('album', 'Album'), ('genre', 'Genre'))
MULTIPLE = 'Multiple values'


def _value(track, field):
    if field == 'genre':
        return '; '.join(track.get('genres') or [])
    value = track.get(field) or ''
    return str(value) if value else ''


class TagEditor(QDialog):
    """edited(tracks, changes): written (in the tracks' files; the tracks themselves updated too)."""

    edited = pyqtSignal(list, dict)

    def __init__(self, tracks, title, parent=None, genres=()):
        super().__init__(parent)
        self.tracks = tracks
        self.setWindowTitle('Edit metadata')
        layout = QVBoxLayout(self)
        count = f'{len(tracks)} song' + ('s' if len(tracks) != 1 else '')
        heading = QLabel(f'<b>{title}</b><br>{count}' if len(tracks) != 1 else f'<b>{title}</b>')
        heading.setWordWrap(True)
        layout.addWidget(heading)
        form = QFormLayout()
        self.edits, self.original = {}, {}
        for field, label in FIELDS:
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
        errors = []
        for track in self.tracks:
            error = write_tags(track.path, changes)
            if error:
                errors.append(f'{track.path}: {error}')
                continue
            for field, text in changes.items():
                if field == 'year':
                    track['year'] = int(text) if text else 0
                elif field == 'genre':
                    track['genres'] = _genres(text)
                else:
                    if field == 'artist' and track.get('albumartist') == track.get('artist'):
                        track['albumartist'] = text
                    track[field] = text
        for error in errors:
            log.warning(f'[tags] {error}')
        written = [track for track in self.tracks if not any(e.startswith(track.path + ':') for e in errors)]
        if written:
            self.edited.emit(written, changes)
        if errors:
            QMessageBox.warning(self, 'Edit metadata', f'{len(errors)} of {len(self.tracks)} files not written:\n\n' +
                                '\n'.join(errors[:10]) + ('\n...' if len(errors) > 10 else ''))
        self.accept()
