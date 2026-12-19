"""The right side: the cover, the lyrics, the VU meter and the amplifier (amp.py), one at a time, in turn by hand or every few seconds."""

import html
import math
import os
import sys
import time

from collections import OrderedDict

from PyQt6.QtCore import QPointF, QRect, QRectF, QSize, Qt, QTimer, pyqtSignal
from PyQt6.QtGui import (QBrush, QColor, QFont, QImage, QImageReader, QLinearGradient, QPainter, QPalette, QPen,
                         QResizeEvent, QTextCursor)
from PyQt6.QtWidgets import (QApplication, QButtonGroup, QHBoxLayout, QLabel, QPushButton, QStackedWidget, QTextBrowser,
                             QToolButton, QVBoxLayout, QWidget)

from cutemusic.util import on_screen
from cutemusic import util
from cutemusic.library import file_details, parse_lrc, read_artist_image, read_cover, read_lyrics
from cutemusic.icons import set_line_icon
from cutemusic.style import make_segmented
from cutemusic.vufaces import AnalogFaces


__all__ = ['VisualPane']


PAGES = [('cover', 'Cover'), ('lyrics', 'Lyrics'), ('vu', 'VU meter'), ('amp', 'Amplifier'), ('mixer', 'Mixer')]     # (the lava lamp: a VU meter style)
BACKGROUND = QColor('#101318')
partial_lyrics = None       # (track): what is written so far of a song being transcribed, or None (the window's)


def _lyrics_of(track, markers=True):
    """(its lyrics, whether they are a transcript still being written)."""
    text = partial_lyrics(track) if partial_lyrics is not None else None
    return (text, True) if text else (read_lyrics(track, markers=markers), False)


TEXT = QColor('#e8eaf0')
DIM = QColor('#8a90a0')


class CoverView(QWidget):
    """The album cover (else the artist's picture), as large as fits, with the title, artist and album under it
    (captions; the docked column has them elsewhere)."""

    def __init__(self, parent=None, captions=True):
        super().__init__(parent)
        self.image = None
        self.lines = []
        self.disc = ('', '')        # the artist and the album: written on the disc drawn when there is no cover
        self.captions = captions
        self.margin = 24 if captions else 10
        self.setMinimumSize(200, 200)

    def show_track(self, track, lines=None):
        """track's cover and captions (title, artist, album); lines: other captions (an album or artist selected)."""
        self.image = None
        if track is not None:
            data, path = read_cover(track)
            path = path or (None if data else read_artist_image(track))
            image = QImage()
            if data:
                image.loadFromData(data)
            elif path:
                image.load(path)
            self.image = image if not image.isNull() else None
            album = track.get('album') or ''
            if track.get('year'):
                album += f' ({track["year"]})'
            self.lines = list(lines) if lines else [track.display_title, track.get('artist') or track.album_artist, album]
            self.disc = (track.get('artist') or track.album_artist or '', track.get('album') or '')
        else:
            self.lines = []
            self.disc = ('', '')
        self.update()

    def paintEvent(self, event):
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.SmoothPixmapTransform)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.fillRect(self.rect(), BACKGROUND)
        font = QFont(self.font())
        line = font.pointSizeF() * 2.2
        text_height = int(line * 3.4) if self.lines and self.captions else 0
        margin = self.margin
        area = QRectF(self.rect()).adjusted(margin, margin, -margin, -margin - text_height)
        side = max(0.0, min(area.width(), area.height()))
        square = QRectF(area.center().x() - side / 2, area.top() + (area.height() - side) / 2, side, side)
        if self.image is not None:
            size = self.image.size().scaled(int(side), int(side), Qt.AspectRatioMode.KeepAspectRatio)
            target = QRectF(square.center().x() - size.width() / 2, square.center().y() - size.height() / 2, size.width(), size.height())
            painter.drawImage(target, self.image)
        elif self.lines:
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor('#1c2029'))
            painter.drawRoundedRect(square, 12, 12)
            painter.setBrush(QColor('#06070a'))
            painter.drawEllipse(square.center(), side * 0.36, side * 0.36)
            painter.setBrush(QColor('#e2683c'))
            painter.drawEllipse(square.center(), side * 0.12, side * 0.12)
            self._paint_disc_text(painter, square.center(), side)
        if not self.lines:
            painter.setPen(DIM)
            painter.drawText(self.rect(), Qt.AlignmentFlag.AlignCenter, 'Nothing playing')
            return
        if not self.captions:
            return
        top = square.bottom() + 12
        for index, text in enumerate(self.lines):
            font.setBold(index == 0)
            font.setPointSizeF(self.font().pointSizeF() * (1.4 if index == 0 else 1.05))
            painter.setFont(font)
            painter.setPen(TEXT if index == 0 else DIM)
            rect = QRectF(12, top, self.width() - 24, line)
            painter.drawText(rect, Qt.AlignmentFlag.AlignHCenter | Qt.AlignmentFlag.AlignVCenter,
                             painter.fontMetrics().elidedText(text, Qt.TextElideMode.ElideRight, int(rect.width())))
            top += line


    def _paint_disc_text(self, painter, centre, side):
        """The artist and, under it, the album, on the disc below its label: each line as wide as the disc lets it."""
        radius = side * 0.36
        font = QFont(self.font())
        for text, offset, size, bold, color in ((self.disc[0], 0.170, 0.050, True, TEXT),
                                                (self.disc[1], 0.240, 0.042, False, DIM)):
            if not text:
                continue
            font.setPixelSize(max(7, int(side * size)))
            font.setBold(bold)
            painter.setFont(font)
            painter.setPen(color)
            y = centre.y() + side * offset
            height = painter.fontMetrics().height()
            dy = max(abs(y - height / 2 - centre.y()), abs(y + height / 2 - centre.y()))
            width = 2 * math.sqrt(max(0.0, radius ** 2 - dy ** 2)) - side * 0.04
            if width < 20:
                continue
            rect = QRectF(centre.x() - width / 2, y - height / 2, width, height)
            painter.drawText(rect, Qt.AlignmentFlag.AlignCenter,
                             painter.fontMetrics().elidedText(text, Qt.TextElideMode.ElideRight, int(width)))


def file_info(path):
    """The file's technical data, one line: codec, sample rate and bit depth, channels, bit rate, size; '' when it
    cannot be read (no mutagen, not a file)."""
    details = file_details(path)
    if details is None:
        return ''
    parts = [details['codec']]
    if details['rate']:
        parts.append(('%g kHz' % (details['rate'] / 1000)) + (f" / {details['bits']}-bit" if details['bits'] else ''))
    if details['channels']:
        parts.append({1: 'mono', 2: 'stereo'}.get(details['channels'], f"{details['channels']} channels"))
    if details['bitrate']:
        parts.append(f"{round(details['bitrate'] / 1000)} kbit/s")
    if details['size']:
        parts.append(_size(details['size']))
    return ' \u00b7 '.join(parts)


def _size(size):
    return f'{size / 1e6:.1f} MB' if size >= 1e6 else f'{max(1, round(size / 1e3))} KB'


def themed():
    """(background, text, dim text) of the amplifier's surroundings, the VU meter and the lyrics: the theme's window with a
    light theme, with a dark one as the other views. (The application's palette: the widgets' is changed while the mouse rests in full screen, window.py.)"""
    background = QApplication.palette().color(QPalette.ColorRole.Window)
    return (BACKGROUND, TEXT, DIM) if background.lightness() < 128 else (background, QColor('#1d2027'), QColor('#666c7a'))


def accent(background):
    """The orange of the links, the line said, the markers: darker on a light background, to be read there."""
    return '#ffb347' if background.lightness() < 128 else '#b25a00'


class SongInfo(QLabel):
    """Under every page (cover, lyrics, VU meter, amplifier, mixer): the song's technical data (file_info), small.
    Shown or not (the amplifier's menu: Show file info; ui.conf visuals/file_info, on at first): its line's room
    kept either way, and with no song, so the pages above it (the amplifier) never move."""

    _labels = []

    @staticmethod
    def enabled():
        return util.settings().value('visuals/file_info', True, type=bool)

    @classmethod
    def set_enabled(cls, on):
        util.settings().setValue('visuals/file_info', bool(on))
        for label in cls._labels:
            label._apply()

    def __init__(self, parent=None):
        super().__init__(parent)
        SongInfo._labels.append(self)
        self.destroyed.connect(lambda: SongInfo._labels.remove(self) if self in SongInfo._labels else None)
        self.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.set_colors(BACKGROUND, DIM)
        font = self.font()
        font.setPointSizeF(font.pointSizeF() * 0.8)
        self.setFont(font)
        self.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        self.setFixedHeight(self.fontMetrics().height() + 8)        # (the padding: 3 + 5)
        self.info, self.path = '', ''

    def set_colors(self, background, color):
        self.setStyleSheet(f'QLabel {{ background: {background.name()}; color: {color.name()}; padding: 3px 8px 5px 8px; }}')

    def show_track(self, track):
        self.path = (track.get('path') if track is not None else None) or ''
        self.info = file_info(self.path) if self.path else ''
        self._apply()

    def _apply(self):
        on = self.enabled()
        self.setText(self.info if on else '')
        self.setToolTip(self.path if on else '')


