"""The markers of what plays (a recording's MARKs, any file's chapters: recorder.read_markers) on the play bar's
position slider: a small amber tick on the groove for each, its name and time as the tip; a click on a tick jumps
there, a right-click renames, notes or deletes it (written back into the file). Under the line a dim lane: a click
there adds one at that time (M: where it plays; the groove's right-click menu: named first). [ and ] jump to the previous and the next one (window.py)."""

from PyQt6.QtCore import QPointF, QRectF, Qt, pyqtSignal
from PyQt6.QtGui import QColor, QPainter, QPainterPath
from PyQt6.QtWidgets import (QDialog, QDialogButtonBox, QFormLayout, QLabel, QLineEdit, QMenu, QPlainTextEdit, QSlider,
                             QStyle, QStyleOptionSlider, QToolTip, QVBoxLayout)


__all__ = ['MarkerSlider', 'MarkerDialog', 'format_time']


def format_time(seconds):
    seconds = int(seconds)
    return f'{seconds // 3600}:{seconds // 60 % 60:02d}:{seconds % 60:02d}' if seconds >= 3600 else f'{seconds // 60}:{seconds % 60:02d}'


class MarkerDialog(QDialog):
    """A marker's title and note (several lines, shown as lyrics are when it plays there), at its time: new (Add) or
    as it is (Save). values(): (name, note)."""

    def __init__(self, seconds, name='', note='', title=None, new=True, parent=None):
        super().__init__(parent)
        self.setWindowTitle(('Add marker' if new else 'Edit marker') + (f' \u2014 {title}' if title else ''))
        layout = QVBoxLayout(self)
        layout.addWidget(QLabel(f'At <b>{format_time(seconds)}</b>'))
        form = QFormLayout()
        self.name = QLineEdit(name)
        self.name.selectAll()
        form.addRow('Title:', self.name)
        self.note = QPlainTextEdit(note)
        self.note.setPlaceholderText('A note at this time (optional): shown as lyrics are, when it plays there')
        self.note.setMinimumSize(360, 120)
        form.addRow('Note:', self.note)
        layout.addLayout(form)
        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Cancel)
        self.ok = buttons.addButton('Add' if new else 'Save', QDialogButtonBox.ButtonRole.AcceptRole)
        self.ok.setDefault(True)
        buttons.accepted.connect(self.accept)
        buttons.rejected.connect(self.reject)
        self.name.textChanged.connect(lambda text: self.ok.setEnabled(bool(text.strip())))
        layout.addWidget(buttons)
        self.name.setFocus()

    def values(self):
        return self.name.text().strip(), self.note.toPlainText().strip()


class MarkerSlider(QSlider):
    """A horizontal QSlider in seconds with markers ([(seconds, name, note)]) drawn on it. marker_clicked(index): a tick
    clicked (jump there); marker_rename(index): Rename... chosen in a tick's menu."""

    marker_clicked = pyqtSignal(int)
    marker_rename = pyqtSignal(int)
    marker_delete = pyqtSignal(int)
    marker_note = pyqtSignal(int)           # (index): Note..., its note written
    marker_add = pyqtSignal(float)          # (seconds): Add marker here, on the groove's menu (its name asked)
    marker_place = pyqtSignal(float)        # (seconds): a click in the lane under the line: a marker there (asked)

    REACH = 5       # px either side of a tick that is still the tick

    def __init__(self, parent=None):
        super().__init__(Qt.Orientation.Horizontal, parent)
        self.markers = []
        self.setMouseTracking(True)

    def set_markers(self, markers):
        from cutemusic.chapters import normalized
        self.markers = normalized(markers)
        self.update()

    def _groove(self):
        option = QStyleOptionSlider()
        self.initStyleOption(option)
        groove = self.style().subControlRect(QStyle.ComplexControl.CC_Slider, option, QStyle.SubControl.SC_SliderGroove, self)
        handle = self.style().subControlRect(QStyle.ComplexControl.CC_Slider, option, QStyle.SubControl.SC_SliderHandle, self)
        return groove, handle

    def _x(self, seconds):
        """Where seconds is on the groove (the handle's centre would be there)."""
        groove, handle = self._groove()
        span = groove.width() - handle.width()
        position = QStyle.sliderPositionFromValue(self.minimum(), self.maximum(), int(seconds), span)
        return groove.left() + handle.width() / 2 + position

    def _marker_at(self, x):
        if self.maximum() <= self.minimum():
            return None
        near = [(abs(self._x(marker[0]) - x), index) for index, marker in enumerate(self.markers)]
        near = [item for item in near if item[0] <= self.REACH]
        return min(near)[1] if near else None

    def _lane(self):
        """The markers' lane: under the line, the groove's width (a click there: a marker at that time)."""
        groove, handle = self._groove()
        middle = groove.center().y()
        top = middle + 9.0      # always under the line (room above it: the line's own clicks); the window gives
                                # the slider the height for it (window.set_marker_bar)
        return QRectF(groove.left() + handle.width() / 2 - 6, top, groove.width() - handle.width() + 12, 5.0)

    lane_shown = True       # the markers' line under the play line (View -> Marker bar); else small ticks on it

    def _in_lane(self, position):       # (a few pixels around the thin lane still count)
        return self.lane_shown and self.maximum() > self.minimum() and \
            self._lane().adjusted(0, -4, 0, 3).contains(position)

    def set_lane_shown(self, shown):
        self.lane_shown = bool(shown)
        self.update()

    def paintEvent(self, event):
        super().paintEvent(event)
        if self.maximum() <= self.minimum():
            return
        groove, handle = self._groove()
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.setPen(Qt.PenStyle.NoPen)
        if not self.lane_shown:         # no markers' line: each marker a small triangle under the play line,
            painter.setBrush(QColor('#ffb347'))     # pointing up at it (as on the markers' line)
            middle = groove.center().y()
            size = max(5.0, min(7.0, (self.height() - middle - 3.0) / 1.2))
            for seconds, name, note in self.markers:
                if self.minimum() <= seconds <= self.maximum():
                    x = self._x(seconds)
                    tick = QPainterPath()
                    tick.moveTo(QPointF(x - size / 2, middle + 3.0 + size))
                    tick.lineTo(QPointF(x + size / 2, middle + 3.0 + size))
                    tick.lineTo(QPointF(x, middle + 3.0))
                    tick.closeSubpath()
                    painter.drawPath(tick)
            painter.end()
            return
        lane = self._lane()             # a dim thin line: where a click puts a marker
        lane_color = self.palette().color(self.palette().ColorRole.WindowText)
        lane_color.setAlpha(60)
        painter.fillRect(QRectF(lane.left(), lane.bottom() - 1.0, lane.width(), 1.0), lane_color)
        if not self.markers:
            painter.end()
            return
        painter.setBrush(QColor('#ffb347'))
        middle = groove.center().y()
        size = 8.0
        below = lane.bottom()           # the triangles stand on the markers' line, pointing up at the play line
        for seconds, name, note in self.markers:
            if not self.minimum() <= seconds <= self.maximum():
                continue
            x = self._x(seconds)
            tick = QPainterPath()       # a triangle under the line pointing up at it, and a line across it
            tick.moveTo(QPointF(x - size / 2, below))
            tick.lineTo(QPointF(x + size / 2, below))
            tick.lineTo(QPointF(x, below - size))
            tick.closeSubpath()
            painter.drawPath(tick)
            painter.drawRect(QRectF(x - 0.75, middle - size * 0.5, 1.5, size))
            if note:                    # a note: a dot over the line too
                painter.drawEllipse(QPointF(x, middle - size * 0.5 - 2.5), 2.0, 2.0)
        painter.end()

    def mouseMoveEvent(self, event):
        index = self._marker_at(event.position().x()) if not self.isSliderDown() else None
        if index is not None:
            seconds, name, note = self.markers[index]
            QToolTip.showText(event.globalPosition().toPoint(), f'{name}, {format_time(seconds)}' +
                              (f'\n\n{note}' if note else ''), self)
            self.setCursor(Qt.CursorShape.PointingHandCursor)
        elif not self.isSliderDown() and self._in_lane(event.position()):
            QToolTip.showText(event.globalPosition().toPoint(),
                              f'Click: a marker at {format_time(self._seconds(event.position().x()))}', self)
            self.setCursor(Qt.CursorShape.CrossCursor)
        else:
            QToolTip.hideText()
            self.unsetCursor()
        super().mouseMoveEvent(event)

    def mousePressEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton:
            index = self._marker_at(event.position().x())
            if index is not None:
                self.marker_clicked.emit(index)
                event.accept()
                return
            if self._in_lane(event.position()):     # the lane under the line: a marker there (not a seek)
                self.marker_place.emit(self._seconds(event.position().x()))
                event.accept()
                return
        super().mousePressEvent(event)

    def _seconds(self, x):
        """The time at x on the groove (the inverse of _x)."""
        groove, handle = self._groove()
        span = groove.width() - handle.width()
        return float(QStyle.sliderValueFromPosition(self.minimum(), self.maximum(),
                                                    int(x - groove.left() - handle.width() / 2), max(span, 1)))

    def contextMenuEvent(self, event):
        if self.maximum() <= self.minimum():
            return super().contextMenuEvent(event)
        index = self._marker_at(event.pos().x())
        menu = QMenu(self)
        if index is None:
            seconds = self._seconds(event.pos().x())
            menu.addAction(f'Add marker at {format_time(seconds)}', lambda: self.marker_add.emit(seconds))
        else:
            seconds, name, note = self.markers[index]
            menu.addAction(f'{name}, {format_time(seconds)}').setEnabled(False)
            menu.addAction('Edit title and note...', lambda: self.marker_rename.emit(index))
            menu.addAction('Delete', lambda: self.marker_delete.emit(index))
        menu.exec(event.globalPos())