class SlideImage(QWidget):
    """One slide, fitted to its room (its shape kept), centred; the wheel steps (wheel: -1 back, +1 on). A few images
    kept read, a few scaled."""

    wheel = pyqtSignal(int)
    background = BACKGROUND

    def __init__(self, parent=None):
        super().__init__(parent)
        self.path = None
        self._read = OrderedDict()
        self._scaled = OrderedDict()
        self._turned = 0
        self.lit = False            # the keys on the slides: a frame around them
        self.setMinimumHeight(60)

    def set_path(self, path):
        if path != self.path:
            self.path = path
            self.update()

    @staticmethod
    def _keep(cache, key, value, size):
        cache[key] = value
        while len(cache) > size:
            cache.popitem(last=False)

    def _image(self, width, height):
        key = (self.path, width, height)
        if key in self._scaled:
            self._scaled.move_to_end(key)
            return self._scaled[key]
        image = self._read.get(self.path)
        if image is None:
            reader = QImageReader(self.path)
            reader.setAutoTransform(True)
            image = reader.read()
            self._keep(self._read, self.path, image, 12)
        if not image.isNull():
            image = image.scaled(width, height, Qt.AspectRatioMode.KeepAspectRatio,
                                 Qt.TransformationMode.SmoothTransformation)
        self._keep(self._scaled, key, image, 24)
        return image

    def paintEvent(self, event):
        painter = QPainter(self)
        painter.fillRect(self.rect(), self.background)
        if self.path:
            image = self._image(max(1, self.width()), max(1, self.height()))
            if not image.isNull():
                painter.drawImage((self.width() - image.width()) // 2, (self.height() - image.height()) // 2, image)
        if self.lit:
            painter.setPen(QPen(QColor('#ffb347'), 2))
            painter.drawRoundedRect(QRectF(self.rect()).adjusted(1, 1, -1, -1), 6, 6)
        painter.end()

    def wheelEvent(self, event):
        self._turned += event.angleDelta().y()
        while abs(self._turned) >= 120:         # (a trackpad's many small turns: one step a notch)
            step = -1 if self._turned > 0 else 1
            self._turned += 120 * step
            self.wheel.emit(step)
        event.accept()


class SlideViewer(QWidget):
    """A memo's slides beside its transcript (LyricsView, at its right). Each folder dropped is a set of slides per
    sub-folder ("A/B/C", the dropped folder's name first): listed on top, the one picked shown below one slide at a
    time, a slider to go through them, ▶ to play them at the delay set (ui.conf visuals/slides_delay, s); ✕: that
    set removed. Follow: the set of the part said shown as the memo plays (off: browsed by hand, the song going on).
    Tab goes round the transcript, the list of sets and the slide (Shift+Tab back), a click too; the one with the
    keys framed. On either: Up / Down the previous or next folder, Left / Right (the wheel too) the previous or next
    image in it; Return plays from the folder's line (Left / Right: window._arrow)."""

    changed = pyqtSignal()          # the set shown changed (its line marked in the transcript)
    played = pyqtSignal(float)      # a set double-clicked: played from its line
    remove = pyqtSignal(str, float)     # a set removed: its group and time

    def __init__(self, parent=None):
        super().__init__(parent)
        from PyQt6.QtWidgets import QDoubleSpinBox, QListWidget, QSlider
        self.slides = []
        self.decks = []             # [(group, seconds, [slide indices])]: the sets, in order
        self.deck = -1
        self.index = 0              # in the set
        self.following = True
        self.seconds = 0.0
        self.tools = []
        layout = QVBoxLayout(self)
        layout.setContentsMargins(10, 8, 6, 6)
        layout.setSpacing(6)
        self.list = QListWidget()
        self.list.setFocusPolicy(Qt.FocusPolicy.StrongFocus)
        self.list.installEventFilter(self)
        self.list.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.list.currentRowChanged.connect(lambda row: self.display(row, 0, by_hand=True) if row != self.deck else None)
        self.list.itemDoubleClicked.connect(lambda item: self.played.emit(self.decks[self.list.row(item)][1]))
        self.image = SlideImage()
        self.image.wheel.connect(lambda step: self.arrow(step))
        controls = QHBoxLayout()
        controls.setSpacing(6)

        def button(text, tip, slot, checkable=False):
            widget = QToolButton()
            widget.setText(text)
            widget.setToolTip(tip)
            widget.setAutoRaise(True)
            widget.setCheckable(checkable)
            widget.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            widget.setCursor(Qt.CursorShape.PointingHandCursor)
            self.tools.append(widget)
            widget.clicked.connect(slot)
            controls.addWidget(widget)
            return widget
        self.play_button = button('\u25b6', 'Play the slides, one every delay (again: stop)', self.toggle_play)
        self.slider = QSlider(Qt.Orientation.Horizontal)
        self.slider.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.slider.valueChanged.connect(lambda value: self.display(self.deck, value, by_hand=True)
                                         if value != self.index else None)
        controls.addWidget(self.slider, 1)
        self.count = QLabel()
        controls.addWidget(self.count)
        self.delay = QDoubleSpinBox()
        self.delay.setFocusPolicy(Qt.FocusPolicy.ClickFocus)
        self.delay.setRange(0.1, 30.0)
        self.delay.setSingleStep(0.5)
        self.delay.setDecimals(1)
        self.delay.setSuffix(' s')
        self.delay.setToolTip('The delay between two slides played')
        self.delay.setValue(util.settings().value('visuals/slides_delay', 1.0, type=float))
        self.delay.valueChanged.connect(self._delay_changed)
        controls.addWidget(self.delay)
        self.follow_button = button('\u27f2 Follow', 'The set of the part said shown as the memo plays',
                                    lambda checked: self.set_following(checked), checkable=True)
        self.follow_button.setChecked(True)
        button('\u2715', 'Remove this set of slides from the transcript (not your originals)',
               lambda: self.remove.emit(self.decks[self.deck][0], self.decks[self.deck][1]) if self.deck >= 0 else None)
        layout.addWidget(self.list)
        layout.addWidget(self.image, 1)
        layout.addLayout(controls)
        self.timer = QTimer(self)
        self.timer.timeout.connect(self._advance)
        self.setAcceptDrops(True)
        self.setFocusPolicy(Qt.FocusPolicy.ClickFocus)      # (a click on the image or the list: the keys here)
        self.set_colors(BACKGROUND, TEXT, DIM)

    def set_colors(self, background, text, dim):
        self.colors = background, text, dim
        orange = accent(background)
        self.setStyleSheet(f'background: {background.name()}; color: {text.name()};')
        for widget in self.tools:
            widget.setStyleSheet(f'QToolButton {{ color: {orange}; border: none; padding: 2px 5px; }}'
                                 f'QToolButton:checked {{ color: {BACKGROUND.name()}; background: #ffb347; '
                                 'border-radius: 8px; }')
        self.count.setStyleSheet(f'color: {dim.name()};')
        self.image.background = background
        self._light()

    def _lit(self, on):
        background, text, dim = self.colors
        orange = accent(background)
        border = orange if on else (dim.darker(180) if background.lightness() < 128 else dim.lighter(160)).name()
        self.list.setStyleSheet(f'QListWidget {{ border: 1px solid {border}; '
                                'border-radius: 6px; }'
                                f'QListWidget::item {{ color: {dim.name()}; padding: 2px 6px; }}'
                                f'QListWidget::item:selected {{ color: {orange}; background: transparent; '
                                'font-weight: bold; }')

    def _light(self):
        self._lit(self.list.hasFocus())
        self.image.lit = self.hasFocus()
        self.image.update()

    def focusInEvent(self, event):
        self._light()
        super().focusInEvent(event)

    def focusOutEvent(self, event):
        self._light()
        super().focusOutEvent(event)

    def keys(self):
        """Where the keys are: 'list' (the sets), 'slide', or None (elsewhere: the transcript...)."""
        return 'list' if self.list.hasFocus() else 'slide' if self.hasFocus() else None

    def eventFilter(self, watched, event):
        from PyQt6.QtCore import QEvent
        if watched is self.list:
            if event.type() in (QEvent.Type.FocusIn, QEvent.Type.FocusOut):
                QTimer.singleShot(0, self._light)
            elif event.type() == QEvent.Type.KeyPress:
                key = event.key()
                if key == Qt.Key.Key_Tab and not event.modifiers() & Qt.KeyboardModifier.ShiftModifier:
                    self.setFocus(Qt.FocusReason.TabFocusReason)        # Tab: on to the slide
                    return True
                if key == Qt.Key.Key_Backtab or key == Qt.Key.Key_Tab:
                    self.parent().setFocus(Qt.FocusReason.BacktabFocusReason)      # Shift+Tab: the transcript
                    return True
                if key in (Qt.Key.Key_Return, Qt.Key.Key_Enter) and self.current_seconds() is not None:
                    self.played.emit(self.current_seconds())
                    return True
        return super().eventFilter(watched, event)

    def keyPressEvent(self, event):
        key = event.key()
        if key in (Qt.Key.Key_Up, Qt.Key.Key_Down):         # the previous or next folder
            self.step_deck(1 if key == Qt.Key.Key_Down else -1)
        elif key in (Qt.Key.Key_Left, Qt.Key.Key_Right):    # (window._arrow takes them first: arrow)
            self.arrow(1 if key == Qt.Key.Key_Right else -1)
        elif key in (Qt.Key.Key_Return, Qt.Key.Key_Enter) and self.current_seconds() is not None:
            self.played.emit(self.current_seconds())
        else:
            super().keyPressEvent(event)

    def focusNextPrevChild(self, next):
        if next:        # Tab: on to the transcript; Shift+Tab: back to the list
            self.parent().setFocus(Qt.FocusReason.TabFocusReason)
        else:
            self.list.setFocus(Qt.FocusReason.BacktabFocusReason)
        return True

    def arrow(self, step):
        """Left (-1) / Right (+1): the previous or next image in the folder shown (none past its ends)."""
        if self.deck >= 0 and 0 <= self.index + step < len(self.decks[self.deck][2]):
            self.display(self.deck, self.index + step, by_hand=True)

    def set_slides(self, slides):
        shown = self.decks[self.deck][:2] if 0 <= self.deck < len(self.decks) else None
        self.slides = slides
        self.decks = []
        for index, slide in enumerate(slides):
            if self.decks and self.decks[-1][:2] == (slide['group'], slide['t']):
                self.decks[-1][2].append(index)
            else:
                self.decks.append((slide['group'], slide['t'], [index]))
        self.list.blockSignals(True)
        self.list.clear()
        from cutemusic.markers import format_time
        for group, seconds, members in self.decks:     # (only the folders: their slides shown below)
            self.list.addItem(group or 'images')
            self.list.item(self.list.count() - 1).setToolTip(
                f'{len(members)} slide{"" if len(members) == 1 else "s"}, at {format_time(seconds)} in the memo '
                '(a double click: played from there)')
        self.list.blockSignals(False)
        self._fit_list()
        deck = next((k for k, d in enumerate(self.decks) if d[:2] == shown), -1)
        self.deck = -2      # (shown again)
        if deck >= 0:
            self.display(deck, min(self.index, len(self.decks[deck][2]) - 1))
        elif self.decks:
            self.display(0, 0)
            self.follow_time(self.seconds)
        else:
            self.deck = -1
            self.image.set_path(None)

    def _fit_list(self):
        rows = max(1, min(len(self.decks), 8))
        height = self.list.sizeHintForRow(0) if self.decks else 20
        self.list.setFixedHeight(min(int(self.height() * 0.3) or 9999, rows * max(height, 18) + 8))

    def resizeEvent(self, event):
        super().resizeEvent(event)
        self._fit_list()

    def current_seconds(self):
        return self.decks[self.deck][1] if 0 <= self.deck < len(self.decks) else None

    def display(self, deck, index=0, by_hand=False):
        """Set deck's index-th slide shown (by hand: no longer following what is said)."""
        if not 0 <= deck < len(self.decks):
            return
        members = self.decks[deck][2]
        index = max(0, min(index, len(members) - 1))
        changed = deck != self.deck
        self.deck, self.index = deck, index
        self.list.blockSignals(True)
        self.list.setCurrentRow(deck)
        self.list.blockSignals(False)
        self.slider.blockSignals(True)
        self.slider.setRange(0, len(members) - 1)
        self.slider.setValue(index)
        self.slider.blockSignals(False)
        self.count.setText(f'{index + 1} / {len(members)}')
        self.image.set_path(self.slides[members[index]]['path'])
        if by_hand:
            self.set_following(False)
        if changed:
            self.changed.emit()

    def step_deck(self, step):
        if 0 <= self.deck + step < len(self.decks):
            self.display(self.deck + step, 0, by_hand=True)

    def toggle_play(self):
        if self.timer.isActive():
            self.stop()
            return
        if self.deck < 0:
            return
        if self.index >= len(self.decks[self.deck][2]) - 1:
            self.display(self.deck, 0)
        self.set_following(False)
        self.timer.start(round(self.delay.value() * 1000))
        self.play_button.setText('\u23f8')

    def stop(self):
        self.timer.stop()
        self.play_button.setText('\u25b6')

    def _advance(self):
        if self.deck >= 0 and self.index + 1 < len(self.decks[self.deck][2]):
            self.display(self.deck, self.index + 1)
        else:
            self.stop()

    def _delay_changed(self, value):
        util.settings().setValue('visuals/slides_delay', value)
        if self.timer.isActive():
            self.timer.setInterval(round(value * 1000))

    def set_following(self, on):
        self.following = on
        self.follow_button.setChecked(on)
        if on:
            self.stop()
            self.follow_time(self.seconds, force=True)

    def follow_time(self, seconds, force=False):
        """While following: the set of the part said (the last one at or before seconds; the first before it)."""
        self.seconds = seconds
        if not self.following or not self.decks:
            return
        reached = max((d[1] for d in self.decks if d[1] <= seconds + 0.15), default=self.decks[0][1])
        deck = next(k for k, d in enumerate(self.decks) if d[1] == reached)     # (several at one line: its first)
        if self.deck >= 0 and self.decks[self.deck][1] == reached and not force:
            return          # (still at that line: the set picked there kept)
        if deck != self.deck or force:
            self.display(deck, 0 if deck != self.deck else self.index)

    # images dropped on the slides: in the set shown's line, else the line said (LyricsView)
    def dragEnterEvent(self, event):
        self.parent()._strip_drag(event, None)

    def dragMoveEvent(self, event):
        self.parent()._strip_drag(event, None)

    def dropEvent(self, event):
        seconds = self.current_seconds()
        self.parent()._strip_drag(event, seconds if seconds is not None else -1)


class SlideHandle(QWidget):
    """The divider between a memo's transcript and its slides: dragged, the slides wider or narrower (ui.conf
    visuals/slides_width, of the view's width)."""

    def __init__(self, parent):
        super().__init__(parent)
        self.setCursor(Qt.CursorShape.SplitHCursor)

    def paintEvent(self, event):
        painter = QPainter(self)
        background, text, dim = self.parent().colors
        painter.fillRect(self.rect(), background)
        painter.fillRect(QRect(self.width() // 2, 0, 1, self.height()),
                         dim.darker(160) if background.lightness() < 128 else dim.lighter(160))
        painter.end()

    def mouseMoveEvent(self, event):
        view = self.parent()
        x = self.mapToParent(event.position().toPoint()).x()
        ratio = max(0.2, min(0.75, (view.width() - x) / max(1, view.width())))
        util.settings().setValue('visuals/slides_width', ratio)
        view._place_strip()


class LyricsView(QTextBrowser):
    """The lyrics; synced ones (.lrc) follow the song, the line sung highlighted and kept in the middle. A song
    without lyrics but with markers (a memo's): their index instead, each one's time (a click: played from there),
    title, note and Edit (marker_edit: its title and note asked), the one playing highlighted; Transcribe above them
    (transcribe) until it has a transcript, then the transcript under them.

    A memo's transcript also takes images (files or folders) dropped on one of its lines: its slides (slides.py, kept
    on this computer only), shown at the right of the text (SlideViewer, the divider dragged), one slide at a time;
    a line with slides marked. Tab goes round the text, the list of sets and the slide (a click too): the keys on the
    list or the slide step through them, on the text as usual (Left / Right: its lines, played from there)."""

    def focusNextPrevChild(self, next):
        if self.viewer.isVisible():         # Tab: the list of sets (then the slide: SlideViewer); Shift+Tab: the slide
            if next:
                self.viewer.list.setFocus(Qt.FocusReason.TabFocusReason)
            else:
                self.viewer.setFocus(Qt.FocusReason.BacktabFocusReason)
            return True
        return super().focusNextPrevChild(next)

    marker_seek = pyqtSignal(float)
    marker_edit = pyqtSignal(int)
    marker_add = pyqtSignal()
    transcribe = pyqtSignal()       # Transcribe: the song playing's speech as synced lyrics (window.transcribe_tracks)
    clean = pyqtSignal()            # Clean up transcript: its .lrc rewritten (window._clean_transcript)
    export = pyqtSignal()           # Export transcript...: saved as text or subtitles (window._export_transcript)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.synced = None
        self.current = -1
        self.markers = []           # [(seconds, name, note)]: the song's (window.py: set_markers)
        self.indexed = False        # its markers shown (no lyrics)
        self.track = None
        self.setOpenLinks(False)
        self.anchorClicked.connect(self._clicked)
        self.setFrameShape(QTextBrowser.Shape.NoFrame)
        # a memo's slides (slides.py): [{'t', 'path', 'group', 'seq'}], shown at the right (SlideViewer)
        self.slides = []
        self._band = 0              # the bottom band's height (the buttons), the slides above it
        self.viewer = SlideViewer(self)
        self.viewer.changed.connect(self._slides_moved)
        self.viewer.played.connect(lambda seconds: (self.marker_seek.emit(seconds), self.follow()))
        self.viewer.remove.connect(self._remove_slides)
        self.viewer.hide()
        self.handle = SlideHandle(self)
        self.handle.hide()
        self.setAcceptDrops(True)
        self.viewport().setAcceptDrops(True)
        self.drop_line = QWidget(self.viewport())       # where dropped images go: under that line
        self.drop_line.setStyleSheet('background: #ffb347;')
        self.drop_line.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.drop_line.hide()
        self._drop_seconds = None
        self.zoom_buttons = []          # A- A+ at the bottom right (also Ctrl + the wheel, Ctrl - / Ctrl +)
        for text, factor, tip in (('A\u2212', 1 / self.STEP, 'Smaller'), ('A+', self.STEP, 'Bigger')):
            button = QToolButton(self)
            button.setText(text)
            button.setToolTip(f'{tip} (Ctrl + the mouse wheel)')
            button.setAutoRaise(True)
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            button.setCursor(Qt.CursorShape.PointingHandCursor)
            button.clicked.connect(lambda checked=False, factor=factor: self.rescale(factor))
            self.zoom_buttons.append(button)
        # a memo's transcript: Clean up, Export... at the bottom left (in view whatever line is said: not in the text,
        # which scrolls); shown with a transcript only (show_track)
        # read back while it plays: the view no longer follows (scrolled by hand), Back to now brings it to the line said
        self.following = True
        self.now_button = QToolButton(self)
        self.now_button.setText('\u2913 Back to now')
        self.now_button.setToolTip('To the line said now (the view follows it again)')
        self.now_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self.now_button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.now_button.setStyleSheet(f'QToolButton {{ color: {BACKGROUND.name()}; background: #ffb347; border: none; '
                                      f'border-radius: 10px; padding: 4px 12px; font-weight: bold; }}')
        self.now_button.clicked.connect(self.follow)
        self.now_button.hide()
        self.verticalScrollBar().sliderPressed.connect(self._scrolled_by_hand)
        self.transcript_buttons = []
        for text, signal, tip in (('\U0001F4AC Conversation', 'talk', 'A conversation: its turns (a pause between '
                                   'lines) at the left and the right, as a chat; again: centred, as lyrics'),
                                  ('\U0001F9F9 Clean up', 'clean', 'Clean up the transcript: phrases begun with a '
                                   'capital, lines heard in silence and said again left out'),
                                  ('\u21e9 Export\u2026', 'export', 'Export the transcript: text with times, plain '
                                   'text or subtitles, its markers and notes in it')):
            button = QToolButton(self)
            button.setText(text)
            button.setToolTip(tip)
            button.setAutoRaise(True)
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            button.setCursor(Qt.CursorShape.PointingHandCursor)
            button.clicked.connect(lambda checked=False, signal=signal: self._toggle_talk() if signal == 'talk'
                                   else getattr(self, signal).emit())
            button.hide()
            self.transcript_buttons.append(button)
        self.set_colors(BACKGROUND, TEXT, DIM)

    colors = BACKGROUND, TEXT, DIM
    accent = accent(BACKGROUND)

    def set_colors(self, background, text, dim):
        self.colors, self.accent = (background, text, dim), accent(background)
        self.setStyleSheet(f'QTextBrowser {{ background: {background.name()}; color: {text.name()}; padding: 18px; }}')
        for button in self.zoom_buttons:
            button.setStyleSheet(f'QToolButton {{ color: {dim.name()}; border: none; padding: 2px 6px; font-weight: bold; }}'
                                 f'QToolButton:hover {{ color: {text.name()}; }}')
        for button in self.transcript_buttons:
            button.setStyleSheet(f'QToolButton {{ color: {self.accent}; border: none; padding: 2px 6px; }}'
                                 f'QToolButton:hover {{ color: {text.name()}; }}')
        self.viewer.set_colors(background, text, dim)
        self.handle.update()

    def retheme(self):
        """The theme as it is now; the text, its colours written in it, made again, its place kept."""
        colors = themed()
        if colors == self.colors:
            return
        self.set_colors(*colors)
        self.lines_added()

    # the text's size: ui.conf visuals/lyrics_view_scale, times the window's font (A- A+, Ctrl + the wheel)
    STEP = 1.12
    SCALES = (0.6, 4.0)

    @staticmethod
    def scale():
        return util.settings().value('visuals/lyrics_view_scale', 1.25, type=float)

    def _points(self, factor=1.0):
        return f'{self.font().pointSizeF() * self.scale() * factor:.1f}pt'

    def rescale(self, factor):
        scale = max(self.SCALES[0], min(self.SCALES[1], self.scale() * factor))
        util.settings().setValue('visuals/lyrics_view_scale', scale)
        seconds = self.seconds
        self.show_track(self.track)         # (drawn again at the new size, the line said in the middle)
        self.current = -2
        self.set_position(seconds)

    def wheelEvent(self, event):
        if event.modifiers() & Qt.KeyboardModifier.ControlModifier:
            self.rescale(self.STEP if event.angleDelta().y() > 0 else 1 / self.STEP)
            event.accept()
            return
        self._scrolled_by_hand()
        super().wheelEvent(event)

    def _toggle_talk(self):
        util.settings().setValue('visuals/lyrics_conversation', not self.conversation())
        self.current = -2
        self.set_position(self.seconds)

    def _scrolled_by_hand(self):
        """Scrolled by hand (the wheel, the scroll bar): left where it is as lines go by, Back to now shown."""
        if (self.synced or self.indexed) and self.following:
            self.following = False
            self.now_button.show()
            self._place_now_button()

    def follow(self):
        """Back to now: the line said in view again, followed from then on."""
        self.following = True
        self.now_button.hide()
        self.viewer.set_following(True)
        self.current = -2
        if self.indexed:
            self.lyric = -2
        self.set_position(self.seconds)

    def _place_now_button(self):
        self.now_button.adjustSize()
        self.now_button.move((self.width() - self.viewportMargins().right() - self.now_button.width()) // 2,
                             self.height() - self.viewportMargins().bottom() - self.now_button.height() - 10)

    def keyPressEvent(self, event):
        if event.modifiers() & Qt.KeyboardModifier.ControlModifier and event.key() in (
                Qt.Key.Key_Plus, Qt.Key.Key_Equal, Qt.Key.Key_Minus):
            self.rescale(1 / self.STEP if event.key() == Qt.Key.Key_Minus else self.STEP)
            return
        super().keyPressEvent(event)

    # a memo's slides ---------------------------------------------------------------------------------------------

    def _slides_shown(self):
        return bool(self.slides) and bool(self.synced) and not self.indexed

    def _line_at(self, seconds):
        """The transcript line slides at seconds hang from: the last one at or before it."""
        return max((i for i, line in enumerate(self.synced or []) if line[0] <= seconds + 0.001), default=0)

    def _slides_moved(self):
        """Another set shown: its line marked (bright) in the transcript."""
        bar = self.verticalScrollBar()
        kept = bar.value()
        self._render()
        bar.setValue(kept)

    def _center(self, block):
        if block is None or not block.isValid():
            return
        rect = self.cursorRect(QTextCursor(block))
        bar = self.verticalScrollBar()
        bar.setValue(bar.value() + rect.center().y() - self.viewport().height() // 2)

    def _place_strip(self):
        """The slides at the right (their share of the width: ui.conf visuals/slides_width), the text beside them;
        none: the text the whole width."""
        shown = self._slides_shown()
        width = round(self.width() * util.settings().value('visuals/slides_width', 0.45, type=float)) if shown else 0
        margins = self.viewportMargins()
        if (margins.right(), margins.bottom()) != (width, self._band):
            self.setViewportMargins(0, 0, width, self._band)
            QTimer.singleShot(0, self._refresh)     # (the text laid out again: the line said in the middle)
        self.viewer.setVisible(shown)
        self.handle.setVisible(shown)
        if shown:
            self.viewer.setGeometry(self.width() - width, 0, width, self.height() - self._band)
            self.handle.setGeometry(self.width() - width - 4, 0, 8, self.height() - self._band)
            self.handle.raise_()
        self._place_now_button()

    def _load_slides(self):
        from cutemusic import slides
        self.slides = slides.load(self.track) if self.synced and not self.indexed and self._memo() else []
        self.viewer.seconds = self.seconds
        self.viewer.set_slides(self.slides)
        self._place_strip()

    def _log_memo(self, track):
        """A memo loaded: where it is, its transcript and its slides' folder, logged."""
        from cutemusic import slides
        base = os.path.splitext(track.path)[0]
        transcript = next((base + extension for extension in ('.lrc', '.LRC', '.txt') if os.path.isfile(base + extension)),
                          None)
        folder = slides.folder(track)
        sets = len({(slide['group'], slide['t']) for slide in self.slides})
        util.log.info('memo: %s', track.path)
        util.log.info('memo transcript: %s', transcript or ('in its tags' if self.synced else 'none'))
        util.log.info('memo slides: %s (%s)', folder, f'{len(self.slides)} image(s) in {sets} folder(s)' if self.slides
                      else 'none yet' if not os.path.isdir(folder or '') else 'empty')

    def _remove_slides(self, group, seconds):
        from PyQt6.QtWidgets import QMessageBox
        from cutemusic import slides
        count = sum(1 for slide in self.slides if slide['group'] == group and slide['t'] == seconds)
        if QMessageBox.question(self, 'Remove slides', f'Remove {group or "these images"} ({count} image'
                                f'{"" if count == 1 else "s"}) from this transcript?\n\nOnly the copies kept for it '
                                'are deleted, not your originals.') != QMessageBox.StandardButton.Yes:
            return
        slides.remove_group(self.track, group, seconds)
        self._load_slides()
        self._render()

    def _strip_drag(self, event, seconds):
        """A drag over the slides (seconds None), or dropped on them (seconds: the set shown's, -1: none, the line
        said)."""
        if not self._drop_paths(event):
            event.ignore()
            return
        event.acceptProposedAction()
        if seconds is None:
            return
        if seconds < 0:
            line = max((i for i, line in enumerate(self.synced) if line[0] <= self.seconds + 0.15), default=0)
            seconds = self.synced[line][0]
        self._drop_at(self._drop_paths(event), seconds)

    # dropped images: under the line they are dropped on
    def _drop_paths(self, event):
        from cutemusic import slides
        if not (self.synced and not self.indexed and self._memo() and event.mimeData().hasUrls()):
            return []
        paths = [url.toLocalFile() for url in event.mimeData().urls() if url.isLocalFile()]
        return paths if any(os.path.isdir(path) or path.lower().endswith(slides.IMAGE_EXTENSIONS)
                            for path in paths) else []

    def _drop_target(self, position):
        """The time of the line at position (a slide's: its line's), and the y under which dropped images go."""
        block = self.cursorForPosition(position).block()
        while block.isValid():
            cursor = QTextCursor(block)
            cursor.setPosition(block.position() + 1)
            href = cursor.charFormat().anchorHref()
            kind, _, value = href.partition(':')
            seconds = None
            if kind == 'time':
                try:
                    seconds = float(value)
                except ValueError:
                    pass
            elif kind == 'slide' and value.isdigit() and int(value) < len(self.slides):
                seconds = self.slides[int(value)]['t']
            if seconds is not None:
                rect = self.cursorRect(QTextCursor(block))
                end = QTextCursor(block)
                end.movePosition(QTextCursor.MoveOperation.EndOfBlock)
                return seconds, max(rect.bottom(), self.cursorRect(end).bottom()) + 4
            block = block.previous()
        return (self.synced[0][0], 0) if self.synced else (0.0, 0)

    def dragEnterEvent(self, event):
        if self._drop_paths(event):
            event.acceptProposedAction()
        else:
            super().dragEnterEvent(event)

    def dragMoveEvent(self, event):
        if not self._drop_paths(event):
            super().dragMoveEvent(event)
            return
        event.acceptProposedAction()
        self._drop_seconds, y = self._drop_target(event.position().toPoint())
        self.drop_line.setGeometry(12, max(0, min(self.viewport().height() - 3, y)), self.viewport().width() - 24, 3)
        self.drop_line.raise_()
        self.drop_line.show()
        self.drop_line.raise_()

    def dragLeaveEvent(self, event):
        self.drop_line.hide()
        super().dragLeaveEvent(event)

    def dropEvent(self, event):
        paths = self._drop_paths(event)
        self.drop_line.hide()
        if not paths:
            super().dropEvent(event)
            return
        event.acceptProposedAction()
        seconds = self._drop_seconds if self._drop_seconds is not None else \
            self._drop_target(event.position().toPoint())[0]
        self._drop_at(paths, seconds)

    def _drop_at(self, paths, seconds):
        from cutemusic import slides
        known = {slide['path'] for slide in self.slides}
        QApplication.setOverrideCursor(Qt.CursorShape.WaitCursor)
        try:
            added = slides.add(self.track, paths, seconds)
        finally:
            QApplication.restoreOverrideCursor()
        if not added:
            return
        self._load_slides()
        first = next((index for index, slide in enumerate(self.slides) if slide['path'] not in known), 0)
        deck = next((k for k, d in enumerate(self.viewer.decks) if first in d[2]), 0)
        self.viewer.setFocus()
        self.viewer.display(deck, 0, by_hand=True)

    def step_time(self, step, seconds):
        """Where Left (-1) or Right (+1) goes from seconds: the previous or next line of the synced lyrics (a
        transcript), else of the markers' index; back: the line's own start when it began over 2 s ago. None: no
        lines, or none that way (the song stays)."""
        times = sorted({line[0] for line in self.synced}) if self.synced else \
            sorted({marker[0] for marker in self.markers}) if self.indexed else []
        if not times:
            return None
        current = max((index for index, start in enumerate(times) if start <= seconds + 0.15), default=-1)
        if step > 0:
            return times[current + 1] if current + 1 < len(times) else None
        if current >= 0 and seconds - times[current] > 2.0:
            return times[current]
        return times[current - 1] if current >= 1 else 0.0

    def set_markers(self, markers):
        """The markers of the song playing (its play bar's): their index shown when it has no lyrics."""
        self.markers = list(markers or [])
        self.show_track(self.track)

    def _clicked(self, url):
        kind, _, value = url.toString().partition(':')
        if kind == 'seek' and value.isdigit() and int(value) < len(self.markers):
            self.marker_seek.emit(float(self.markers[int(value)][0]))
        elif kind == 'edit' and value.isdigit():
            self.marker_edit.emit(int(value))
        elif kind == 'add':
            self.marker_add.emit()
        elif kind == 'transcribe':
            self.transcribe.emit()
        elif kind == 'clean':
            self.clean.emit()
        elif kind == 'export':
            self.export.emit()
        elif kind == 'time':        # a transcript's line: played from there (and followed again)
            try:
                self.marker_seek.emit(float(value))
                self.following = True
                self.now_button.hide()
            except ValueError:
                pass

    def _render_markers(self):
        from cutemusic.markers import format_time
        link = f'color:{self.colors[1].name()}; text-decoration:none'
        rows = [] if self.synced else [     # (a transcript already: none to make)
            f'<p style="margin:4px 0 8px 0"><a href="transcribe:" style="color:{self.accent}; text-decoration:none">'
            f'\u270d Transcribe</a> <span style="color:{self.colors[2].name()}">(its speech, as a transcript here)</span></p>'
            f'<hr style="border:0; height:1px; background-color:{self.colors[2].name()}; margin:0 0 6px 0">']
        for index, (seconds, name, note) in enumerate(self.markers):
            on = index == self.current
            rows.append(
                f'<p style="margin:10px 0 2px 0"><a name="m{index}"></a>'
                f'<a href="seek:{index}" style="color:{self.accent}; text-decoration:none">\u25b2 {format_time(seconds)}</a>'
                f'&nbsp;&nbsp;<span style="{f"font-weight:bold; font-size:{self._points(1.3)}; " if on else ""}'
                f'color:{self.colors[1].name() if on else self.colors[2].name()}">{html.escape(name)}</span>'
                f'&nbsp;&nbsp;<a href="edit:{index}" style="{link}; color:{self.colors[2].name()}">\u270e Edit</a></p>')
            if note:
                rows.append(f'<p style="margin:0 0 4px 24px; color:{self.colors[1].name() if on else self.colors[2].name()}">'
                            + html.escape(note).replace('\n', '<br>') + '</p>')
        if self.synced:             # the transcript (synced lyrics) under the markers, the line said bright
            rows.append(f'<p style="margin:22px 0 8px 0; color:{self.colors[2].name()}; font-size:small">TRANSCRIPT</p>')
            for index, (seconds, words) in enumerate(self.synced):
                on = index == getattr(self, 'lyric', -1)
                rows.append(f'<p style="margin:3px 0; color:{self.colors[1].name() if on else self.colors[2].name()}'
                            f'{"; font-weight:bold" if on else ""}"><a name="t{index}"></a>'
                            f'<a href="time:{seconds}" style="color:{self.colors[2].name()}; text-decoration:none">'
                            f'{format_time(seconds)}</a>&nbsp;&nbsp;{html.escape(words) or "&nbsp;"}</p>')
        self.setHtml(f'<div style="font-size:{self._points()}">' + ''.join(rows) + '</div>')
        self._margins(12)

    def show_track(self, track):
        new = track is not self.track
        if new:         # (another song: followed again, its own slides)
            self.following = True
            self.now_button.hide()
            self.viewer.set_following(True)
        self._show_track(track)
        self._load_slides()
        if new and track is not None and self._memo():
            self._log_memo(track)
        if self.slides:
            self._render()
        shown = bool(self.synced) and not self.indexed and not self.partial     # timed lines (a memo's transcript): Clean up, Export
        for button in self.transcript_buttons:
            button.setVisible(shown and (button is not self.transcript_buttons[0] or self._memo()))

    partial = False         # the transcript shown is still being written

    def lines_added(self):
        """The same song's lyrics read again (its transcript goes on): the line said, or the place read back to, kept."""
        bar = self.verticalScrollBar()
        kept = bar.value()
        self.show_track(self.track)
        self._refresh()
        if not self.following:
            bar.setValue(kept)

    def _show_track(self, track):
        self.synced, self.current, self.track, self.indexed = None, -1, track, False
        text, self.partial = _lyrics_of(track, markers=False) if track is not None else (None, False)
        synced = parse_lrc(text) if text else None
        if track is not None and self.markers and not text:     # a memo: its markers' index
            self.indexed = True
            self.synced = synced
            self.lyric = -1
            self.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAsNeeded)
            self._render_markers()
            self.set_position(self.seconds)
            return
        if track is None:
            self._plain('')
        elif not text:
            self._plain(f'No lyrics for {track.display_title}\n\n'
                        '(in its tags, or an .lrc or .txt file of the same name next to it;\n'
                        'or markers: a click under the play bar\'s line, their notes shown here)')
            self.setHtml(self.toHtml().replace('</body>', (
                f'<p align="center" style="margin-top:18px; font-size:{self._points()}"><a href="transcribe:" '
                f'style="color:{self.accent}; text-decoration:none">\u270d Transcribe</a> <span style="color:{self.colors[2].name()}">'
                f'(its speech written down here: Whisper, on this computer)</span></p></body>')))
        else:
            from cutemusic.transcribe import sentence_case
            self.synced = parse_lrc(text)
            if self.synced:         # (each phrase begun with a capital: a transcript written before that was done)
                self.synced = [(seconds, sentence_case(words)) for seconds, words in self.synced]
            if self.synced and self.markers:        # a transcript: the markers among its lines, at their times
                lines = [(seconds, words, 'line') for seconds, words in self.synced]
                for seconds, name, note in self.markers:
                    lines.append((seconds - 0.002, f'\u25b2 {name}', 'marker'))
                    for offset, row in enumerate(row for row in note.splitlines() if row.strip()):
                        lines.append((seconds - 0.001 + offset * 0.0001, row.strip(), 'note'))
                self.synced = sorted(lines, key=lambda line: line[0])
            if self.synced:
                self.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)     # it follows the song
                self._render()
            else:
                self._plain(text)

    def _plain(self, text):
        self.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAsNeeded)
        self.setHtml(f'<div style="text-align:center; font-size:{self._points()}; line-height:150%">'
                     + html.escape(text).replace('\n', '<br>') + '</div>')
        self._margins(4)

    def _margins(self, size):
        frame = self.document().rootFrame()
        layout = frame.frameFormat()
        layout.setTopMargin(size)
        layout.setBottomMargin(size)
        frame.setFrameFormat(layout)

    def _memo(self):
        """Whether the song shown is a memo (its genre, or a folder named as memos are): its synced lyrics a
        transcript, Clean up offered."""
        import re
        track = self.track or {}
        names = r'(my |voice )?(memos?|recordings?)'
        return any(re.fullmatch(names, genre.strip(), re.IGNORECASE) for genre in track.get('genres') or []) or \
            bool(re.search(rf'(^|/){names}/', (track.get('rel') or track.get('path') or '').replace('\\', '/'), re.IGNORECASE))

    # a conversation (a memo's transcript, the 💬 button: ui.conf visuals/lyrics_conversation): its turns, a pause
    # between two lines (PAUSE s after the first one's words would have been said, at WORDS a second), or a line after
    # a question, starting the other one's; the turns in turn at the left and at the right, room between them (who speaks is not known: a
    # conversation's shape, not its people)
    PAUSE = 1.2
    WORDS = 2.6

    @staticmethod
    def conversation():
        return util.settings().value('visuals/lyrics_conversation', True, type=bool)

    def _turns(self):
        """Each line's side (0 left, 1 right) and whether a turn starts with it; markers and notes: None (centred)."""
        sides, side, said_until, asked = [], 1, None, False
        for line in self.synced:
            seconds, words, kind = line if len(line) > 2 else (*line, 'line')
            if kind != 'line':
                sides.append((None, False))
                continue
            # a pause, or a question just asked (answered by the other one, however quickly)
            start = said_until is None or seconds - said_until >= self.PAUSE or asked
            if start:
                side = 1 - side
            sides.append((side, start))
            said_until = seconds + max(0.6, len(words.split()) / self.WORDS)
            asked = words.rstrip().endswith('?')
        return sides

    def _render(self):
        rows = []
        talk = self._memo() and self.conversation()
        turns = self._turns() if talk else [(None, False)] * len(self.synced)
        size = self.font().pointSizeF() * self.scale()
        # a line with slides (at the right): marked with how many; the slide stepped to's line bright
        marks = {}
        if self._slides_shown():
            for slide in self.slides:
                line = self._line_at(slide['t'])
                marks[line] = marks.get(line, 0) + 1
        shown = self.viewer.current_seconds() if self._slides_shown() else None
        stepped = self._line_at(shown) if shown is not None else -1
        for index, line in enumerate(self.synced):
            seconds, words, kind = line if len(line) > 2 else (*line, 'line')
            on = index == self.current
            # the line said: the markers' orange, underlined (where it is, at a glance); the others dim
            color = self.accent if kind != 'line' or on else self.colors[1].name() if index == stepped else self.colors[2].name()
            style = f'color:{color}' + (f'; font-size:{self._points(1.35)}' if on else '') + \
                ('; font-style:italic' if kind == 'note' else '')
            link = style + ('; text-decoration:underline' if on else '; text-decoration:none')
            side, starts = turns[index]
            # the line said set apart: room above and under it (the size's), the others close together; a turn: room
            # before it, at its side (the other one's side kept free: a chat's)
            gap = round(size * 1.6) if on else 6
            top = max(gap, round(size * 1.8)) if starts and index else gap
            align = 'center' if side is None else 'left' if side == 0 else 'right'
            inner = round(size * 5) if side is not None else 6
            left, right = (6, inner) if side == 0 else (inner, 6) if side == 1 else (6, 6)
            # each line a link: a click plays from there (a transcript's, a marker's)
            rows.append(f'<p align="{align}" style="{style}; margin:{top}px {right}px {gap}px {left}px">'
                        f'<a name="l{index}"></a><a href="time:{seconds:.3f}" style="{link}">'
                        f'{html.escape(words) or "&nbsp;"}</a>'
                        + (f'&nbsp;<span style="color:{self.accent}; font-size:small; font-weight:normal">'
                           f'\U0001F5BC{marks[index]}</span>' if index in marks else '') + '</p>')
        self.setHtml(f'<div style="text-align:center; font-size:{self._points()}">' + ''.join(rows) + '</div>')
        self._margins(self.viewport().height() / 2)        # the first and last lines can be in the middle too

    def showEvent(self, event):
        super().showEvent(event)
        self._refresh()

    def resizeEvent(self, event):
        super().resizeEvent(event)
        x = self.width() - 8
        for button in reversed(self.zoom_buttons):      # bottom right: A- A+
            button.adjustSize()
            x -= button.width()
            button.move(x, self.height() - button.height() - 6)
        # the buttons under the text, in a band of their own (the text not running under them), room above them
        band = max(button.sizeHint().height() for button in self.zoom_buttons + self.transcript_buttons) + 22
        self._band = band
        self._place_strip()
        x = 8
        for button in self.transcript_buttons:          # bottom left: Clean up, Export...
            button.adjustSize()
            button.move(x, self.height() - button.height() - 6)
            x += button.width() + 4
        self._refresh()

    def _refresh(self):
        # laid out again for this size: the space around the lines, the line sung in the middle
        if self.synced:
            self.current = -2
            self.set_position(self.seconds)

    seconds = 0.0

    def set_position(self, seconds):
        self.seconds = seconds
        if self.indexed:            # the markers' index: the one played highlighted, kept in view (the transcript's
            current = -1            # line said, when it has one)
            for index, marker in enumerate(self.markers):
                if marker[0] <= seconds + 0.15:
                    current = index
            lyric = -1
            for index, (start, words) in enumerate(self.synced or []):
                if start <= seconds + 0.15:
                    lyric = index
                else:
                    break
            if current != self.current or lyric != getattr(self, 'lyric', -1):
                self.current, self.lyric = current, lyric
                bar = self.verticalScrollBar()
                kept = bar.value()
                self._render_markers()
                bar.setValue(kept)
                if not self.following:      # (read back by hand: left there)
                    return
                if lyric >= 0:
                    self.scrollToAnchor(f't{lyric}')
                elif current >= 0:
                    self.scrollToAnchor(f'm{current}')
            return
        if not self.synced or not self.isVisible() and self.current != -2:
            return
        current = -1
        for index, line in enumerate(self.synced):
            if line[0] <= seconds + 0.15:
                current = index
            else:
                break
        if current != self.current:
            self.current = current
            bar = self.verticalScrollBar()
            kept = bar.value()
            self._render()
            self.viewer.follow_time(seconds)
            if not self.following:          # (read back by hand: left there, the line said still lit)
                bar.setValue(kept)
                return
            if current >= 0:
                self._center(self.document().findBlockByNumber(current))


VU_STYLES = [('bars', 'Bars'), ('needles', 'Needles'), ('leds', 'LEDs'), ('spectrum', 'Spectrum')]


class VUMeter(AnalogFaces, QWidget):
    """Left and right: the RMS level with VU-like ballistics (fast up, ~300 ms down) and the peak held for a moment,
    drawn as bars (-60..0 dBFS), analog needles (VU, 0 VU following the music's loudness) or LED ladders. A click shows the next style."""

    FLOOR = -60.0
    HOLD = 1.2          # s a peak is held
    RELEASE = 0.30      # s for the level to fall by 1/e
    # the needles' 0 VU follows the music (a trim pot turned by itself): its loudness HEADROOM under 0 VU, so they
    # swing around -3 and the loud parts go into the red, whatever the master's level. Up in TRIM_UP s (a loud part
    # after a quiet one does not pin them), down in TRIM_DOWN s (a quiet passage stays quiet), within TRIM_RANGE dBFS:
    # up to 0, or a loud master (RMS -8..-4 dBFS) pins it at the top and its beats peg the needles past +3
    TRIM_UP = 1.0
    TRIM_DOWN = 10.0
    HEADROOM = 3.0
    TRIM_RANGE = (-24.0, 0.0)
    STALE = 0.3         # s without levels (paused, stalled): back to silence
    style_changed = pyqtSignal(str)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setMinimumSize(200, 200)
        self.rms = [self.FLOOR, self.FLOOR]
        self.peaks = [(self.FLOOR, 0.0), (self.FLOOR, 0.0)]
        self.target = [self.FLOOR, self.FLOOR]
        self.last = time.monotonic()
        self.style = 'bars'
        self.reference = -18.0      # dBFS at 0 VU
        self.received = 0.0         # when levels last came
        self.spectrum = None        # (magnitudes dB, sample rate): the last FFT (player.py)
        self.spectrum_received = 0.0
        self.bars = []              # the spectrum's bars as drawn: dB, falling slowly
        self.bar_peaks = []         # (dB, since)
        self.needles = [0.0, 0.0]   # the needles (0..1 of their scale) and their speed: a mass on a spring
        self.peak_lit = [0.0, 0.0]  # the needles' PEAK lamps: when a needle was last past PEAK_VU
        self.needle_speeds = [0.0, 0.0]
        self.timer = QTimer(self, interval=16)
        self.timer.timeout.connect(self._tick)
        self.setCursor(Qt.CursorShape.PointingHandCursor)
        self.setToolTip('Click: the next style')

    colors = BACKGROUND, TEXT, DIM      # behind and around the meter (the VU page's: the theme's, VUPage.retheme)

    def set_colors(self, background, text, dim):
        self.colors = background, text, dim
        self._spectrum_cache = None
        self.update()

    def _dim_out(self, painter, rect):
        """Unlit, the styles without a window of their own: faded into what is behind them."""
        if self.colors[0].lightness() < 128:
            self._darken(painter, rect, 0)
        else:
            veil = QColor(self.colors[0])
            veil.setAlpha(150)
            painter.fillRect(rect, veil)

    def set_style(self, style):
        self.style = style
        self.timer.setInterval(33 if style == 'needles' else 16)        # needles: 30 a second (amp.NEEDLE_FRAME)
        self.update()
        self.style_changed.emit(style)

    def content_height(self, width, available):
        """The height the style draws in at width, at most available: what the style's shapes need (the LEDs about
        half the width), so what is under them (the lyrics) comes close."""
        if self.style == 'bars':
            needed = 260
        elif self.style == 'needles':
            needed = self._needles_window(width)[0].height() + 2 * self._needles_margin(width)
        elif self.style == 'spectrum':     # a band: about a third as tall as wide, at most 280 px
            needed = min(280.0, width * 0.35)
        else:           # the LEDs: about half as tall as wide, not the whole height (the docked column sets its own)
            needed = width * 0.55
        return int(min(available, max(160, needed + 2 * self._frame(width)[1])))

    def next_style(self):
        names = [name for name, label in VU_STYLES]
        self.set_style(names[(names.index(self.style) + 1) % len(names)])

    def mouseReleaseEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton:
            self.next_style()

    def showEvent(self, event):
        self.timer.start()

    def hideEvent(self, event):
        self.timer.stop()

    def _wake(self):
        """The timer again (stopped when all came to rest, paused or stopped, or off screen): levels are coming."""
        if not self.timer.isActive() and on_screen(self):
            self.last = time.monotonic()
            self.timer.start()

    def set_levels(self, rms, peak):
        self._wake()
        if not rms:
            self.target = [self.FLOOR, self.FLOOR]
            return
        self.received = time.monotonic()
        if len(rms) == 1:
            rms, peak = rms * 2, peak * 2
        now = time.monotonic()
        self.target = [max(self.FLOOR, v) if not math.isnan(v) else self.FLOOR for v in rms[:2]]
        for channel, value in enumerate(peak[:2]):
            value = self.FLOOR if math.isnan(value) else max(self.FLOOR, value)
            if value >= self.peaks[channel][0] or now - self.peaks[channel][1] > self.HOLD:
                self.peaks[channel] = (value, now)

    def set_spectrum(self, magnitudes, rate):
        self._wake()
        if magnitudes and rate:
            self.spectrum = (magnitudes, rate)
            self.spectrum_received = time.monotonic()
        else:
            self.spectrum = None

    # the spectrum: bars on a log frequency scale, tilted +3 dB an octave about 1 kHz (music's energy falls with the
    # frequency: level bars for "balanced" music), DB_LOW..DB_HIGH from bottom to top
    FREQUENCIES = (30.0, 16000.0)
    TILT = 3.0
    DB_LOW, DB_HIGH = -72.0, -12.0
    LABELS = ((50, '50'), (100, '100'), (200, '200'), (500, '500'), (1000, '1k'), (2000, '2k'), (5000, '5k'), (10000, '10k'))

    def _bar_count(self):
        return int(max(16, min(48, (self._aw() - 24) / 14)))

    def _spectrum_bars(self, count):
        """The last spectrum grouped into count bars (dB, tilted): the strongest band in each, or the one at its centre
        where a bar is narrower than a band (the low ones)."""
        if self.spectrum is None or time.monotonic() - self.spectrum_received > self.STALE:
            return [self.DB_LOW] * count
        magnitudes, rate = self.spectrum
        width = rate / 2 / len(magnitudes)          # Hz a band
        low, high = (math.log2(f) for f in self.FREQUENCIES)
        bars = []
        for index in range(count):
            f0, f1 = 2 ** (low + (high - low) * index / count), 2 ** (low + (high - low) * (index + 1) / count)
            i0, i1 = f0 / width, f1 / width
            if i1 - i0 < 1:
                centre = min(len(magnitudes) - 1.001, max(0.0, (i0 + i1) / 2 - 0.5))
                below = int(centre)
                db = magnitudes[below] + (magnitudes[below + 1] - magnitudes[below]) * (centre - below)
            else:
                db = max(magnitudes[int(i0):min(len(magnitudes), int(math.ceil(i1)))])
            bars.append(db + self.TILT * math.log2(math.sqrt(f0 * f1) / 1000))
        return bars

    def _tick_spectrum(self, now, elapsed):
        count = self._bar_count()
        target = self._spectrum_bars(count)
        if len(self.bars) != count:
            self.bars = [self.DB_LOW] * count
            self.bar_peaks = [(self.DB_LOW, now)] * count
        fall = math.exp(-elapsed / self.RELEASE)
        changed = False
        for index, value in enumerate(target):
            value = max(self.DB_LOW, value)
            old = self.bars[index]
            new = value if value > old else value + (old - value) * fall
            if abs(new - old) > 0.05:
                changed = True
            self.bars[index] = new
            peak, since = self.bar_peaks[index]
            if new >= peak:
                self.bar_peaks[index] = (new, now)
            elif now - since > self.HOLD * 0.5 and peak > self.DB_LOW:
                self.bar_peaks[index] = (max(self.DB_LOW, peak - 24 * elapsed), since)
                changed = True
        return changed

    def _tick(self):
        if not on_screen(self):         # minimized, covered: nothing computed nor drawn (woken by _wake, the window's watch)
            self.timer.stop()
            return
        now = time.monotonic()
        elapsed, self.last = now - self.last, now
        busy = False
        if self.style == 'spectrum' and self._tick_spectrum(now, elapsed):
            self.update()
            busy = True
        fall = math.exp(-elapsed / self.RELEASE)
        if now - self.received > self.STALE:
            self.target = [self.FLOOR, self.FLOOR]
        changed = False
        for channel in range(2):
            target = self.target[channel]
            value = self.rms[channel]
            new = target if target > value else target + (value - target) * fall
            if abs(new - value) > 0.01:
                changed = True
            self.rms[channel] = new
            level, since = self.peaks[channel]
            if now - since > self.HOLD and level > self.FLOOR:
                self.peaks[channel] = (max(self.FLOOR, level - 30 * elapsed), since)
                changed = True
        loudness = max(self.rms)
        if loudness > -40:      # not in the silences and fades: they would turn it all the way up
            target = min(self.TRIM_RANGE[1], max(self.TRIM_RANGE[0], loudness + self.HEADROOM))
            speed = self.TRIM_UP if target > self.reference else self.TRIM_DOWN
            self.reference += (target - self.reference) * min(1.0, elapsed / speed)
        silent = all(target <= self.FLOOR for target in self.target)
        if self.style == 'needles':     # only the needles move: their window redrawn, nothing else of the widget
            if self._tick_needles(elapsed) or any(now - lit < 0.6 for lit in self.peak_lit):
                window, stacked = self._needles_window(self.width(), self.height())
                self.update(window.adjusted(-4, -4, 4, 4).toAlignedRect())
            elif silent and not busy and not changed:
                self.timer.stop()       # at rest: woken by the next levels (set_levels, set_spectrum)
            return
        if changed:
            self.update()
        elif silent and not busy:
            self.timer.stop()           # at rest: woken by the next levels (set_levels, set_spectrum)

    # the needles move as a VU meter's movement (as the amplifier's, amp.py): a mass on a spring following the
    # latest level, there in about 300 ms, a hair past it and back; not the bars' smoothed level
    SPRING, DAMPING = 16.0, 0.78

    def _tick_needles(self, elapsed):
        steps = max(1, math.ceil(min(elapsed, 0.1) / 0.004))       # small steps: the spring stays stable
        dt = min(elapsed, 0.1) / steps
        moved = False
        for channel in range(2):
            level = self.target[channel]
            goal = self._needle_ratio(level - self.reference) if level > self.FLOOR else self._needle_ratio(self.VU_MIN - 2)
            position, speed = self.needles[channel], self.needle_speeds[channel]
            for _ in range(steps):
                speed += (self.SPRING ** 2 * (goal - position) - 2 * self.DAMPING * self.SPRING * speed) * dt
                position += speed * dt
            if abs(position - self.needles[channel]) > 0.0004 or abs(speed) > 0.002:
                moved = True
            self.needles[channel], self.needle_speeds[channel] = position, speed
            if position >= self._needle_ratio(self.PEAK_VU):      # the PEAK lamp: the needle well into the red
                self.peak_lit[channel] = time.monotonic()
        return moved

    def _ratio(self, db):
        return (min(0.0, max(self.FLOOR, db)) - self.FLOOR) / -self.FLOOR

    def paintEvent(self, event):
        painter = QPainter(self)
        font = QFont(self.font())
        font.setPointSizeF(font.pointSizeF() * 0.85)
        if self.style == 'spectrum':
            self._paint_spectrum_cached(painter, font)
            if self.unlit:
                self._dim_out(painter, QRectF(self.rect()))
            return
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.fillRect(self.rect(), self.colors[0])
        painter.setFont(font)
        left, top = self._frame()
        painter.translate(left, top)        # room around the meter (the needles keep their own)
        getattr(self, f'_paint_{self.style}', self._paint_bars)(painter)
        if self.unlit and self.style != 'needles':
            self._dim_out(painter, QRectF(self.rect()).translated(-left, -top))

    # room around the meters, as around the needles (NEEDLES_BORDER): not edge to edge; none in the amplifier's
    # meter window (framed False), which is their frame
    framed = True

    def _frame(self, width=None):
        if not self.framed or self.style == 'needles':
            return 0.0, 0.0
        width = self.width() if width is None else width
        return max(12.0, width * self.NEEDLES_BORDER), max(12.0, width * 0.05)

    def _aw(self):
        return self.width() - 2 * self._frame()[0]

    def _ah(self):
        return self.height() - 2 * self._frame()[1]

    @staticmethod
    def _colors(gradient, start, end):
        for db, color in ((-60, '#2e8f6c'), (-18, '#8fe3c0'), (-9, '#ffcf7a'), (-3, '#e2683c'), (0, '#ff3b30')):
            gradient.setColorAt((db + 60) / 60, QColor(color))

    def _paint_bars(self, painter):
        margin = 36
        compact = self._ah() < 220       # short (the amplifier's meter window): the scale only, under the bars
        bar = min(46.0, (self._ah() - (56 if compact else 120)) / (2.8 if compact else 3))
        total = bar * 2 + bar * 0.8
        top = (self._ah() - total) / 2
        width = self._aw() - 2 * margin
        gradient = QLinearGradient(margin, 0, margin + width, 0)
        self._colors(gradient, margin, margin + width)
        for channel, label in enumerate(('L', 'R')):
            rect = QRectF(margin, top + channel * bar * 1.8, width, bar)
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor('#1c2029'))
            painter.drawRoundedRect(rect, 4, 4)
            if compact:         # the amplifier's: a row of LEDs, as the LED ladders (lit, the peak, the others dark)
                self._led_row(painter, rect, channel)
            else:
                painter.setBrush(gradient)
                painter.drawRoundedRect(QRectF(rect.left(), rect.top(), width * self._ratio(self.rms[channel]), rect.height()), 4, 4)
            if self.peaks[channel][0] > self.FLOOR and not compact:
                x = rect.left() + width * self._ratio(self.peaks[channel][0])
                painter.fillRect(QRectF(x - 2, rect.top(), 3, rect.height()), QColor('#ffffff'))
            painter.setPen(self.colors[2])
            painter.drawText(QRectF(rect.left() - 28, rect.top(), 22, rect.height()), Qt.AlignmentFlag.AlignCenter, label)
        painter.setPen(QPen(self.colors[2], 1))
        for db in (-60, -50, -40, -30, -20, -12, -6, -3, 0):
            x = margin + width * self._ratio(db)
            painter.drawLine(QPointF(x, top - 6), QPointF(x, top - 2))
            painter.drawText(QRectF(x - 20, top + total + 6, 40, 20), Qt.AlignmentFlag.AlignCenter, str(db))
        if compact:
            return
        values = ' / '.join(f'{v:.0f}' if v > self.FLOOR else '-∞' for v in self.rms)
        painter.drawText(QRectF(0, top + total + 34, self._aw(), 20), Qt.AlignmentFlag.AlignCenter, f'{values} dBFS RMS')

    def _led_row(self, painter, rect, channel):
        segments = 40
        step = rect.width() / segments
        lit = self._ratio(self.rms[channel]) * segments
        peak = int(self._ratio(self.peaks[channel][0]) * segments - 0.001) if self.peaks[channel][0] > self.FLOOR else -1
        for index in range(segments):
            db = self.FLOOR + (index + 1) * -self.FLOOR / segments
            color = QColor('#5cdc9e') if db <= -18 else QColor('#ffcc55') if db <= -6 else QColor('#f4574a')
            if not (index < lit or index == peak):
                color = QColor(color.red() * 22 // 100, color.green() * 22 // 100, color.blue() * 22 // 100)
            painter.fillRect(QRectF(rect.left() + index * step + 1, rect.top() + 1, step - 2, rect.height() - 2), color)

    # the needles: the amplifier's meters (vufaces.py), one face for both channels lit from behind, as big as the
    # widget allows at the face's proportions; side by side, or stacked in a narrow column (the dock)
    NEEDLES_MARGIN = 12         # at the least, around the window
    NEEDLES_BORDER = 0.08       # of the width, at each side (the window not edge to edge: room around it)
    NEEDLES_STACKED = 520       # px wide, under it: stacked

    def _needles_margin(self, width):
        return max(self.NEEDLES_MARGIN, width * self.NEEDLES_BORDER)

    def _needles_window(self, width, height=None):
        margin = self._needles_margin(width)
        stacked = width < self.NEEDLES_STACKED
        # the window's width to its height: two faces (side by side or stacked) and the bezel's thin gaps
        aspect = self.FACE_ASPECT / 2 * 0.97 if stacked else 2 * self.FACE_ASPECT / 0.97
        window_width = width - 2 * margin
        if height is not None:
            window_width = min(window_width, (height - 2 * margin) * aspect)
        window_height = window_width / aspect
        left = (width - window_width) / 2
        top = ((height if height is not None else window_height + 2 * margin) - window_height) / 2
        return QRectF(left, top, window_width, window_height), stacked

    _needles_cache = None       # (key, the meter window drawn without its needles): its faces drawn once, not each frame

    def _paint_needles(self, painter):
        window, stacked = self._needles_window(self.width(), self.height())
        faces = self._face_rects(window, stacked)
        ratio = self.devicePixelRatioF()
        bounds = window.adjusted(-4, -4, 4, 4).toAlignedRect()
        key = (bounds.x(), bounds.y(), bounds.width(), bounds.height(), stacked, ratio)
        if self._needles_cache is None or self._needles_cache[0] != key:
            image = QImage(int(bounds.width() * ratio), int(bounds.height() * ratio), QImage.Format.Format_ARGB32_Premultiplied)
            image.setDevicePixelRatio(ratio)
            image.fill(Qt.GlobalColor.transparent)
            cached = QPainter(image)
            cached.setRenderHint(QPainter.RenderHint.Antialiasing)
            cached.setRenderHint(QPainter.RenderHint.TextAntialiasing)
            cached.setFont(painter.font())
            cached.translate(-bounds.x(), -bounds.y())
            self._draw_meter_window(cached, window, faces)
            cached.end()
            self._needles_cache = (key, image)
        painter.drawImage(bounds.topLeft(), self._needles_cache[1])
        for channel, face in enumerate(faces):
            self._draw_needle(painter, face, self.needles[channel], time.monotonic() - self.peak_lit[channel] < 0.35)
        if self.unlit:
            self._darken(painter, window)

    def _paint_leds(self, painter):
        segments = 30
        margin = 12
        height = self._ah() - 2 * margin - 20
        step = height / segments
        width = min(90.0, self._aw() / 6)
        centre = self._aw() / 2
        for channel, label in enumerate(('L', 'R')):
            left = centre + (-width - 30 if channel == 0 else 30)
            if self.colors[0].lightness() >= 128:       # a light theme: the ladder on a dark panel, as the bars
                painter.save()
                painter.setPen(Qt.PenStyle.NoPen)
                painter.setBrush(QColor('#1c2029'))
                painter.drawRoundedRect(QRectF(left - 4, margin - 3, width + 8, height + 6), 4, 4)
                painter.restore()
            lit = self._ratio(self.rms[channel]) * segments
            peak = int(self._ratio(self.peaks[channel][0]) * segments - 0.001) if self.peaks[channel][0] > self.FLOOR else -1
            for index in range(segments):
                db = self.FLOOR + (index + 1) * -self.FLOOR / segments
                # lit: bright but soft LED colours (between the pastel ones and full saturation); off: the same, dark
                color = QColor('#5cdc9e') if db <= -18 else QColor('#ffcc55') if db <= -6 else QColor('#f4574a')
                if not (index < lit or index == peak):
                    color = QColor(color.red() * 22 // 100, color.green() * 22 // 100, color.blue() * 22 // 100)
                rect = QRectF(left, margin + height - (index + 1) * step + 1.5, width, step - 3)
                painter.fillRect(rect, color)
            painter.setPen(self.colors[2])
            painter.drawText(QRectF(left, margin + height + 2, width, 18), Qt.AlignmentFlag.AlignCenter, label)
        painter.setPen(self.colors[2])
        line = painter.fontMetrics().height() * 0.9
        last = None         # short (the dock): the numbers that would overlap the one above left out
        for db in (0, -6, -12, -18, -30, -40, -50, -60):
            y = margin + height - self._ratio(db) * height
            if last is not None and y - last < line:
                continue
            painter.drawText(QRectF(centre - 24, y - 8, 48, 16), Qt.AlignmentFlag.AlignCenter, str(db))
            last = y


    def _spectrum_geometry(self, count):
        """(side, label size, labels shown, top, bottom, step, gap) of count bars, in the frame's coordinates."""
        side = 12.0
        label = max(6.0, min(11.0, self._ah() * 0.05))
        labels = self._ah() >= 120
        top, bottom = 10.0, self._ah() - (label * 2.2 if labels else 8.0)
        step = (self._aw() - 2 * side) / count
        return side, label, labels, top, bottom, step, max(1.0, step * 0.18)

    # the spectrum drawn from two pictures made once (per size, count of bars and font): the background (the empty
    # slots, the frequencies) and every bar lit full height; each frame the background, then of each bar the part of
    # the lit one up to its level (a copy of pixels, no gradient filled, no antialiasing), and the peaks
    _spectrum_cache = None

    def _paint_spectrum_cached(self, painter, font):
        count = len(self.bars) or self._bar_count()
        left, top = self._frame()
        ratio = self.devicePixelRatioF()
        key = (self.width(), self.height(), ratio, count, left, top, font.key())
        if self._spectrum_cache is None or self._spectrum_cache[0] != key:
            pictures = []
            for mode in ('empty', 'full'):
                image = QImage(max(1, round(self.width() * ratio)), max(1, round(self.height() * ratio)),
                               QImage.Format.Format_ARGB32_Premultiplied)
                image.setDevicePixelRatio(ratio)
                image.fill(self.colors[0] if mode == 'empty' else Qt.GlobalColor.transparent)
                cached = QPainter(image)
                cached.setRenderHint(QPainter.RenderHint.Antialiasing)
                cached.setRenderHint(QPainter.RenderHint.TextAntialiasing)
                cached.setFont(font)
                cached.translate(left, top)
                self._paint_spectrum(cached, count=count, mode=mode)
                cached.end()
                pictures.append(image)
            self._spectrum_cache = (key, *pictures)
        _, back, lit = self._spectrum_cache
        painter.drawImage(QPointF(0, 0), back)
        bars = self.bars or [self.DB_LOW] * count
        peaks = self.bar_peaks or [(self.DB_LOW, 0.0)] * count
        side, _, _, slot_top, bottom, step, gap = self._spectrum_geometry(count)
        span = self.DB_HIGH - self.DB_LOW
        height = bottom - slot_top
        width = step - gap
        white = QColor('#e8eaf0')
        # the lit picture drawn whole, clipped to each bar's part up to its level (no source rectangle: a Retina
        # screen's device pixels against the picture's drew them elsewhere, a red row under the frequencies)
        from PyQt6.QtGui import QPainterPath
        clip = QPainterPath()
        for index in range(count):
            x = left + side + index * step + gap / 2
            level = bottom - max(0.0, min(1.0, (bars[index] - self.DB_LOW) / span)) * height
            if level < bottom:
                clip.addRect(QRectF(x, top + level, width, bottom - level))
        if not clip.isEmpty():
            painter.save()
            painter.setClipPath(clip)
            painter.drawImage(QPointF(0, 0), lit)
            painter.restore()
        for index in range(count):
            x = left + side + index * step + gap / 2
            peak = bottom - max(0.0, min(1.0, (peaks[index][0] - self.DB_LOW) / span)) * height
            if peak < bottom - 1:
                painter.fillRect(QRectF(x, top + peak - 1, width, 2), white)

    def _paint_spectrum(self, painter, count=None, mode='live'):
        """mode 'live': as it is now; 'empty': the slots and the frequencies only; 'full': only the bars, all lit."""
        count = count or len(self.bars) or self._bar_count()
        bars = [self.DB_HIGH] * count if mode == 'full' else (self.bars if mode == 'live' and self.bars else [self.DB_LOW] * count)
        peaks = self.bar_peaks if mode == 'live' and self.bar_peaks else [(self.DB_LOW, 0.0)] * count
        side, label, labels, top, bottom, step, gap = self._spectrum_geometry(count)
        height = bottom - top
        # the LED colours (_paint_leds) up the height: green, then amber, red at the top
        gradient = QLinearGradient(0, bottom, 0, top)
        gradient.setColorAt(0.0, QColor('#2e8f6c'))
        gradient.setColorAt(0.55, QColor('#5cdc9e'))
        gradient.setColorAt(0.8, QColor('#ffcc55'))
        gradient.setColorAt(1.0, QColor('#f4574a'))
        brush = QBrush(gradient)
        span = self.DB_HIGH - self.DB_LOW

        def y(db):
            return bottom - max(0.0, min(1.0, (db - self.DB_LOW) / span)) * height
        painter.setPen(Qt.PenStyle.NoPen)
        for index in range(count):
            x = side + index * step + gap / 2
            if mode != 'full':
                painter.fillRect(QRectF(x, top, step - gap, height), QColor('#1a1e26'))     # the empty slot
            level = y(bars[index])
            if level < bottom:
                painter.fillRect(QRectF(x, level, step - gap, bottom - level), brush)
            peak = y(peaks[index][0])
            if peak < bottom - 1:
                painter.fillRect(QRectF(x, peak - 1, step - gap, 2), QColor('#e8eaf0'))
        if not labels or mode == 'full':
            return
        font = QFont(painter.font())
        font.setPixelSize(round(label))
        painter.setFont(font)
        painter.setPen(self.colors[2])
        low, high = (math.log2(f) for f in self.FREQUENCIES)
        width = self._aw() - 2 * side
        for frequency, text in self.LABELS:
            x = side + (math.log2(frequency) - low) / (high - low) * width
            painter.drawText(QRectF(x - label * 2, bottom + label * 0.4, label * 4, label * 1.6), Qt.AlignmentFlag.AlignCenter, text)


class LyricsStrip(QWidget):
    """A few lines of the lyrics, the one sung in the middle, under the VU meter. Synced lyrics by their time
    stamps; plain ones by where the song is (the line at the same fraction of the text: approximate). Hidden when
    there are none. A- and A+ at its bottom right: its font smaller or bigger (ui.conf: visuals/lyrics_scale, the
    same for every strip; at first 1.5 times the window's font)."""

    LINES = 3
    BEFORE = None               # lines shown before the one sung (None: as many as after it)
    SCALE = 1.5                 # the font: this many times the window's, at first
    SCALES = (0.6, 4.0)         # the least and the most
    STEP = 1.12
    _strips = []                # every strip: a change shown in all of them

    def __init__(self, parent=None):
        super().__init__(parent)
        LyricsStrip._strips.append(self)
        self.destroyed.connect(lambda: LyricsStrip._strips.remove(self) if self in LyricsStrip._strips else None)
        self.buttons = []
        for text, factor, tip in (('A−', 1 / self.STEP, 'Smaller lyrics'), ('A+', self.STEP, 'Bigger lyrics')):
            button = QToolButton(self)
            button.setText(text)
            button.setToolTip(tip)
            button.setAutoRaise(True)
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            button.setCursor(Qt.CursorShape.PointingHandCursor)
            button.clicked.connect(lambda checked=False, factor=factor: self._rescale(factor))
            self.buttons.append(button)
        self.timed = None       # [(seconds, line)]
        self.plain = None       # [line]
        self.duration = 0.0
        self.current = -1
        self.setAutoFillBackground(True)
        self.set_colors(BACKGROUND, TEXT, DIM)
        self.hide()

    def set_colors(self, background, text, dim):
        self.colors = background, text, dim
        palette = self.palette()
        palette.setColor(self.backgroundRole(), background)
        self.setPalette(palette)
        for button in self.buttons:
            button.setStyleSheet(f'QToolButton {{ color: {dim.name()}; border: none; padding: 1px 4px; }}'
                                 f'QToolButton:hover {{ color: {text.name()}; }}')
        self.update()

    @classmethod
    def scale(cls):
        return util.settings().value('visuals/lyrics_scale', cls.SCALE, type=float)

    def _font(self):
        font = QFont(self.font())
        font.setPointSizeF(font.pointSizeF() * self.scale())
        return font

    def _rescale(self, factor):
        scale = max(self.SCALES[0], min(self.SCALES[1], self.scale() * factor))
        util.settings().setValue('visuals/lyrics_scale', scale)
        for strip in LyricsStrip._strips:       # each laid out again where it is (its height follows its font)
            strip.updateGeometry()
            parent = strip.parentWidget()
            if parent is not None:
                QApplication.sendEvent(parent, QResizeEvent(parent.size(), parent.size()))
                parent.update()
            strip.update()

    def resizeEvent(self, event):
        x = self.width() - 6
        for button in reversed(self.buttons):     # bottom right: A- A+
            button.adjustSize()
            x -= button.width()
            button.move(x, self.height() - button.height() - 4)

    def sizeHint(self):
        from PyQt6.QtCore import QSize
        from PyQt6.QtGui import QFontMetrics
        return QSize(200, int(QFontMetrics(self._font()).height() * (self.LINES * 1.6 + 1)))

    def show_track(self, track):
        self.timed = self.plain = None
        self.current = -1
        text = _lyrics_of(track)[0] if track is not None else None
        if text:
            from cutemusic.transcribe import sentence_case
            self.timed = parse_lrc(text)
            if self.timed:          # (each phrase begun with a capital)
                self.timed = [(seconds, sentence_case(words)) for seconds, words in self.timed]
            if not self.timed:
                self.plain = [line.strip() for line in text.splitlines() if line.strip()]
        self.duration = (track.get('duration') or 0.0) if track is not None else 0.0
        self.setVisible(bool(self.timed or self.plain))
        self.update()

    def set_position(self, seconds, duration=0.0):
        if duration:
            self.duration = duration
        current = -1
        if self.timed:
            for index, (start, words) in enumerate(self.timed):
                if start > seconds + 0.15:
                    break
                current = index
        elif self.plain and self.duration:
            current = min(len(self.plain) - 1, int(seconds / self.duration * len(self.plain)))
        # the song over (its last second), or its last line sung and held as long as a line lasts: no lyrics left
        ended = bool(self.duration) and seconds >= self.duration - 1.0
        if self.timed and current == len(self.timed) - 1:
            starts = [start for start, words in self.timed]
            gaps = sorted(b - a for a, b in zip(starts, starts[1:]) if b > a)
            line = gaps[len(gaps) // 2] if gaps else 5.0
            ended = ended or seconds > starts[-1] + min(10.0, max(4.0, line * 1.5))
        if ended:
            current = len(self._lines())        # past the last line: none of them in the rows (paintEvent)
        if current != self.current:
            self.current = current
            self.update()

    def _lines(self):
        return [words for start, words in self.timed] if self.timed else (self.plain or [])

    def paintEvent(self, event):
        painter = QPainter(self)
        background, text, dim = self.colors
        painter.fillRect(self.rect(), background)
        lines = self._lines()
        if not lines:
            return
        # the lines over A- A+, not across them (a narrow strip, the dock's: they would run into the last line)
        below = max((button.sizeHint().height() for button in self.buttons), default=0) + 4
        height = max(1.0, self.height() - below) / self.LINES
        middle = self.LINES // 2 if self.BEFORE is None else self.BEFORE
        for row in range(self.LINES):
            index = self.current + row - middle
            if self.current >= len(lines) or not 0 <= index < len(lines):
                continue
            font = self._font()
            if row == middle:
                font.setPointSizeF(font.pointSizeF() * 1.3)
                font.setBold(True)
            painter.setFont(font)
            painter.setPen(text if row == middle else dim)
            rect = QRectF(16, row * height, self.width() - 32, height)
            painter.drawText(rect, Qt.AlignmentFlag.AlignCenter,
                             painter.fontMetrics().elidedText(lines[index] or '♪', Qt.TextElideMode.ElideRight, int(rect.width())))


class _Body(QWidget):
    """The meter with the lyrics right under it, the two centred together in the height (each style at its own height)."""

    def __init__(self, page):
        super().__init__(page)
        self.page = page
        self.setAutoFillBackground(True)
        self.set_background(BACKGROUND)

    def set_background(self, background):
        palette = self.palette()
        palette.setColor(self.backgroundRole(), background)
        self.setPalette(palette)

    def resizeEvent(self, event):
        self.arrange()

    def arrange(self):
        meter, lyrics = getattr(self.page, 'meter', None), getattr(self.page, 'lyrics', None)
        if meter is None or lyrics is None:
            return
        width, height = self.width(), self.height()
        below = lyrics.sizeHint().height() if lyrics.isVisibleTo(self) else 0
        drawn = meter.content_height(width, height - below)
        top = max(0, (height - drawn - below) // 2)
        meter.setGeometry(0, top, width, drawn)
        lyrics.setGeometry(0, top + drawn, width, below)
        lava = getattr(self.page, 'lava', None)
        if lava is not None and lava.isVisibleTo(self):        # the lava lamp: the whole page, its own lyrics in it
            lava.setGeometry(0, 0, width, height)
            lava.raise_()


class VUPage(QWidget):
    """The VU meter, the lyrics being sung under it, and its styles; the last of them the lava lamp (the whole page,
    ui.conf: visuals/vu_lava)."""

    STYLES = VU_STYLES + [('lava', 'Lava lamp')]
    lamp_shown = pyqtSignal(bool)       # the lava lamp shown (dark whatever the theme) or a meter

    def __init__(self, parent=None):
        super().__init__(parent)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)
        self.body = _Body(self)
        self.meter = VUMeter(self.body)
        self.lyrics = LyricsStrip(self.body)
        from cutemusic.lava import LavaLamp
        self.lava = LavaLamp(self.body)
        self.lava.hide()
        layout.addWidget(self.body, 1)
        bar = QWidget()
        bar.setAutoFillBackground(True)
        row = QHBoxLayout(bar)
        row.setContentsMargins(8, 4, 8, 8)
        row.setSpacing(0)
        row.addStretch(1)
        self.buttons = QButtonGroup(self)
        buttons = []
        small = QFont(self.font())
        small.setPointSizeF(small.pointSizeF() * 0.85)      # a tad smaller than the view's (Cover, Lyrics, VU meter)
        for index, (name, label) in enumerate(self.STYLES):
            button = QPushButton(label)
            button.setFont(small)
            button.setProperty('vu_style', name)        # (its icon: retheme)
            button.setIconSize(QSize(14, 14))
            button.setCheckable(True)
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            button.setFixedWidth(max(64, button.fontMetrics().horizontalAdvance(label) + 26 + 18))
            self.buttons.addButton(button, index)
            row.addWidget(button)
            buttons.append(button)
        make_segmented('vu-styles', *buttons)
        row.addStretch(1)
        layout.addWidget(bar)
        self.style_bar = bar        # (hidden in full screen)
        self.retheme()
        self.buttons.idClicked.connect(self._clicked)
        self.meter.style_changed.connect(self._style_changed)
        style = util.settings().value('visuals/vu_style', 'bars', type=str)
        self.meter.set_style(style if style in dict(VU_STYLES) else 'bars')
        self.show_lava(util.settings().value('visuals/vu_lava', False, type=bool))

    def colors(self):
        """(background, text, dim text): the theme's; the lava lamp glows in the dark."""
        return (BACKGROUND, TEXT, DIM) if self.lava.isVisibleTo(self) else themed()

    def retheme(self):
        """The theme as it is now, or the lamp shown or not: behind the meter, the lyrics, the styles' buttons."""
        colors = self.colors()
        if colors == getattr(self, '_colors', None):
            return
        self._colors = colors
        background, text, dim = colors
        self.body.set_background(background)
        self.meter.set_colors(*colors)
        self.lyrics.set_colors(*colors)
        # the style buttons are drawn from the window and text colours: those of this bar
        palette = QPalette(QApplication.palette())
        palette.setColor(palette.ColorRole.Window, background)
        palette.setColor(palette.ColorRole.ButtonText, text)
        palette.setColor(palette.ColorRole.WindowText, text)
        self.style_bar.setPalette(palette)
        for button in self.buttons.buttons():
            set_line_icon(button, button.property('vu_style'), text)

    def _clicked(self, index):
        name = self.STYLES[index][0]
        if name == 'lava':
            self.show_lava(True)
        else:
            self.show_lava(False)
            self.meter.set_style(name)

    def show_lava(self, on):
        self.lava.setVisible(on)
        util.settings().setValue('visuals/vu_lava', bool(on))
        self.retheme()
        self.lamp_shown.emit(bool(on))
        self.body.arrange()
        self._style_changed('lava' if on else self.meter.style)

    def _style_changed(self, style):
        if style != 'lava' and self.lava.isVisibleTo(self):
            return      # (the meter's style changed under the lamp: the lamp's pill stays checked)
        self.buttons.button([name for name, label in self.STYLES].index(style)).setChecked(True)
        util.settings().setValue('visuals/vu_style', style)
        self.body.arrange()

    def show_track(self, track):
        self.lyrics.show_track(track)
        self.body.arrange()


class VisualPane(QWidget):
    """The cover, the lyrics, the VU meter (the lava lamp one of its styles) or the amplifier."""

    page_changed = pyqtSignal(str)
    browser_wanted = pyqtSignal()       # the Browser pill: the music browser shown again
    windowed_wanted = pyqtSignal()      # the restore button (in full screen): back to a window
    full_screen_wanted = pyqtSignal()   # the full screen button (in a window)

    def __init__(self, parent=None):
        super().__init__(parent)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 6, 6, 6)
        self.bar = QWidget()        # the views' buttons (hidden in full screen while the mouse rests)
        bar = QHBoxLayout(self.bar)
        bar.setContentsMargins(0, 0, 0, 0)
        bar.setSpacing(0)
        bar.addStretch(1)
        # Browser: a pill of its own left of Cover, there only while the music browser is hidden (set_browser_shown)
        self.browser_pill = QPushButton('Browser')
        set_line_icon(self.browser_pill, 'folder')
        self.browser_pill.setIconSize(QSize(16, 16))
        self.browser_pill.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.browser_pill.setToolTip('Show the music browser (Ctrl+B)')
        make_segmented('browser', self.browser_pill)
        self.browser_pill.clicked.connect(self.browser_wanted)
        self.browser_pill.hide()
        bar.addWidget(self.browser_pill)
        self.browser_gap = QWidget()
        self.browser_gap.setFixedWidth(10)
        self.browser_gap.hide()
        bar.addWidget(self.browser_gap)
        self.buttons = QButtonGroup(self)
        self.views = {}
        self.stack = QStackedWidget()
        from cutemusic.amp import AmpView
        from cutemusic.mixer import MixerView
        self.cover, self.lyrics, self.vu_page, self.amp = CoverView(), LyricsView(), VUPage(), AmpView()
        self.song_info = SongInfo()      # under the pages, whichever is shown
        self.mixer = MixerView()
        self.lava = self.vu_page.lava
        self.vu = self.vu_page.meter
        buttons = []
        for index, ((key, label), view) in enumerate(zip(PAGES, (self.cover, self.lyrics, self.vu_page, self.amp, self.mixer))):
            button = QPushButton(label)
            set_line_icon(button, key)
            button.setIconSize(QSize(16, 16))
            button.setCheckable(True)
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            self.buttons.addButton(button, index)
            bar.addWidget(button)
            buttons.append(button)
            self.stack.addWidget(view)
        make_segmented('pages', *buttons)
        bar.addStretch(1)
        # full screen and back (as View -> Full screen, Esc): at the right edge of the pages' row, its arrows out in a
        # window, in in full screen (the row shown there while the mouse moves, as the pages' buttons)
        self.full_screen_button = QToolButton()
        set_line_icon(self.full_screen_button, 'fullscreen', DIM)
        self.full_screen_button.setIconSize(QSize(20, 20))
        self.full_screen_button.setToolTip('Full screen (Ctrl+F)' if sys.platform != 'darwin' else 'Full screen (Cmd+F)')
        self.full_screen_button.setAutoRaise(True)
        self.full_screen_button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.full_screen_button.setCursor(Qt.CursorShape.PointingHandCursor)
        self.full_screen_button.setStyleSheet('QToolButton { border: none; padding: 2px; }')
        self.full_screen = False
        self.full_screen_button.clicked.connect(lambda: self.windowed_wanted.emit() if self.full_screen else self.full_screen_wanted.emit())
        bar.addWidget(self.full_screen_button)
        # as wide at the left end: the pages' buttons stay centred
        self.full_screen_balance = QWidget()
        self.full_screen_balance.setFixedWidth(self.full_screen_button.sizeHint().width())
        bar.insertWidget(0, self.full_screen_balance)
        layout.addWidget(self.bar)
        layout.addWidget(self.stack, 1)
        layout.addWidget(self.song_info)
        self.buttons.idClicked.connect(self.show_page)
        self.vu_page.lamp_shown.connect(lambda on: self.retheme())
        settings = util.settings()
        page = settings.value('visuals/page', 'amp', type=str)        # the first time: the amplifier
        if page == 'lava':      # (a page once, a VU meter style now)
            page = 'vu'
            self.vu_page.show_lava(True)
        self.show_page(next((i for i, (key, label) in enumerate(PAGES) if key == page), 0))

    def set_full_screen(self, on):
        """The full screen button as it is: arrows in (back to a window) in full screen, out in a window."""
        self.full_screen = bool(on)
        set_line_icon(self.full_screen_button, 'windowed' if on else 'fullscreen', DIM)
        self.full_screen_button.setToolTip('Leave full screen (Esc)' if on else
                                           'Full screen (Ctrl+F)' if sys.platform != 'darwin' else 'Full screen (Cmd+F)')

    def set_browser_shown(self, shown):
        """The music browser shown (no pill) or hidden (the pill, to bring it back)."""
        self.browser_pill.setVisible(not shown)
        self.browser_gap.setVisible(not shown)

    def surround(self):
        """The background of the view shown."""
        return self._page_colors()[0]

    def _page_colors(self):
        """The amplifier, the VU meter and the lyrics follow the theme, the others (and the lava lamp) are dark."""
        page = self.stack.currentWidget()
        return themed() if page in (self.amp, self.lyrics) else self.vu_page.colors() if page is self.vu_page else (BACKGROUND, TEXT, DIM)

    def retheme(self):
        """The theme or the page changed: around the amplifier and the VU meter, the lyrics, the file info under the page."""
        self.amp.retheme()
        self.vu_page.retheme()
        self.lyrics.retheme()
        background, text, dim = self._page_colors()
        self.song_info.set_colors(background, dim)

    def changeEvent(self, event):
        super().changeEvent(event)
        if event.type() == event.Type.PaletteChange and hasattr(self, 'song_info'):
            self.retheme()

    def show_page(self, index):
        self.stack.setCurrentIndex(index)
        self.retheme()
        self.buttons.button(index).setChecked(True)
        util.settings().setValue('visuals/page', PAGES[index][0])
        self.page_changed.emit(PAGES[index][0])

    def next_page(self):
        self.show_page((self.stack.currentIndex() + 1) % len(PAGES))

    def show_track(self, track):
        self.cover.show_track(track)
        self.lyrics.show_track(track)
        self.song_info.show_track(track)
        self.vu_page.show_track(track)
        self.amp.show_track(track)
        self.lava.show_track(track)

    def lyrics_added(self, track, seconds, duration):
        """More lines of the transcript of the song shown: in the Lyrics view and the strips (the cover as it is)."""
        self.lyrics.lines_added()
        for view in (self.vu_page, self.amp, self.lava):
            view.show_track(track)
        self.set_position(seconds, duration)

    def set_position(self, seconds, duration=0.0):
        self.lyrics.set_position(seconds)
        self.vu_page.lyrics.set_position(seconds, duration)
        self.amp.set_position(seconds, duration)
        self.lava.set_position(seconds, duration)

    def set_levels(self, rms, peak):
        self.vu.set_levels(rms, peak)
        self._music_levels = (time.monotonic(), rms, peak) if rms else None
        self._feed_amp()
        self.mixer.set_music_levels(rms, peak)
        self.lava.set_levels(rms, peak)

    # The amplifier's meters: what it plays, the music and, the mixer on, what the mixer plays there too (the mics
    # heard with TO AMPLIFIER, Blink's call, an app's sound heard through the mixer), summed as their powers add up

    HEARD_FRESH = 0.3       # s: a source's last levels count this long (then it is taken as gone quiet)

    _music_levels = None
    _heard = None

    def set_unlit(self, on):
        """The music plays, its levels nowhere: the meters' lamps off; the amplifier's on while the mixer moves it."""
        self.vu.set_unlit(on)
        self.amp.set_unlit(on and not self._heard)

    def set_heard_levels(self, key, rms):
        """A mixer input's levels as played on the amplifier's output (rms dB per channel); [] not heard there."""
        if self._heard is None:
            self._heard = {}
        if rms:
            self._heard[key] = (time.monotonic(), rms)
        elif self._heard.pop(key, None) is None:
            return
        self._feed_amp()

    def _feed_amp(self):
        now = time.monotonic()
        sources = []        # (rms, peak), dB per channel
        if self._music_levels is not None:
            sources.append((self._music_levels[1], self._music_levels[2]))
        for key, (when, rms) in list((self._heard or {}).items()):
            if now - when > self.HEARD_FRESH:
                del self._heard[key]
            else:
                sources.append((rms, rms))
        if not sources:
            self.amp.set_levels([], [])
            return
        if len(sources) == 1:
            self.amp.set_levels(*sources[0])
            return

        def pair(values):
            values = [v if isinstance(v, (int, float)) and not math.isnan(v) else -200.0 for v in values[:2]]
            return values * 2 if len(values) == 1 else values

        rms = [10 * math.log10(max(1e-20, sum(10 ** (pair(r)[c] / 10) for r, p in sources))) for c in (0, 1)]
        peak = [max(pair(p)[c] for r, p in sources) for c in (0, 1)]
        self.amp.set_levels(rms, peak)
