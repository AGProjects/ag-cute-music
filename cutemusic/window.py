"""The main window: the browser on the left, the visual pane on the right, the transport at the bottom, and the
play queue."""

import json
import os
import random
import re
import sys
import time
import urllib.parse

from PyQt6.QtCore import QEvent, QObject, QSize, Qt, QTimer, QUrl, pyqtSignal
from PyQt6.QtGui import QAction, QActionGroup, QKeySequence, QPalette
from PyQt6.QtWidgets import (QApplication, QFileDialog, QMessageBox, QHBoxLayout, QLabel, QMainWindow, QSlider, QSplitter, QToolButton,
                             QVBoxLayout, QWidget)

from cutemusic import APP_NAME, util
from cutemusic.browser import MODES, Browser, _duration
from cutemusic import library
from cutemusic.history import History, HistoryView
from cutemusic.dock import DockWindow
from cutemusic.icons import refresh_line_icons, set_line_icon, transport_icon
from cutemusic.mpris import MPRIS
from cutemusic.online import Fetcher
from cutemusic.queueview import QueueView
from cutemusic.library import AUDIO_EXTENSIONS, Scanner, Track, music_folder, read_track, set_music_folder
from cutemusic.player import Player
from cutemusic.util import log
from cutemusic.visuals import PAGES, VisualPane


__all__ = ['MainWindow']


class Queue(object):
    """The tracks to play, in order, and the one playing; shuffle plays them in a random order (the one playing
    first), repeat starts again after the last."""

    def __init__(self):
        self.tracks = []
        self.order = []         # indexes into tracks
        self.position = -1      # into order
        self.shuffle = False
        self.repeat = False

    def set(self, tracks, index):
        self.tracks = list(tracks)
        self._reorder(index)

    def _reorder(self, current):
        self.order = list(range(len(self.tracks)))
        if self.shuffle and self.order:
            rest = [i for i in self.order if i != current]
            random.shuffle(rest)
            self.order = ([current] if current >= 0 else []) + rest
            self.position = 0 if current >= 0 else -1
        else:
            self.position = current

    def set_shuffle(self, on):
        self.shuffle = on
        self._reorder(self.order[self.position] if 0 <= self.position < len(self.order) else -1)

    def add(self, tracks, next_up):
        start = len(self.tracks)
        self.tracks += tracks
        new = list(range(start, start + len(tracks)))
        if next_up:
            self.order[self.position + 1:self.position + 1] = new
        else:
            self.order += new

    def insert(self, tracks, position):
        """Tracks put in at position in the play order (-1: the end); the one playing keeps playing."""
        start = len(self.tracks)
        self.tracks += tracks
        new = list(range(start, start + len(tracks)))
        if not 0 <= position <= len(self.order):
            position = len(self.order)
        self.order[position:position] = new
        if position <= self.position:
            self.position += len(new)

    @property
    def current(self):
        return self.tracks[self.order[self.position]] if 0 <= self.position < len(self.order) else None

    def peek(self, step=1):
        position = self.position + step
        if 0 <= position < len(self.order):
            return self.tracks[self.order[position]]
        if self.repeat and self.order:
            return self.tracks[self.order[position % len(self.order)]]
        return None

    def remove(self, indexes):
        """The tracks at indexes (into tracks) out of the queue. The one playing too: then the current one is the
        next one kept (else the one before it; -1 when none is left)."""
        current = self.order[self.position] if 0 <= self.position < len(self.order) else None
        gone = set(indexes)
        if current in gone:
            after = [index for index in self.order[self.position + 1:] if index not in gone]
            before = [index for index in self.order[:self.position] if index not in gone]
            current = after[0] if after else (before[-1] if before else None)
        kept = [index for index in range(len(self.tracks)) if index not in gone]
        renumber = {old: new for new, old in enumerate(kept)}
        self.tracks = [self.tracks[index] for index in kept]
        self.order = [renumber[index] for index in self.order if index in renumber]
        self.position = self.order.index(renumber[current]) if current is not None else -1

    def reorder(self, order):
        """A new play order (the same track indexes); the one playing keeps playing, where it now is."""
        if sorted(order) != sorted(self.order):
            return
        current = self.order[self.position] if 0 <= self.position < len(self.order) else None
        self.order = list(order)
        self.position = self.order.index(current) if current is not None else -1

    def state(self):
        return {'tracks': [dict(track) for track in self.tracks], 'order': self.order, 'position': self.position}

    def restore(self, state):
        tracks = [Track(track) for track in state.get('tracks') or []]
        order = [index for index in state.get('order') or [] if isinstance(index, int) and 0 <= index < len(tracks)]
        position = state.get('position', -1)
        if not tracks or len(order) != len(tracks) or not isinstance(position, int) or not 0 <= position < len(order):
            return False
        self.tracks, self.order, self.position = tracks, order, position
        return True

    def move(self, step=1):
        track = self.peek(step)
        if track is not None:
            self.position = (self.position + step) % len(self.order)
        return track


class MouseRest(QObject):
    """Full screen: the views' buttons and the play bar hidden after the mouse rests IDLE s (as a video call's
    controls), back as it moves, clicks or scrolls: the amplifier, the lyrics, whatever view, alone meanwhile."""

    IDLE = 5000     # ms

    def __init__(self, widgets, parent=None, keep=None, hide=None, plain=()):
        super().__init__(parent)
        self.widgets = widgets
        self.plain = list(plain)        # only hidden and shown: over a view that paints its own (the amplifier's - +)
        self.keep = keep or (lambda: ())        # the widgets kept shown now, whatever the mouse (the play bar on the VU meter)
        self.hide = hide or (lambda: ())        # the widgets kept hidden now, whatever the mouse (the play bar, see there)
        for widget in widgets:      # hidden, their room kept: the view does not move up and down
            policy = widget.sizePolicy()
            policy.setRetainSizeWhenHidden(True)
            widget.setSizePolicy(policy)
        self.timer = QTimer(self, singleShot=True, interval=self.IDLE)
        self.timer.timeout.connect(lambda: self._show(False))
        self.active = False

    def start(self):
        self.active = True
        QApplication.instance().installEventFilter(self)
        self.timer.start()

    def stop(self):
        self.active = False
        QApplication.instance().removeEventFilter(self)
        self.timer.stop()
        self._show(True)

    def _show(self, shown):
        kept, hidden = self.keep(), self.hide()
        for widget in self.widgets:
            if widget in hidden:
                continue            # (hidden by the window: _apply_transport)
            visible = shown or widget in kept
            widget.setVisible(visible)
            # where they were: the view's background, not the window's grey
            parent = widget.parentWidget()
            if not visible:
                palette = parent.palette()
                palette.setColor(palette.ColorRole.Window, self.parent().visuals.surround())
                parent.setPalette(palette)
                parent.setAutoFillBackground(True)
            else:
                parent.setPalette(QPalette())       # (empty: inherited again, following the theme)
                parent.setAutoFillBackground(False)
        for widget in self.plain:
            widget.setVisible(shown or widget in kept)

    def eventFilter(self, watched, event):
        if self.active and event.type() in (QEvent.Type.MouseMove, QEvent.Type.MouseButtonPress, QEvent.Type.Wheel):
            if not self.timer.isActive():       # (hidden, or about to be): back
                self._show(True)
            self.timer.start()
        return False

    def refresh(self):
        """What is kept shown changed (another view): hidden or shown again as the mouse says."""
        if self.active:
            self._show(self.timer.isActive())


class CornerButton(QObject):
    """A button kept over the bottom left of a view, as the view resizes or moves. The button is the view's
    parent's child, not the view's: a stacked view raises its current page over its own children."""

    MARGIN = 10

    def __init__(self, button, view):
        super().__init__(button)
        self.button, self.view = button, view
        view.installEventFilter(self)
        self.place()

    def place(self):
        self.button.adjustSize()
        view = self.view.geometry()         # in the parent both are in
        self.button.move(view.left() + self.MARGIN, view.bottom() - self.button.height() - self.MARGIN)
        self.button.raise_()

    def eventFilter(self, watched, event):
        if event.type() in (QEvent.Type.Resize, QEvent.Type.Move, QEvent.Type.Show):
            self.place()
        return False


class WheelVolume(QObject):
    """The mouse wheel over the visualizer (the cover and the VU meter) and the volume slider changes the volume: up
    louder, down softer (5 a notch; trackpads by their pixels); with the macOS natural scrolling, as the fingers move.
    Elsewhere (the library, the history, the lyrics) it scrolls as usual."""

    STEP = 5

    def __init__(self, slider, widgets, parent=None):
        super().__init__(parent)
        self.slider = slider
        self.widgets = widgets

    rest = 0

    def eventFilter(self, watched, event):
        if event.type() != QEvent.Type.Wheel or not isinstance(watched, QWidget):
            return False
        if not any(widget is watched or widget.isAncestorOf(watched) for widget in self.widgets):
            return False
        delta = event.angleDelta().y() or event.angleDelta().x()
        if event.inverted():
            delta = -delta
        self.rest += delta * self.STEP
        steps = int(self.rest / 120)
        if steps:
            self.rest -= steps * 120
            self.slider.setValue(self.slider.value() + steps)
        return True


class SpaceToggles(QObject):
    """Space plays and pauses wherever the focus is (the library's tree, a button, a list), except where text is typed:
    the text fields keep it -- the search field only once something is typed in it (a search does not start with a
    space: in it empty, Space still plays and pauses). (Play -> Play / Pause has Space too: this is for the widgets
    that take Space before the shortcut does.)"""

    def __init__(self, toggle, parent=None):
        super().__init__(parent)
        self.toggle = toggle

    @staticmethod
    def typing(widget):
        from PyQt6.QtWidgets import QAbstractSpinBox, QComboBox, QLineEdit, QPlainTextEdit, QTextEdit
        if isinstance(widget, QLineEdit):
            return not (widget.property('space_plays_when_empty') and not widget.text().strip())
        if isinstance(widget, QAbstractSpinBox):
            return True
        if isinstance(widget, QComboBox):
            return widget.isEditable()
        if isinstance(widget, (QTextEdit, QPlainTextEdit)):
            return not widget.isReadOnly()
        return False

    def eventFilter(self, watched, event):
        if event.type() not in (QEvent.Type.KeyPress, QEvent.Type.ShortcutOverride) or event.key() != Qt.Key.Key_Space:
            return False
        if event.modifiers() & ~Qt.KeyboardModifier.KeypadModifier:
            return False
        focus = QApplication.focusWidget()
        if watched is not focus or focus is None or self.typing(focus) or QApplication.activeModalWidget() is not None:
            return False
        if event.type() == QEvent.Type.ShortcutOverride:
            event.accept()      # the KeyPress comes to us, not to the Play menu's shortcut (no double toggle)
            return True
        if not event.isAutoRepeat():
            self.toggle()
        return True


def karaoke_enabled():
    """The karaoke features (negatives, web libraries) shown: ui.conf general/karaoke, off at first."""
    return util.settings().value('general/karaoke', False, type=bool)

def _safe_name(text):
    """text as a file's or folder's name: no path separators, a colon (macOS) as a dot, not empty."""
    import re
    return re.sub(r'[/\\]+', '_', text.replace(':', '.')).strip(' .') or '_'


class MainWindow(QMainWindow):

    blink_control_changed = pyqtSignal()        # a Blink set 'agbc' (from a CoreAudio thread: queued to ours)

    def __init__(self):
        super().__init__()
        self.setWindowTitle(APP_NAME)
        self.queue = Queue()
        self.player = Player(self)
        self.scanner = Scanner(self)
        # libraries on the LAN (sharing.py): this one's shared when chosen, the others found, browsed, fetched from
        from cutemusic.sharing import Discovery, Downloader, LibraryServer
        self.local_tracks = []
        self.remote = None              # the library on the LAN shown in the tree, None: this computer's
        self.remote_tracks = []         # its tracks (the last one read): refs resolved against them too (sync.py)
        self._resolver = None
        self._access_waiting = None     # a library refusing this computer for now: asked again (_access_look)
        self._access_timer = QTimer(self, interval=4000)
        self._access_timer.timeout.connect(self._access_look)
        self.library_server = LibraryServer()
        # a client given write rights changed songs (tags, a rename: sharing.py POST /tags, /rename): read again
        self.library_server.on_changed = lambda paths: self.scanner.scan(self.root)
        self.discovery = Discovery(self)
        from cutemusic.sync import Mirror, PlayerDiscovery, PlayerSync
        self.player_sync = PlayerSync(self)     # this player's state on the LAN (sync.py, doc/player-sync.md)
        self.player_discovery = PlayerDiscovery(self)       # the other players on the LAN
        self.mirror = Mirror(self)              # another one followed (Play -> Follow)
        from cutemusic.together import Together
        self.together = Together(self)          # this computer playing along with the one followed (Play together...)
        self.together.changed.connect(self._together_changed)
        from cutemusic.sync import AutoFollow
        from cutemusic.rooms import RoomWatch
        self.room_watch = None          # (a Sonos room going on by itself followed: made once the window is there)
        self._make_room_watch = lambda: setattr(self, 'room_watch', RoomWatch(self))
        self.auto_follow = AutoFollow(self)     # with control from the LAN allowed: the one playing last followed
        self.downloader = Downloader(self)
        self.downloader.done.connect(self._downloaded)
        self.downloader.idle.connect(self._downloads_idle)
        self._copied = 0
        self.online = Fetcher(self)     # lyrics and covers the tracks lack, looked up online
        self.online.found.connect(self._online_found)
        self.root = music_folder()
        self._seeking = False
        self._duration = 0.0

        self.history = History()
        self.browser = Browser()
        from cutemusic.history import Positions
        self.positions = Positions()        # where long songs (memos) were left: gone on from there
        self.history_view = HistoryView(self.history, positions=self.positions)
        from cutemusic.apptabs import AppTabs
        self.tabs = AppTabs()           # (its tabs in a row of their own above the panes: tabs.row)
        self.tabs.addTab(self.browser, 'Library')
        # negatives (negatives.py): the songs without their singer, made in the background; the Negatives tab, after
        # the Library and as it is, shows the ones made (played with the lyrics shown) and the ones being made
        from cutemusic.negatives import Negatives
        self.negatives = Negatives(self)
        self.negative_tracks = []
        self.negative_scanner = Scanner(self)
        self.negatives_browser = Browser()
        self.negatives_browser.source.hide()        # (the libraries on the LAN: the Library's)
        self.negatives_browser.owners = True        # by whose they are: Local, then the web accounts and their tokens
        self.negatives_browser.show_made()          # when each was made
        self.tabs.addTab(self.negatives_browser, 'Negatives')
        # negatives for the LAN (web.py): songs sent from a web page with a token, waiting here for Start; the Web
        # tab, after the Negatives one, its name with how many wait ("Web (2)", in amber)
        from cutemusic.web import WebQueue, WebQueueView
        self.web = WebQueue(self.negatives, self)
        self.web_view = WebQueueView(self.web)
        self.web_view.play.connect(lambda tracks: self._play_now(tracks))     # right-click -> Play, Play negative
        self.tabs.addTab(self.web_view, 'Web')
        self.tabs.setTabVisible(self.tabs.indexOf(self.web_view), False)     # shown while serving (_serve_web)
        self._web_waiting = len(self.web.waiting())
        self._tracks_by_path = {}
        self.queue_view = QueueView()
        self.tabs.addTab(self.queue_view, 'Queue')
        self.tabs.addTab(self.history_view, 'History')
        from cutemusic.playlists import PlaylistView
        self.playlist_view = PlaylistView()
        self.tabs.addTab(self.playlist_view, 'Playlists')
        # podcasts (podcasts.py): the shows subscribed to, others searched for; their episodes streamed
        from cutemusic.podcasts import Podcasts
        from cutemusic.podcastsview import PodcastsView
        self.podcasts = Podcasts(self)
        self.podcasts_view = PodcastsView(self.podcasts, self.positions)
        self.podcasts_view.discovery = self.player_discovery        # (Find on my LAN...)
        self.tabs.insertTab(1, self.podcasts_view, 'Podcasts')      # (after the Library)
        self.player.stream_of = lambda path: next((track['stream'] for track in self.queue.tracks if track.get('stream')
                                                   and os.path.normpath(track.path) == os.path.normpath(path)), None)
        # × at the right end of the tabs' row: the browser closed (the Browser pill brings it back)
        close = QToolButton()
        close.setText('\u00d7')
        close.setAutoRaise(True)
        close.setToolTip('Hide the browser')
        close.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        close.setStyleSheet('QToolButton { font-size: 16px; padding: 0 6px 4px 6px; border: none; }')     # (lifted: on the tabs' text line)
        close.clicked.connect(lambda: self.set_library_shown(False))
        self.tabs.setCornerWidget(close)
        self.visuals = VisualPane()
        # Lyrics, a song's markers' index: a time clicked (played from there), Edit, + Marker here
        self.visuals.lyrics.marker_seek.connect(lambda seconds: self._seek(seconds))
        self.visuals.lyrics.marker_edit.connect(lambda index: self._rename_marker(index))
        self.visuals.lyrics.marker_add.connect(lambda: self._pause_and_comment(self._position_seconds))
        self.visuals.lyrics.clean.connect(lambda: self._clean_transcript(self.queue.current))
        self.visuals.lyrics.export.connect(lambda: self._export_transcript(self.queue.current))
        self.visuals.lyrics.transcribe.connect(lambda: self.transcribe_tracks([self.queue.current])
                                               if self.queue.current is not None else None)
        # playing a song with a negative (or a negative): a button at the bottom left of the view, not on the
        # Mixer, to go on with the other one from the same point
        # Original | Negative, both shown: the one playing lit, the other a click away (not one button naming the
        # other: which one plays was not clear)
        from cutemusic.visuals import DIM, TEXT
        self.version_button = QWidget(self.visuals)
        row = QHBoxLayout(self.version_button)
        row.setContentsMargins(0, 0, 0, 0)
        row.setSpacing(0)
        self._version_buttons = {}
        for key, label, tip, side in (('original', 'Original', 'The song, with its singer', 'left'),
                                      ('negative', 'Negative', 'Its negative: no singer, for karaoke', 'right')):
            button = QToolButton(self.version_button)
            button.setText(label)
            button.setCheckable(True)
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            radius = 'border-top-left-radius: 12px; border-bottom-left-radius: 12px;' if side == 'left' else \
                'border-top-right-radius: 12px; border-bottom-right-radius: 12px; border-left: none;'
            button.setStyleSheet(
                f'QToolButton {{ color: {DIM.name()}; background: rgba(0, 0, 0, 140); border: 1px solid {DIM.name()};'
                f' border-radius: 0; {radius} padding: 4px 12px; }}'
                f'QToolButton:hover:!checked {{ color: {TEXT.name()}; }}'
                f'QToolButton:checked {{ color: #101318; background: #f0a030; font-weight: bold; }}')
            button.clicked.connect(lambda checked, key=key: self._choose_version(key))
            row.addWidget(button)
            self._version_buttons[key] = button
        self.version_button.hide()
        self._version_corner = CornerButton(self.version_button, self.visuals.stack)
        splitter = self.splitter = QSplitter(Qt.Orientation.Horizontal)
        splitter.addWidget(self.tabs)
        splitter.addWidget(self.visuals)
        splitter.setStretchFactor(0, 2)
        splitter.setStretchFactor(1, 3)
        splitter.setChildrenCollapsible(False)

        central = QWidget()
        layout = QVBoxLayout(central)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.addWidget(self.tabs.row)         # the application's tabs, the window's width; the views' inside their pane
        layout.addWidget(splitter, 1)
        self.transport = self._transport()
        # its slot: the play bar, or on the mixer the remote of the app MUSIC plays from (Spotify, Music: _remote_bar)
        from PyQt6.QtWidgets import QStackedWidget
        self.bar_slot = QStackedWidget()
        self.bar_slot.addWidget(self.transport)
        self.remote_bar = self._remote_bar()
        self.bar_slot.addWidget(self.remote_bar)
        self.bar_slot.setFixedHeight(self.transport.minimumHeight())     # (the play bar's fixed height)
        layout.addWidget(self.bar_slot)
        self.setCentralWidget(central)
        # full screen: the views' buttons, the VU meter's style buttons and the play bar hide while the mouse rests,
        # back as it moves; on the VU meter the play bar stays
        # on the amplifier its - + and the file info under it too (elsewhere the file info stays)
        self.mouse_rest = MouseRest([self.visuals.bar, self.visuals.vu_page.style_bar, self.bar_slot, self.visuals.song_info], self,
                                    keep=self._mouse_rest_kept,
                                    hide=lambda: [self.bar_slot] if self._bar_hidden() else [],
                                    plain=self.visuals.amp.size_buttons)
        self.visuals.page_changed.connect(lambda page: self.mouse_rest.refresh())
        self.visuals.page_changed.connect(lambda page: self._update_version_button())
        self.visuals.page_changed.connect(self._library_for_page)
        self.visuals.browser_wanted.connect(self._browser_pill_clicked)
        self.visuals.windowed_wanted.connect(lambda: self.full_screen and self.toggle_full_screen())
        self.visuals.full_screen_wanted.connect(lambda: self.full_screen or self.toggle_full_screen())
        self.visuals.page_changed.connect(lambda page: self._apply_transport())
        # macOS: the Dock icon a live VU meter (dockicon.py), View -> Live Dock icon
        from cutemusic import dockicon
        self.dock_icon = dockicon.DockIcon(self) if dockicon.available() else None
        self._menus()
        # the menus' shortcuts also with the menu bar hidden (full screen): the actions on the window too
        for menu_action in self.menuBar().actions():
            if menu_action.menu() is not None:
                self.addActions([action for action in menu_action.menu().actions() if not action.isSeparator()])
        self.leave_full_screen_action = QAction('Leave full screen', self)
        self.leave_full_screen_action.setShortcut(QKeySequence(Qt.Key.Key_Escape))
        self.leave_full_screen_action.setEnabled(False)
        self.leave_full_screen_action.triggered.connect(self.toggle_full_screen)
        self.addAction(self.leave_full_screen_action)

        settings = util.settings()
        if not self.restoreGeometry(settings.value('window/geometry', b'')):
            self.resize(1200, 760)
        splitter.restoreState(settings.value('window/splitter', b''))
        self.volume.setValue(settings.value('player/volume', 80, type=int))
        output = settings.value('player/output', '', type=str)
        if output:                      # the output device chosen last time (Play -> Output device), when connected
            self.player.set_output(output)
            self._output_tooltip()
        self.shuffle_action.setChecked(settings.value('player/shuffle', False, type=bool))
        self.repeat_action.setChecked(settings.value('player/repeat', False, type=bool))
        self.set_library_shown(settings.value('window/library', True, type=bool))
        self._library_for_page(settings.value('visuals/page', '', type=str))       # started on the mixer
        self.tabs.setCurrentIndex(settings.value('window/tab', 0, type=int))
        self.tabs.tab_changed.connect(lambda index: util.settings().setValue('window/tab', index))

        self.browser.play.connect(self.play_tracks)
        self.browser.queue.connect(self._enqueue)
        self.browser.play_now.connect(self._play_now)
        self.browser.font_changed.connect(self._list_font_changed)
        self.browser.source.chosen.connect(self._show_library)
        self.browser.source.connect_to.connect(self._libraries_dialog)
        self.browser.source.podcasts.connect(self._show_podcasts)
        self.browser.source.reread.connect(lambda: self.remote is not None and not self.remote.get('web')
                                           and self._show_library(dict(self.remote, address=self.remote.get('lan') or self.remote['address'])))
        self.browser.copy_local.connect(self._copy_local)
        self.browser.edit_tags.connect(self.edit_tags)
        self.browser.set_colors.connect(self.set_colors)
        self.browser.trash.connect(self.move_to_trash)
        self.browser.rename.connect(self.rename_track)
        self.browser.rename_folder.connect(self.rename_folder)
        self.browser.add_files.connect(self.add_files)
        self.browser.transcribe.connect(self.transcribe_tracks)
        from cutemusic.transcribequeue import TranscribeQueue
        self.transcriptions = TranscribeQueue(self)     # (File -> Transcriptions...: its window)
        self.transcriptions.done.connect(self._transcribed)
        self.transcriptions.lines.connect(self._show_lines)     # (its lines so far followed while it goes on)
        from cutemusic import visuals
        visuals.partial_lyrics = self.transcriptions.partial_lrc
        self._transcribe_window = None
        QTimer.singleShot(5000, self._offer_transcriptions)     # (some not finished at the last quit: resumed)
        self.browser.may_add = lambda: ((self.remote is None and self.web_token is None and bool(self.root)) or
                                        (self.remote is not None and not self.remote.get('web') and
                                         self.browser.remote_write))
        self._adding = None
        self.setWindowTitle(f"This computer — {APP_NAME}")     # (then the library shown: _show_library_title)
        self.discovery.changed.connect(self._libraries_found)
        self.discovery.start()
        self.player_sync.start()
        self.player_discovery.start()
        from cutemusic import sonos
        sonos.on_groups.append(lambda: util.call_in_gui_thread(self._output_tooltip))       # (a group's rooms named)
        sonos.refresh()             # the Sonos rooms (sonos.py), for the output menus
        self.player_discovery.changed.connect(lambda players: self._fill_follow_menu())
        self.mirror.following.connect(lambda name: self._fill_follow_menu())
        self.mirror.following.connect(self._show_following)
        # the cover view shows what is picked in the library, also while something else plays (until the next track)
        self.browser.selected.connect(lambda track, lines: self.visuals.cover.show_track(track, lines))
        self.browser.set_font_step(self.browser.font_step)      # A− A+ as left last time
        self.queue_view.insert.connect(self._insert_dropped)
        self.tabs.tabBar().setChangeCurrentOnDrag(True)     # dragging over the Queue tab shows it, to drop in it
        self.tabs.tabBar().setAcceptDrops(True)
        self.history_view.play.connect(self.play_tracks)
        self.history_view.show.connect(self.show_track_in_library)
        self.playlist_view.play.connect(self.play_tracks)
        self.playlist_view.enqueue.connect(self._enqueue)
        self.podcasts_view.play.connect(self.play_tracks)
        self.podcasts_view.play_now.connect(self._play_now)
        self.podcasts_view.queue.connect(self._enqueue)
        self.podcasts_view.selected.connect(self._podcast_picked)
        self.podcasts_view.transcribe.connect(self.transcribe_tracks)
        self.podcasts.cover.connect(self._podcast_cover)
        QTimer.singleShot(10000, self.podcasts.refresh)         # (then every hour)
        self.browser.fill_playlist_menu = self._fill_playlist_menu
        self.browser.make_negatives = self.make_negatives
        self.browser.negatives_menu = self._negatives_menu
        self.playlist_view.make_negatives = self.make_negatives
        self.browser.fill_web_menu = self._fill_web_menu        # right-click -> Copy to web library (web.py)
        self.playlist_view.fill_web_menu = self._fill_web_menu
        # the Negatives tab: played, queued, edited as the Library; no Trash (not the music folder's) nor Make negative
        negatives_browser = self.negatives_browser
        negatives_browser.play.connect(self.play_tracks)
        negatives_browser.queue.connect(self._enqueue)
        negatives_browser.play_now.connect(self._play_now)
        negatives_browser.edit_tags.connect(self.edit_tags)
        negatives_browser.set_colors.connect(self.set_colors)
        negatives_browser.trash.connect(self.trash_negatives)
        negatives_browser.selected.connect(lambda track, lines: self.visuals.cover.show_track(track, lines))
        negatives_browser.fill_playlist_menu = self._fill_playlist_menu
        negatives_browser.pending_menu = self._pending_menu
        negatives_browser.delete = self._delete_negatives       # right-click -> Delete... on any item
        negatives_browser.fill_web_menu = self._fill_negatives_web_menu     # Copy to web library: song and negative
        negatives_browser.set_font_step(self.browser.font_step)
        self.negatives.changed.connect(self._negatives_changed)
        self.negatives.made.connect(lambda source, negative: (self._negatives_rescan.start(), self._update_version_button()))
        self._negatives_rescan = QTimer(self, singleShot=True, interval=1500)
        self._negatives_rescan.timeout.connect(lambda: self._scan_negatives(cached=False))
        self.negative_scanner.updated.connect(self._negatives_scanned)
        self.negative_scanner.finished.connect(self._negatives_scanned)
        QTimer.singleShot(5000, self.negatives.resume)      # what was left queued at the last quit goes on
        if sys.platform == 'darwin':
            QTimer.singleShot(3000, self._offer_driver)      # the AG Podcast Mixer driver, once per version we carry
        if sys.platform in ('darwin', 'win32'):
            from cutemusic.updater import Updater
            self.updater = Updater(self)        # newer versions of the app, checked at start and once a day
            self.updater.start()
        self.queue_view.save_as_playlist = self._save_queue_as_playlist
        self.queue_view.elapsed = lambda: self._position_seconds
        self.queue_view.jump.connect(self._jump)
        self.queue_view.remove.connect(self._remove_from_queue)
        self.queue_view.reorder.connect(self._reorder_queue)
        self.tabs.tab_changed.connect(lambda index: self.tabs.widget(index) is self.queue_view and self.queue_view.show_current())
        self.player.state_changed.connect(self._state_changed)
        self.player.position.connect(self._position)
        self.player.levels.connect(self.visuals.set_levels)
        if self.dock_icon is not None:
            self.player.levels.connect(self.dock_icon.set_levels)
            self.dock_icon.set_enabled(util.settings().value('view/live_dock_icon', True, type=bool))
        # the amplifier: its volume knob is the volume slider; bass, treble and balance go to the player
        amp = self.visuals.amp
        amp.set_volume(self.volume.value())
        self.volume.valueChanged.connect(amp.set_volume)
        amp.volume_changed.connect(self.volume.setValue)
        amp.extra_changed.connect(self.player.set_extra)
        amp.set_tone_available(self.player.available and self.player.has_tone)
        amp.tone_changed.connect(self.player.set_tone)
        amp.balance_changed.connect(self.player.set_balance)
        self.player.set_tone(amp.bass.value, amp.treble.value)
        self.player.set_balance(amp.balance.value)
        self.player.output_changed.connect(self._output_changed)
        # the amplifier's output selector: a position an output, as the Output device menu
        amp.output_chosen.connect(lambda name: (self._used_usb(name) if name in amp.usb_outputs else None,
                                                self._set_output(name or None)))
        amp.remote_outputs = self._add_remote_outputs     # the other players' outputs in its Other outputs menu
        amp.mute_toggled.connect(self._set_muted)
        # the mixer: the mic (its own pipeline, on the music's output), the music's fader the volume, VOCAL CUT
        from cutemusic.mic import Mic
        from cutemusic import recorder as _recorder
        mixer = self.visuals.mixer
        # RECORDER: every strip's pipeline has a branch to it from the start (recording starts without a gap)
        self.recorder = _recorder.Recorder()
        self.player.set_recorder(self.recorder)
        mixer.set_record_available(_recorder.extension() is not None)
        mixer.record_toggled.connect(self._record_by_hand)
        # Auto-record when on air: REC by itself as ON AIR lights, stopped OFF_AIR_GRACE after it goes out
        self._auto_recording = False        # the recording running was started by it
        self._auto_record_held = False      # REC stopped by hand while on air: not started again till off air
        self._off_air_since = None
        self._on_air_timer = QTimer(self, interval=1000)
        self._on_air_timer.timeout.connect(self._watch_on_air)
        self._on_air_timer.start()
        mixer.auto_record_changed.connect(lambda on: self._watch_on_air())
        mixer.marker_requested.connect(self._add_marker)
        self._markers = []          # [(seconds, name)]: MARK in the recording now, written as chapters when it stops
        from PyQt6.QtGui import QShortcut
        marker_key = QShortcut(QKeySequence('M'), self)     # M: MARK, while it records (not taken from a text field)
        marker_key.activated.connect(lambda: self._add_marker() if self.recorder.recording else
                                     self._add_marker_at(self._position_seconds, ask=False))     # (else: on what plays)
        # [ and ]: the previous and the next marker of what plays (its chapters, on the play bar)
        # +: a silent marker where it plays (no dialog: as the + under the play bar), as M is
        for key in ('+', '='):      # (the same key on a Mac's keyboard: = alone, + with Shift)
            QShortcut(QKeySequence(key), self).activated.connect(
                lambda: self._add_marker_at(self._position_seconds, ask=False) if self.queue.current is not None else None)
        # Ctrl+Shift+W: the widget under the pointer and its parents, logged (what draws something unexpected there)
        QShortcut(QKeySequence('Ctrl+Shift+W'), self).activated.connect(self._log_widget_under_pointer)
        QShortcut(QKeySequence('['), self).activated.connect(lambda: self._jump_marker(-1))
        QShortcut(QKeySequence(']'), self).activated.connect(lambda: self._jump_marker(1))
        # - and + (= too, + unshifted on most layouts): in full screen, the amplifier smaller or bigger (as its - +)
        for key, step in (('-', -1), ('+', 1), ('=', 1)):
            QShortcut(QKeySequence(key), self).activated.connect(lambda step=step: self._zoom_amp(step))
        mixer.tape_wanted.connect(self._show_recordings)
        mixer.strip_clicked.connect(self._strip_clicked)
        mixer.record_renamed.connect(self._rename_recording)
        # STREAMING: the driver's "AG Podcast Streaming" input with the recorder's mix, for a streaming app
        from cutemusic import driver as _driver
        from cutemusic.share import streaming_nodes
        # macOS: the driver's streaming devices; Linux: the PipeWire streaming nodes (always there)
        mixer.set_streaming_available(_driver.feed_device() is not None or streaming_nodes())
        mixer.streaming_changed.connect(self._set_streaming)
        self._stream_tries = 0
        if mixer.streaming():
            QTimer.singleShot(0, lambda: self._set_streaming(True))         # as it was left
        self._recording = self._recorded = None     # (path, title, artist, genre): recording now, saved last
        self.mic = Mic(self)
        self.mic.set_recorder(self.recorder)
        # its ring 100 ms deep, its quantum (what is heard late) still 10 ms: on macOS's shared output the mixer holds it
        # up while it waits for an app's 40 ms quanta (with 20 ms it overran: "Can't record audio fast enough")
        self.mic.buffer = 100
        self.mic.set_output(self.player.output)
        self.mic.set_level(mixer.mic_fader.value)
        self.mic.set_echo(mixer.echo.value if mixer.karaoke_on() else 0.0)
        self.mic.levels.connect(mixer.set_mic_levels)
        self._feed_amp_from(self.mic, 'MIC')
        # chosen: kept (mixer/input, '' Off) and chosen again at the next start (_default_mic)
        mixer.input_chosen.connect(lambda name: (util.settings().setValue('mixer/input', name or ''), self.mic.set_input(name or None)))
        mixer.inputs_wanted.connect(self._mixer_inputs)
        self._inputs_seen = None
        self._inputs_timer = QTimer(self, interval=2000)       # inputs plugged in or gone, while the mixer is shown
        self._inputs_timer.timeout.connect(self._watch_inputs)
        self._inputs_timer.start()
        mixer.mic_level_changed.connect(self.mic.set_level)
        mixer.echo_changed.connect(lambda value: [mic.set_echo(value) for mic in self._mics()])
        # the other input strips (mixer.py: + and -): a Mic each, as the first, by the strip's key
        self.slot_mics = {}
        mixer.slot_added.connect(self._slot_added)
        mixer.slot_removed.connect(self._slot_removed)
        mixer.slot_input_chosen.connect(lambda key, name: self.slot_mics[key].set_input(name or None) if key in self.slot_mics else None)
        mixer.slot_level_changed.connect(lambda key, value: self.slot_mics[key].set_level(value) if key in self.slot_mics else None)
        mixer.set_music(self.volume.value())
        # MUSIC's fader: the player's volume (the Local Library), or the app's level when MUSIC plays an app (_music_fader)
        # LOCAL LIBRARY's fader: the player's volume; AUDIO APPS': the app's level (_apps_fader)
        self.volume.valueChanged.connect(mixer.set_music)
        mixer.music_changed.connect(self.volume.setValue)
        mixer.apps_level_changed.connect(self._apps_fader)
        self.player.state_changed.connect(lambda *args: self._update_source_track())       # LOCAL LIBRARY's song
        mixer.set_vocal_cut_available(self.player.available and self.player.has_vocal_cut)
        mixer.vocal_cut_changed.connect(self.player.set_vocal_cut)
        # the mixer as a sound device for Blink: the mic (and the music while TO CALLS is on) is what Blink sends, what
        # Blink plays is the BLINK strip, on our output. The strip only while Blink runs
        from cutemusic.share import CALL_SINK, ensure_alsa_device
        ensure_alsa_device()        # (Linux, run from the source tree: the package's ALSA PCM for Blink, set up per user)
        for slot in mixer.slots:        # the strips kept from the last time (their devices once the permission is there)
            self._slot_added(slot.key, start=False)
        # the AG Podcast Mixer link (link.py): the mix to Blink through the driver (macOS), the PipeWire nodes (Linux),
        # nothing else (link.py)
        from cutemusic import link as _link
        self.link_devices = _link.LinkDevices()
        self.link_sender = _link.LinkSender()
        self._start_link()
        self._apply_share()         # TO CALLS as it was left
        mixer.share_changed.connect(lambda on: self._apply_share())
        mixer.library_share_changed.connect(lambda on: self._apply_share())
        self.call_audio = Mic(self)         # what Blink plays (CALL_SINK's monitor) on our output, never shared
        self.call_audio.link_name = 'blink'         # (its input in the recorder's mix)
        self.call_audio.boost = 1.0         # a call comes at full level already: as it comes at the top, never louder
                                            # (the mic's +6 dB clipped Blink's sound past 80 % on the fader)
        self.call_audio.set_recorder(self.recorder)
        self.call_audio.set_output(self.player.output)
        self.call_audio.set_level(mixer.call_fader.value)
        self.call_audio.levels.connect(mixer.set_call_levels)
        self._feed_amp_from(self.call_audio, 'BLINK')
        mixer.call_level_changed.connect(self.call_audio.set_level)
        mixer.mute_changed.connect(self._mixer_mute)
        mixer.channel_mutes_changed.connect(self.player.set_channel_mutes)      # LOCAL LIBRARY's L and R
        self.player.set_channel_mutes(*mixer.channel_mutes)
        # each MUTE as it was left (the mixer keeps them): MIC's and BLINK's here, AUDIO APPS' and LOCAL LIBRARY's below
        self.mic.set_mute(bool(mixer.muted.get('MIC')))
        self.call_audio.set_mute(bool(mixer.muted.get('BLINK')))
        mixer.hangup_requested.connect(self._hang_up)
        self._hung_up = set()       # (pid, id) of the calls HANG UP was pressed for: nothing sent to Blink till they are gone
        mixer.redial_requested.connect(lambda target: self._blink_request(target, 'redial'))
        mixer.participant_mute_requested.connect(lambda target, muted: self._blink_request(dict(target, muted=muted), 'mute'))
        self._auto_redial = None        # the call to make again ({"pid", "address", "at"}: auto-redial), None: none
        self._redials = None            # the auto-redial under way ({"address", "tries" made, "at" the last}), None: none
        self._ended_seen = {}           # Blink's pid: the last 'ended' seq seen (each end acted on once)
        mixer.auto_redial_changed.connect(lambda on: None if on else self._cancel_auto_redial('auto-redial turned off'))
        mixer.monitor_changed.connect(self._monitor_clicked)
        # MUSIC's SOURCE: another app's sound (taps.py, macOS 14.2+) in place of the player, read as an input by a
        # pipeline of its own (as the mic), at the music's fader, sent to calls with TO CALLS as the player's music
        from cutemusic import taps
        self.app_audio = Mic(self)
        self.app_audio.set_recorder(self.recorder)
        self.app_audio.link_name = 'apps'           # its own input in the link's mix: the Local Library's is 'music'
        self.app_audio.latency = 40         # ms: an app's music through a tap, in 40 ms quanta (80 ms source buffer)
        self.app_audio.stereo = True        # (the tap is a stereo mixdown: kept stereo through the strip)
        self.app_audio.set_output(self.player.output)
        self.app_audio.boost = 1.0          # at the top, as the app plays it: its own volume is the app's
        self.app_audio.set_level(util.settings().value('mixer/app_level', 1.0, type=float))
        self.app_audio.set_mute(bool(mixer.muted.get('MUSIC')))
        self.app_audio.levels.connect(mixer.set_source_levels)
        self._feed_amp_from(self.app_audio, 'MUSIC')
        self._capture = None            # the taps.Capture MUSIC plays, None: the player
        self._player_volume = None      # the player app's volume the fader set (taps.set_volume), and when
        self._player_volume_at = 0.0
        self._player_volume_timer = QTimer(self, singleShot=True, interval=100)
        self._player_volume_timer.timeout.connect(self._send_player_volume)
        mixer.set_sources_available(taps.available())
        # chosen: kept (mixer/source, '' the player) and chosen again at the next start while that app is there
        mixer.source_chosen.connect(self._source_turned)
        mixer.app_output_changed.connect(lambda on: self._music_source(mixer.source() or ''))
        self._in_call = False           # a Blink call active (not on hold): TO AMPLIFIER off meanwhile
        self._listeners_busy = False    # (Linux) pw-dump being read for who reads our devices
        # TO AMPLIFIER: on in KARAOKE (singing, heard in the headset), off during a Blink call; otherwise as last
        # clicked (kept: mixer/to_amplifier), and back to that when karaoke or the call ends
        self._monitor_wanted = util.settings().value('mixer/to_amplifier', False, type=bool)
        self._set_monitor(self._monitor_resting())
        if mixer.powered:
            QTimer.singleShot(0, self._default_mic)         # MIC's input as last chosen, else the Mac's built-in mic
            QTimer.singleShot(0, self._default_source)      # MUSIC's source as last chosen
        self._set_muted(bool(mixer.muted.get('LIBRARY')))      # (the player muted as LOCAL LIBRARY was left)
        self._call_sink = CALL_SINK
        # the driver's control channel: a Blink's calls followed as it sets them (a call's progress at once), the 2 s
        # timer still there for the rest (a keep-alive: a Blink not heard from for 10 s is gone)
        self._blink_listener = None
        self._sylk_visible = False     # "AG Podcast Mixer" listed for Sylk Desktop (control.set_mixer_visible)
        self._blink_soon = QTimer(self, singleShot=True, interval=20)       # several sets in a row: one refresh
        self._blink_soon.timeout.connect(self._blink_control)
        self._blink_shape = None    # the Blinks' entries without the participants' levels: a change there, a full refresh
        self.blink_control_changed.connect(self._blink_soon.start)
        from cutemusic import control as _control      # Linux: the Blinks' control channel on D-Bus (bus.py)
        _control.start_bus(self.blink_control_changed.emit, show_mixer=self.show_mixer)      # (ShowMixer: Blink's notice)
        self._blink_timer = QTimer(self, interval=2000)
        self._blink_timer.timeout.connect(self._watch_blink)
        self._blink_timer.start()
        self._watch_blink()
        # KARAOKE: the echo and VOCAL CUT heard only then; POWER: off, the mixer stands down
        mixer.karaoke_changed.connect(self._mixer_karaoke)
        mixer.blink_changed.connect(lambda running: self._mixer_karaoke(mixer.karaoke, quiet=True))
        self._mixer_karaoke(mixer.karaoke, quiet=True)      # _watch_blink above may already have found Blink running
        mixer.power_changed.connect(self._mixer_power)
        if not mixer.powered:
            self._mixer_power(False)
        amp.set_muted(self.player.muted)
        amp.outputs_wanted.connect(self._amp_outputs)
        self.player.outputs_changed.connect(self._amp_outputs)
        self.player.auto_switch_outputs = util.settings().value('player/auto_switch_outputs', True, type=bool)
        self.player.started.connect(self._started)
        self.player.volume_reported.connect(self._room_volume)
        self.player.remote_status.connect(self._room_status)
        self.player.room_busy.connect(self._room_busy)
        self.player.levels.connect(self._got_levels)        # (the followed player's, a Sonos room's: through it too)
        self._levels_timer = QTimer(self)
        self._levels_timer.setInterval(1000)
        self._levels_timer.timeout.connect(self._look_levels)
        self._levels_timer.start()
        self.player.waiting_changed.connect(lambda text: self.show_waiting())
        # between Play and the sound (a podcast, a Sonos room): said over the view and in the play bar
        self._waiting_label = QLabel(self.visuals)
        self._waiting_label.setStyleSheet('color: #f0a030; background: rgba(0, 0, 0, 190); border-radius: 14px; '
                                          'padding: 6px 16px; font-weight: bold;')
        self._waiting_label.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self._waiting_label.hide()
        self._waiting_timer = QTimer(self)
        self._waiting_timer.setInterval(500)
        self._waiting_timer.timeout.connect(self.show_waiting)
        self.player.room_queue = self._room_queue
        self.player.room_driven = self._room_driven
        self.player.finished.connect(self._finished)
        self.player.error.connect(self._error)
        self.scanner.progress.connect(self.browser.status.setText)
        self.scanner.updated.connect(self._scanned)
        self.scanner.finished.connect(self._scanned)
        self.dock = DockWindow(self)
        self.dock.undock.connect(self.undock)
        self.dock.addAction(self.info_action)
        self._output_tooltip()          # (the dock's output too)
        self.dock.set_muted(self.player.muted)
        self.player.levels.connect(self.dock.set_levels)
        self.player.spectrum.connect(self.visuals.vu.set_spectrum)
        self.player.spectrum.connect(self.visuals.amp.set_spectrum)
        self.player.spectrum.connect(self.visuals.lava.set_spectrum)
        self.player.spectrum.connect(self.dock.vu.set_spectrum)
        self.player.spectrum.connect(self.dock.lava.set_spectrum)
        self._screen_timer = QTimer(self, interval=500)        # what is on screen: only that computed and drawn
        self._screen_timer.timeout.connect(self._watch_screen)
        self._screen_timer.start()
        self.wheel_volume = WheelVolume(self.volume, [self.visuals.cover, self.visuals.vu_page, self.volume,
                                                      self.dock.cover, self.dock.vu, self.dock.lava], self)
        QApplication.instance().installEventFilter(self.wheel_volume)
        self.space_toggles = SpaceToggles(self.toggle, self)
        QApplication.instance().installEventFilter(self.space_toggles)
        self._update_track(None)
        if not self.player.available:
            from cutemusic.player import gst_error
            self.now_playing.setText(f'GStreamer is not available: {_html(str(gst_error))}')
        self.load_library()
        self.share_action.setChecked(util.settings().value('sharing/on', False, type=bool))      # shared last time
        self.web.changed.connect(self._web_changed)
        self._web_changed()
        self.web_action.setChecked(util.settings().value('web/on', False, type=bool))         # served last time
        self._apply_karaoke_features()
        self._saved_at = 0.0
        self._media_keys()
        self._resume()
        self._make_room_watch()
        if sys.platform == 'darwin':
            from cutemusic.nowplaying import NowPlaying
            self.mpris = NowPlaying(self)       # the media keys, also without the focus: macOS's Now Playing
        else:
            self.mpris = MPRIS(self)        # the media keys from the desktop, also without the focus (Linux)
        self._mpris_update()
        self._start_docked = util.settings().value('window/docked', False, type=bool)

    mpris = None

    # Docked at the right (dock.py): the main window hidden meanwhile, back as it was

    # Full screen (View -> Full screen, Ctrl+F): the visualizer and the play bar under it, the whole screen, no title
    # bar, no menu bar, no library (a kiosk). Ctrl+F or Esc back as it was.

    _full_screen_from = None        # (maximized, splitter state, geometry) before

    def _mouse_rest_kept(self):
        """Shown in full screen whatever the mouse: the play bar on the VU meter; the file info but on the amplifier."""
        page = self.visuals.stack.currentWidget()
        kept = [self.bar_slot] if page is self.visuals.vu_page else []
        if page is not self.visuals.amp:
            kept.append(self.visuals.song_info)
        return kept

    @property
    def full_screen(self):
        return self._full_screen_from is not None

    def _zoom_amp(self, step):
        if self.full_screen and self.visuals.stack.currentWidget() is self.visuals.amp:
            self.visuals.amp.resize_by(step)

    def toggle_full_screen(self):
        if not self.full_screen:
            self._full_screen_from = (self.isMaximized(), self.splitter.saveState(), self.saveGeometry())
            self.tabs.hide()
            self.menuBar().hide()
            self.showFullScreen()
            self.mouse_rest.start()
        else:
            maximized, state, geometry = self._full_screen_from
            self._full_screen_from = None
            self.mouse_rest.stop()
            self.tabs.setVisible(self._library_shown())
            self.menuBar().show()
            self.splitter.restoreState(state)
            self.showMaximized() if maximized else self.showNormal()
        self.full_screen_action.setChecked(self.full_screen)
        self.leave_full_screen_action.setEnabled(self.full_screen)
        self.visuals.set_full_screen(self.full_screen)
        self._sync_browser_pill()

    # The music browser (the tabs) shown or not: View -> Music browser (window/library), or hidden by itself while
    # on the mixer with nothing playing (_library_auto: hidden so, shown again when leaving the mixer)

    _library = True
    _library_auto = False

    def _library_shown(self):
        return self._library and not self._library_auto

    def set_library_shown(self, shown):
        self._library = bool(shown)
        self._library_auto = False
        util.settings().setValue('window/library', self._library)
        self._apply_library()

    def _apply_library(self):
        if hasattr(self, 'library_action'):
            self.library_action.setChecked(self._library_shown())
        if not self.full_screen:
            self.tabs.setVisible(self._library_shown())
        self._sync_browser_pill()

    def _sync_browser_pill(self):
        """The Browser pill left of Cover while the music browser is hidden (not in full screen: no browser there)."""
        if hasattr(self, 'visuals') and hasattr(self, 'tabs'):
            self.visuals.set_browser_shown(self.full_screen or not self.tabs.isHidden())

    def _browser_pill_clicked(self):
        """The Browser pill: the music browser shown again (as Ctrl+B), kept so."""
        self.set_library_shown(True)

    _bar_for = 'library'        # whose songs the bar drives: 'library' (the play bar) or 'apps' (AUDIO APPS' remote)

    def _strip_clicked(self, key):
        """A mixer strip's tile clicked: Audio Apps, the bar drives its app (when it has a remote: Spotify, Music);
        Local Library, the play bar again."""
        if key not in ('MUSIC', 'LIBRARY'):
            return
        self._bar_for = 'apps' if key == 'MUSIC' else 'library'
        self._apply_transport()

    def _transport_hidden(self):
        """The play bar hidden, an app's remote in its place: Audio Apps' tile clicked and its app has one."""
        return self._remote_app() is not None

    def _remote_app(self):
        """The app whose remote takes the play bar's place: AUDIO APPS' app, its tile clicked last (not the Local
        Library's), a player (taps.PLAYERS)."""
        from cutemusic import taps
        capture = getattr(self, '_capture', None)
        return capture.bundle_id if self._bar_for == 'apps' and capture is not None and capture.bundle_id in taps.PLAYERS \
            else None

    def _remote_bar(self):
        """The captured player's buttons and what it plays: prev, play/pause, next over AppleScript (taps.remote)."""
        from cutemusic import taps
        bar = QWidget()
        layout = QHBoxLayout(bar)
        layout.setContentsMargins(12, 10, 12, 12)
        layout.setSpacing(6)

        def send(command):
            app = self._remote_app()
            if app and taps.remote(app, command):
                QTimer.singleShot(400, self._update_source_track)       # (its state and title, soon)
        self.remote_previous = self._button('previous', 'Previous', lambda: send('previous track'))
        self.remote_play = self._button('play', 'Play', lambda: send('playpause'))
        self.remote_next = self._button('next', 'Next', lambda: send('next track'))
        for button in (self.remote_previous, self.remote_play, self.remote_next):
            layout.addWidget(button)
        layout.addSpacing(12)
        self.remote_title = QLabel()
        font = self.remote_title.font()
        font.setPointSizeF(font.pointSizeF() * 1.1)
        self.remote_title.setFont(font)
        layout.addWidget(self.remote_title, 1)
        return bar

    def _update_remote(self, track):
        """The remote's title and play/pause (track: taps.now_playing's (title, artist, playing), None)."""
        app = self._remote_app()
        if app is None:
            return
        import html
        name = self._capture.name
        if track:
            title, artist, playing = track[:3]
            self.remote_title.setText(f'<b>{html.escape(title)}</b>' + (f' — {html.escape(artist)}' if artist else '')
                                      + f' <span style="color: gray">· {html.escape(name)}</span>')
        else:
            playing = False
            self.remote_title.setText(f'<span style="color: gray">{html.escape(name)}</span>')
        self.remote_play.setProperty('transport_icon', 'pause' if playing else 'play')
        self.remote_play.setIcon(transport_icon(self.remote_play.property('transport_icon')))
        self.remote_play.setToolTip('Pause' if playing else 'Play')

    def _bar_hidden(self):
        """The bar's slot empty: on the mixer, MUSIC from an app without a remote."""
        return self._transport_hidden() and self._remote_app() is None

    def _apply_transport(self):
        """The bar's slot: the play bar, the remote of MUSIC's player (on the mixer), or nothing (MUSIC from an app
        without a remote); its room kept when empty (retained by MouseRest), the views not resized, in their dark
        background."""
        remote = self._remote_app() is not None
        self.bar_slot.setCurrentWidget(self.remote_bar if remote else self.transport)
        if hasattr(self, 'visuals'):
            self.visuals.mixer.set_bar_strip('MUSIC' if remote else 'LIBRARY')
        if remote:
            self._update_source_track()
        hidden = self._bar_hidden()
        if hidden:
            self.bar_slot.hide()
        elif not self.mouse_rest.active or self.mouse_rest.timer.isActive():
            self.bar_slot.show()
        parent = self.bar_slot.parentWidget()
        if hidden:
            from cutemusic.visuals import BACKGROUND
            palette = parent.palette()
            palette.setColor(palette.ColorRole.Window, BACKGROUND)
            parent.setPalette(palette)
            parent.setAutoFillBackground(True)
        elif self.bar_slot.isVisible():
            parent.setPalette(QPalette())
            parent.setAutoFillBackground(False)

    def _library_for_page(self, page):
        if page == 'mixer':
            if self._library and self.player.state != 'playing':
                self._library_auto = True
                self._apply_library()
        elif self._library_auto:
            self._library_auto = False
            self._apply_library()

    @property
    def track_shown(self):
        """The song the views show: the followed player's while following one, else this one's queue's."""
        return getattr(self, '_now_playing_shown', (None, False))[0] if self.mirror.active else self.queue.current

    def dock_right(self):
        if self.full_screen:
            self.toggle_full_screen()
        if self.dock.isVisible():
            return
        # what the window shows: the player followed, when one is (not this one's own queue)
        self.dock.show_track(self.track_shown)
        self.dock.set_state(self.mirror.state if self.mirror.active else self.player.state)
        self.dock.set_position(self._position_seconds, self._duration)
        self.hide()
        self.dock.dock('right')
        util.settings().setValue('window/docked', True)

    def undock(self):
        if not self.dock.isVisible():
            return
        self.dock.hide()
        self.show()
        self.raise_()
        self.activateWindow()
        util.settings().setValue('window/docked', False)

    def _mpris_update(self):
        if self.mpris is not None:
            self.mpris.update()

    def _media_keys(self):
        """The keyboard's media keys while the window has the focus (on desktops that do not send them over MPRIS)."""
        for key, slot in ((Qt.Key.Key_MediaTogglePlayPause, self.toggle), (Qt.Key.Key_MediaPlay, self.toggle),
                          (Qt.Key.Key_MediaPause, self.player.pause), (Qt.Key.Key_MediaStop, self.stop),
                          (Qt.Key.Key_MediaNext, self.next), (Qt.Key.Key_MediaPrevious, self.previous)):
            action = QAction(self)
            action.setShortcut(QKeySequence(key.value))
            action.setShortcutContext(Qt.ShortcutContext.ApplicationShortcut)
            action.triggered.connect(slot)
            self.addAction(action)

    # Layout

    def _button(self, icon, tip, slot):
        button = QToolButton()
        button.setProperty('transport_icon', icon)
        button.setIcon(transport_icon(icon))
        button.setIconSize(QSize(26, 26))
        button.setToolTip(tip)
        button.setAutoRaise(True)
        button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        button.setMinimumSize(48, 44)
        button.clicked.connect(slot)
        return button

    def changeEvent(self, event):
        # the theme changed: the icons in its text colour
        if event.type() == QEvent.Type.PaletteChange:
            for button in (self.previous_button, self.play_button, self.next_button):
                button.setIcon(transport_icon(button.property('transport_icon')))
            refresh_line_icons(self)
            # the bar's texts carry their colours in their links (rich text): written again in the new ones
            QTimer.singleShot(0, self._recolor_bar)
        super().changeEvent(event)

    def _recolor_bar(self):
        shown = getattr(self, '_now_playing_shown', None)
        if shown is not None:
            self._show_now_playing(*shown)
        if getattr(self, 'queue', None) is not None and hasattr(self, 'next_up'):
            self._show_next_up(self.queue.peek(1))
        if hasattr(self, 'device_name'):
            self._output_tooltip()

    def _transport(self):
        bar = QWidget()
        layout = QHBoxLayout(bar)
        layout.setContentsMargins(12, 10, 12, 12)
        layout.setSpacing(6)
        bar.setMinimumHeight(76)
        self.previous_button = self._button('previous', 'Previous', self.previous)
        self.play_button = self._button('play', 'Play', self.toggle)
        self.next_button = self._button('next', 'Next', self.next)
        for button in (self.previous_button, self.play_button, self.next_button):
            layout.addWidget(button)
        layout.addSpacing(12)
        middle = QVBoxLayout()
        middle.setSpacing(6)
        self.now_playing = QLabel()
        self.now_playing.setTextFormat(Qt.TextFormat.RichText)      # always: an escaped title (&amp;) shown as such
        font = self.now_playing.font()
        font.setPointSizeF(font.pointSizeF() * 1.1)
        self.now_playing.setFont(font)
        # the title is a link: a click shows the track in the library
        self.now_playing.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse
                                                 | Qt.TextInteractionFlag.LinksAccessibleByMouse)
        self.now_playing.linkActivated.connect(self.show_playing_track)     # its link: track, album or artist
        # (a menu of its own: the label's copies its links as they are written, "album")
        self.now_playing.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
        self.now_playing.customContextMenuRequested.connect(self._now_playing_menu)
        self.now_playing.setMinimumHeight(self.now_playing.fontMetrics().height() + 2)     # empty: the bar keeps its height
        top = QHBoxLayout()
        top.addWidget(self.now_playing, 1)
        # what plays after it, dim at the right; a click shows the Queue tab
        self.next_up = QLabel()
        self.next_up.setTextInteractionFlags(Qt.TextInteractionFlag.LinksAccessibleByMouse)
        self.next_up.linkActivated.connect(lambda link: (self.tabs.setCurrentWidget(self.queue_view), self.queue_view.show_current()))
        self.next_up.setMaximumWidth(320)
        self.next_up.setContextMenuPolicy(Qt.ContextMenuPolicy.NoContextMenu)
        top.addWidget(self.next_up)
        self.info_button = QToolButton()            # what plays, in detail (show_info)
        set_line_icon(self.info_button, 'info')
        self.info_button.setIconSize(QSize(16, 16))
        self.info_button.setAutoRaise(True)
        self.info_button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.info_button.setStyleSheet('QToolButton { border: none; padding: 0; }')
        self.info_button.setToolTip('Info about what is playing (' + QKeySequence('Ctrl+I').toString(QKeySequence.SequenceFormat.NativeText) + ')')
        self.info_button.clicked.connect(self.show_info)
        top.addWidget(self.info_button)
        middle.addLayout(top)
        row = QHBoxLayout()
        self.elapsed = QLabel('0:00')
        from cutemusic.markers import MarkerSlider
        self.seek_slider = MarkerSlider()           # (a recording's markers on it: ticks, a click jumps, a right-click renames)
        self.seek_slider.setMinimumHeight(36)       # (room for the markers' lane under the line)
        self.seek_slider.marker_clicked.connect(self._marker_clicked)
        self.seek_slider.marker_rename.connect(self._rename_marker)
        self.seek_slider.marker_delete.connect(self._delete_marker)
        self.seek_slider.marker_note.connect(self._note_marker)
        self.seek_slider.marker_add.connect(self._add_marker_at)
        self.seek_slider.marker_place.connect(self._lane_clicked)
        self.seek_slider.setRange(0, 0)
        self.seek_slider.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.seek_slider.sliderPressed.connect(lambda: setattr(self, '_seeking', True))
        self.seek_slider.sliderReleased.connect(self._seek_released)
        self.seek_slider.actionTriggered.connect(self._seek_action)
        self.total = QLabel('0:00')
        # the time played, and under it, at the markers line's left end: + (a marker where it plays now)
        elapsed_column = QWidget()
        column = QVBoxLayout(elapsed_column)
        column.setContentsMargins(0, 7, 0, 0)
        column.setSpacing(0)
        column.addWidget(self.elapsed, 0, Qt.AlignmentFlag.AlignRight)
        self.add_marker_button = QToolButton()      # +: a marker where it plays now, at once (as M)
        self.add_marker_button.setText('+')
        self.add_marker_button.setToolTip('A marker where it plays now, at once (+ or M)')
        self.comment_button = QToolButton()         # the speech bubble (at the right): paused, a marker with its note
        self.comment_button.setText('\U0001F4AC')
        self.comment_button.setToolTip('Pause and comment: a marker where it plays now, its title and note asked')
        for button in (self.add_marker_button, self.comment_button):
            button.setAutoRaise(True)
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            button.setCursor(Qt.CursorShape.PointingHandCursor)
            button.setStyleSheet('QToolButton { color: #ffb347; font-weight: bold; border: none; padding: 0 2px; }')
        self.add_marker_button.clicked.connect(lambda: self._add_marker_at(self._position_seconds, ask=False))
        self.comment_button.clicked.connect(lambda: self._pause_and_comment(self._position_seconds))
        markers_row = QHBoxLayout()
        markers_row.setContentsMargins(0, 0, 0, 0)
        markers_row.setSpacing(2)
        markers_row.addStretch(1)
        markers_row.addWidget(self.add_marker_button, 0, Qt.AlignmentFlag.AlignVCenter)
        column.addLayout(markers_row)
        column.addStretch(1)
        row.addWidget(elapsed_column)
        row.addWidget(self.seek_slider, 1)
        # the length, and under it, at the markers line's right end: the speech bubble (pause and comment)
        total_column = QWidget()
        column = QVBoxLayout(total_column)
        column.setContentsMargins(0, 7, 0, 0)
        column.setSpacing(0)
        column.addWidget(self.total, 0, Qt.AlignmentFlag.AlignLeft)
        column.addWidget(self.comment_button, 0, Qt.AlignmentFlag.AlignLeft)
        column.addStretch(1)
        row.addWidget(total_column)
        middle.addLayout(row)
        layout.addLayout(middle, 1)
        # the volume on the row of the track's position, level with it; the output device's name above it, on the
        # row of the title: [device name: a click, the devices] / [mute | volume]
        volume_width = 200
        top.addSpacing(18)
        self.device_name = QLabel()
        self.device_name.setFixedWidth(volume_width)
        self.device_name.setAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        small = self.device_name.font()
        small.setPointSizeF(small.pointSizeF() * 0.85)
        self.device_name.setFont(small)
        self.device_name.setTextInteractionFlags(Qt.TextInteractionFlag.LinksAccessibleByMouse)
        self.device_name.linkActivated.connect(lambda link: self._show_output_menu())
        self.device_name.setContextMenuPolicy(Qt.ContextMenuPolicy.NoContextMenu)
        top.addWidget(self.device_name)
        row.addSpacing(18)
        volume_box = QWidget()
        volume_box.setFixedWidth(volume_width)
        layout = QHBoxLayout(volume_box)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(2)
        row.addWidget(volume_box)
        self.mute_button = QToolButton()            # mute: a click; moving the volume ends it
        set_line_icon(self.mute_button, 'speaker')
        self.mute_button.setIconSize(QSize(20, 20))
        self.mute_button.setAutoRaise(True)
        self.mute_button.setCheckable(True)
        self.mute_button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.mute_button.setToolTip('Mute')
        self.mute_button.toggled.connect(self._set_muted)
        layout.addWidget(self.mute_button)
        self.volume = QSlider(Qt.Orientation.Horizontal)
        self.volume.setRange(0, 100)
        self.volume.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.volume.valueChanged.connect(self._volume_changed)
        layout.addWidget(self.volume, 1)
        # its height fixed, as tall as with a track's title, what is next and the device in it: not a few pixels
        # shorter between two tracks (the labels empty a moment), which moved the view above it down and up
        labels = {self.now_playing: '<a href="x"><b>Title</b></a> — <a href="x">Artist</a>',
                  self.next_up: '<a href="x">Next: Title</a>', self.device_name: '<a href="x">Output</a>'}
        texts = {label: label.text() for label in labels}
        for label, text in labels.items():
            label.setText(text)
        bar.setFixedHeight(max(76, bar.sizeHint().height()))
        for label, text in texts.items():
            label.setText(text)
        return bar

    def _menus(self):
        menu = self.menuBar().addMenu('&File')
        menu.addAction('Choose music folder...', self.choose_folder)
        self.recent_menu = menu.addMenu('Open previous library')
        self.recent_menu.aboutToShow.connect(self._fill_recent_menu)
        action = menu.addAction('Rescan music folder', self.load_library)
        action.setShortcut(QKeySequence('F5'))
        menu.addAction('Organize library...', self.organize_library)
        menu.addAction('Import playlists...', self._import_playlists)
        menu.addSeparator()
        self.empty_trash_action = menu.addAction('Empty Trash...', self.empty_trash)
        menu.addAction('Transcriptions...', self.show_transcriptions)
        menu.aboutToShow.connect(self._update_trash_action)
        menu.addSeparator()
        self.share_action = menu.addAction('Share my library on the LAN')
        self.share_action.setCheckable(True)
        self.share_action.setToolTip('Other AG CuteMusic on the LAN can browse it, play from it and copy from it')
        self.share_action.toggled.connect(self._share)
        menu.addAction('Cute Music Libraries...', self._libraries_dialog)
        menu.addSeparator()
        # served or not: not in the menu, Web libraries...' Enable (web.WebInfo)
        self.web_action = QAction('Make negatives for the LAN (web page)', self)
        self.web_action.setCheckable(True)
        self.web_action.setToolTip('A web page on the LAN where songs are sent, with a token, to have their negatives made here')
        self.web_action.toggled.connect(self._serve_web)
        self.web_view.serve_action = self.web_action
        self.web_libraries_action = menu.addAction('Web libraries...', lambda: self.web_view.show_info())
        menu.addSeparator()
        if sys.platform in ('darwin', 'win32'):     # updates of the standalone app (updater.py): on macOS in the application menu
            action = menu.addAction('Check for Updates...', lambda: self.updater.check(manual=True))
            action.setMenuRole(QAction.MenuRole.ApplicationSpecificRole)
        action = menu.addAction('Quit', self.close)
        action.setShortcut(QKeySequence.StandardKey.Quit)

        menu = self.menuBar().addMenu('&Play')
        for text, shortcut, slot in (('Play / Pause', 'Space', self.toggle), ('Next', 'Right', lambda: self._arrow(1)),
                                     ('Previous', 'Left', lambda: self._arrow(-1)), ('Stop', 'Ctrl+.', self.stop),
                                     ('Forward 10 s', 'Shift+Right', lambda: self._skip(10)),
                                     ('Back 10 s', 'Shift+Left', lambda: self._skip(-10))):
            action = menu.addAction(text, slot)
            # Right and Left (also with Ctrl): in the tree too (expand and collapse with + and -, or a double click);
            # the filter field keeps them for its cursor
            action.setShortcuts([QKeySequence(shortcut)])
        # Ctrl (Cmd) + Right and Left: the next and previous song, always (Right and Left alone, on Lyrics: its lines)
        from PyQt6.QtGui import QShortcut
        QShortcut(QKeySequence('Ctrl+Right'), self).activated.connect(self.next)
        QShortcut(QKeySequence('Ctrl+Left'), self).activated.connect(self.previous)
        menu.addSeparator()
        self.shuffle_action = menu.addAction('Shuffle')
        self.shuffle_action.setCheckable(True)
        self.shuffle_action.setShortcut(QKeySequence('Ctrl+Shift+S'))     # (Ctrl+S, Cmd+S on macOS: Find)
        self.shuffle_action.toggled.connect(self._shuffle_toggled)
        self.repeat_action = menu.addAction('Repeat')
        self.repeat_action.setCheckable(True)
        self.repeat_action.setShortcut(QKeySequence('Ctrl+R'))
        self.repeat_action.toggled.connect(self._repeat_toggled)
        menu.addSeparator()
        self.follow_menu = menu.addMenu('Follow')       # another player on the LAN, mirrored (sync.py)
        self.follow_menu.aboutToShow.connect(self._fill_follow_menu)
        self._fill_follow_menu()        # (never empty: an empty submenu is not shown on every desktop)
        action = menu.addAction('Allow control from the LAN')
        action.setCheckable(True)
        action.setChecked(util.settings().value('sync/control', False, type=bool))
        action.toggled.connect(self._control_toggled)
        self.share_podcasts_action = menu.addAction('Share my podcasts on the LAN')
        self.share_podcasts_action.setCheckable(True)
        self.share_podcasts_action.setChecked(util.settings().value('podcasts/share', False, type=bool))
        self.share_podcasts_action.toggled.connect(self._share_podcasts_toggled)
        self.podcasts_view.share_action = self.share_podcasts_action
        menu.addSeparator()
        self.output_menu = menu.addMenu('Output device')
        self.output_menu.aboutToShow.connect(self._fill_output_menu)
        menu.addAction('Play together...', self._show_together)         # several computers in sync (together.py)
        action = menu.addAction('Play on a new output when plugged in')
        action.setCheckable(True)
        action.setChecked(util.settings().value('player/auto_switch_outputs', True, type=bool))
        action.toggled.connect(lambda on: (util.settings().setValue('player/auto_switch_outputs', on),
                                           setattr(self.player, 'auto_switch_outputs', on)))
        self._output_tooltip()          # the device's name above the volume
        from cutemusic import driver as _driver
        if _driver.supported():         # the AG Podcast Mixer driver (driver.py): installed, updated, removed
            self.driver_action = menu.addAction('Install AG Podcast Mixer driver...', self._driver_action)
            menu.aboutToShow.connect(self._update_driver_action)
        menu.addSeparator()
        menu.addAction('Save queue as playlist...', self._save_queue_as_playlist)
        action = menu.addAction('Show playing track', lambda: self.show_playing_track())
        action.setShortcut(QKeySequence('Ctrl+L'))

        menu = self.menuBar().addMenu('&View')
        for index, (key, label) in enumerate(PAGES):
            action = menu.addAction(label, lambda index=index: self.visuals.show_page(index))
            action.setShortcut(QKeySequence(f'Ctrl+{index + 1}'))
        action = menu.addAction('Next view', self.visuals.next_page)
        # (Qt's Ctrl is Cmd on macOS, its Meta the Control key: Cmd+Tab is the system's application switcher)
        action.setShortcut(QKeySequence('Meta+Tab' if sys.platform == 'darwin' else 'Ctrl+Tab'))
        menu.addAction('Next VU style', self.visuals.vu.next_style)
        # what plays, in detail (playinginfo.py): Cmd+I on macOS, Ctrl+I elsewhere; pressed again, closed
        self.info_action = menu.addAction('Info', self.show_info)
        self.info_action.setShortcut(QKeySequence('Ctrl+I'))
        menu.addSeparator()
        # the music browser (the tabs at the left): shown or hidden by hand, or hidden by itself on the mixer while
        # nothing plays (back when leaving the mixer)
        self.library_action = menu.addAction('Music browser', lambda: self.set_library_shown(self.library_action.isChecked()))
        self.library_action.setCheckable(True)
        self.library_action.setShortcut(QKeySequence('Ctrl+B'))
        # the markers' line under the play line, its + and speech bubble (ui.conf player/marker_bar: off at first)
        self.marker_bar_action = menu.addAction('Marker bar', lambda: self.set_marker_bar(self.marker_bar_action.isChecked()))
        self.marker_bar_action.setCheckable(True)
        self.marker_bar_action.setChecked(util.settings().value('player/marker_bar', False, type=bool))
        self.set_marker_bar(self.marker_bar_action.isChecked(), save=False)
        self.negatives_action = menu.addAction('Negatives (no singer, for karaoke)',
                                               lambda: self.tabs.setCurrentWidget(self.negatives_browser))
        self.negatives_action.setShortcut(QKeySequence('Ctrl+K'))
        self.stop_negatives_action = menu.addAction('Stop making negatives (the rest kept queued)', self.negatives.stop)
        self.stop_negatives_action.setEnabled(False)
        # the web page's users: their tokens, names and email addresses, edited (web.Subscriptions)
        self.web_users_action = menu.addAction('Web users...', lambda: self.web_view.show_subscriptions())
        # how they are made: quality (overlapping windows), device, windows a pass; from the next song on
        from cutemusic import negatives as _negatives
        settings_menu = self.negatives_settings_menu = menu.addMenu('Negatives settings')

        def choices(title, items, current, choose):
            settings_menu.addSection(title)
            group = QActionGroup(settings_menu)
            for key, label in items:
                action = settings_menu.addAction(label, lambda key=key: choose(key))
                action.setCheckable(True)
                action.setChecked(key == current)
                group.addAction(action)
        choices('Quality', [(key, label) for key, label, overlap in _negatives.QUALITIES], _negatives.quality(), _negatives.set_quality)
        choices('Runs on', _negatives.DEVICES, _negatives.device(), _negatives.set_device)
        choices('Windows a pass', [(size, str(size)) for size in _negatives.BATCHES], _negatives.batch(), _negatives.set_batch)
        if self.dock_icon is not None:
            action = menu.addAction('Live Dock icon')
            action.setCheckable(True)
            action.setChecked(util.settings().value('view/live_dock_icon', True, type=bool))
            action.toggled.connect(lambda on: (self.dock_icon.set_enabled(on), util.settings().setValue('view/live_dock_icon', on)))
        # the amplifier's front plate (also its panel's context menu)
        from cutemusic.amp import PLATES
        amp = self.visuals.amp
        plates = menu.addMenu('Amplifier plate')
        group = QActionGroup(plates)
        for key, label in PLATES:
            action = plates.addAction(label.replace(' plate', ''), lambda key=key: amp.set_plate(key))
            action.setCheckable(True)
            action.setData(key)
            group.addAction(action)
        plates.aboutToShow.connect(lambda: [action.setChecked(action.data() == amp.plate) for action in plates.actions()])
        from cutemusic.amp import KNOBS
        knobs = menu.addMenu('Amplifier knobs')
        group = QActionGroup(knobs)
        for key, label in KNOBS:
            action = knobs.addAction(label.replace(' knobs', ''), lambda key=key: amp.set_knobs(key))
            action.setCheckable(True)
            action.setData(key)
            group.addAction(action)
        knobs.aboutToShow.connect(lambda: [action.setChecked(action.data() == amp.knob_style) for action in knobs.actions()])
        menu.addSeparator()
        action = menu.addAction('Dock at the right', lambda: self.dock_right())
        action.setShortcut(QKeySequence('Ctrl+D'))
        self.full_screen_action = menu.addAction('Full screen', self.toggle_full_screen)
        # Ctrl+F (Cmd+F on macOS; Find has no shortcut), on macOS its own apps' Control+Cmd+F too
        self.full_screen_action.setShortcuts([QKeySequence('Ctrl+F'), QKeySequence('Ctrl+Meta+F')]
                                             if sys.platform == 'darwin' else [QKeySequence('Ctrl+F')])
        self.full_screen_action.setCheckable(True)
        menu.addSeparator()
        from cutemusic.theme import THEMES, set_theme, theme
        themes = menu.addMenu('Theme')          # as the amplifier's plate: Follow system, Light, Dark
        group = QActionGroup(themes)
        for key, label in THEMES:
            action = themes.addAction(label, lambda key=key: set_theme(key))
            action.setCheckable(True)
            action.setData(key)
            group.addAction(action)
        themes.aboutToShow.connect(lambda: [action.setChecked(action.data() == theme()) for action in themes.actions()])
        # the karaoke features (general/karaoke, off at first): the negatives and the web libraries, their menus,
        # right-click items and tabs; off, only hidden (a web page being served goes on)
        self.karaoke_action = menu.addAction('Enable karaoke features')
        self.karaoke_action.setCheckable(True)
        self.karaoke_action.setChecked(karaoke_enabled())
        self.karaoke_action.toggled.connect(self.set_karaoke_features)
        from cutemusic import online
        action = menu.addAction('Look up lyrics and covers online')
        action.setCheckable(True)
        action.setChecked(online.enabled())
        action.toggled.connect(lambda on: (online.set_enabled(on), on and self.online.want(self.queue.current)))
        # the lyrics found online for the track playing are wrong (another song's, or it has none): forgotten
        self.forget_lyrics_action = menu.addAction('Wrong lyrics for this song: remove them', self._forget_lyrics)
        menu.aboutToShow.connect(lambda: self.forget_lyrics_action.setEnabled(
            self.queue.current is not None and online.cached_lyrics(self.queue.current) is not None))
        menu.addSeparator()
        action = menu.addAction('Find', lambda: (self.browser.filter.setFocus(), self.browser.filter.selectAll()))
        action.setShortcut(QKeySequence('Ctrl+S'))      # Cmd+S on macOS: the search field (Ctrl+F, Cmd+F: full screen)
        for index, (key, label) in enumerate(MODES):
            action = menu.addAction(f'By {label.lower()}', lambda index=index: self.browser.mode.setCurrentIndex(index))
            # macOS: Cmd+Option (Cmd+Shift+3, 4 and 5 are the system's screenshots)
            action.setShortcut(QKeySequence(f'Ctrl+Alt+{index + 1}' if sys.platform == 'darwin' else f'Ctrl+Shift+{index + 1}'))
        menu = self.menuBar().addMenu('&Help')
        action = menu.addAction(f'About {APP_NAME}', self.show_about)
        action.setMenuRole(QAction.MenuRole.AboutRole)      # macOS: in the application's menu, as its apps have it

    WEBSITE = 'https://ag-projects.com'

    def show_about(self):
        """About: the application's icon, name, version, what it is, its web site."""
        from PyQt6.QtWidgets import QDialog, QDialogButtonBox, QVBoxLayout
        from cutemusic import __doc__ as description, __version__
        dialog = QDialog(self)
        dialog.setWindowTitle(f'About {APP_NAME}')
        dialog.setModal(True)
        layout = QVBoxLayout(dialog)
        layout.setContentsMargins(28, 22, 28, 16)
        layout.setSpacing(8)
        from cutemusic import appicon       # the icon, its needles up: music playing
        image = appicon.pixmap(256, appicon.PLAYING)
        image.setDevicePixelRatio(2.0)      # 128 points, sharp on a Retina screen
        picture = QLabel()
        picture.setPixmap(image)
        picture.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(picture)
        name = QLabel(APP_NAME)
        font = name.font()
        font.setPointSizeF(font.pointSizeF() * 1.6)
        font.setBold(True)
        name.setFont(font)
        name.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(name)
        version = QLabel(f'Version {__version__}')
        version.setAlignment(Qt.AlignmentFlag.AlignCenter)
        version.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        layout.addWidget(version)
        layout.addSpacing(6)
        about = QLabel((description or '').strip().rstrip('.') + '.')
        about.setWordWrap(True)
        about.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(about)
        site = QLabel(f'<a href="{self.WEBSITE}">{self.WEBSITE.split("//", 1)[1]}</a>')
        site.setOpenExternalLinks(True)
        site.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(site)
        rights = QLabel('Copyright \u00a9 2026 AG Projects')
        rights.setStyleSheet('color: gray')
        rights.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(rights)
        license = QLabel('License: <a href="https://www.gnu.org/licenses/gpl-3.0.html">GNU GPL version 3 or later</a>')
        license.setStyleSheet('color: gray')
        license.setOpenExternalLinks(True)
        license.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(license)
        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Close)
        buttons.rejected.connect(dialog.reject)
        layout.addSpacing(6)
        layout.addWidget(buttons)
        dialog.setFixedWidth(380)
        dialog.exec()

    # The library

    def load_library(self):
        self.root = music_folder()
        # the library last shown: whatever this computer's is (no music folder here: the more so)
        if not getattr(self, '_library_restored', False):
            self._library_restored = True
            QTimer.singleShot(0, self._restore_library)
        QTimer.singleShot(0, lambda: self._scan_negatives(cached=True))       # the music folder's negatives
        if not os.path.isdir(self.root):
            self.browser.set_tracks([], self.root)
            self.browser.status.setText(f'{self.root} does not exist: File -> Choose music folder...')
            return
        cached = self.scanner.cached(self.root)
        if cached:
            self._local_library(cached)
        self.scanner.scan(self.root)

    def _restore_library(self):
        """The library on the LAN (or a public server) shown when the application last quit, read again (as its roaming
        says); not there (its server, or this computer's network, not up yet): this computer's meanwhile, tried again
        every RESTORE_AGAIN s, at the address Bonjour tells by then, until it is read or a library is chosen."""
        try:
            last = json.loads(util.settings().value('sharing/last', '', type=str) or 'null')
        except ValueError:
            last = None
        if not isinstance(last, dict) or not last.get('address'):
            log.info("[sharing] no library last shown but this computer's")
            return
        last['name'] = (last.get('name') or last['address']).removesuffix(' (away)')
        last['address'] = last.get('lan') or last['address']
        log.info(f'[sharing] showing {last["name"]} again (last shown): {last["address"]}')
        self._restoring = last
        self._show_library(last, restoring=True)

    RESTORE_AGAIN = 10      # s
    _restoring = None       # the library last shown, not read yet since the start

    def _restore_again(self):
        last = self._restoring
        if last is None:
            return
        found = next((entry for entry in self.discovery.libraries.values() if last.get('id') and entry.get('id') == last['id']), None)
        if found is not None and found['address'] != last['address']:
            log.info(f'[sharing] {last["name"]} is at {found["address"]} now')
            last['address'] = last['lan'] = found['address']
        self._show_library(last, restoring=True)

    def _local_library(self, tracks):
        """This computer's tracks: in the tree unless a library on the LAN is shown, shared when sharing."""
        self.local_tracks = tracks
        self._tracks_by_path = {track.path: track for track in tracks}
        self._resolver = None
        self.library_server.set_library(tracks, self.root)
        self.history_view.set_library(tracks)
        self.playlist_view.set_library(tracks, self.root)
        if self.remote is None:
            self.browser.set_tracks(tracks, self.root)

    # Player sync (sync.py, doc/player-sync.md)

    def track_ref(self, track):
        from cutemusic.sync import ref
        return ref(track, self.root)

    def _refs(self):
        if self._resolver is None:
            from cutemusic.sync import Resolver
            self._resolver = Resolver()
            self._resolver.add(self.local_tracks, self.root)
            self._resolver.add(self.remote_tracks)
        return self._resolver

    def resolve_ref(self, ref):
        """The track a ref names on this computer (its library, else the library on the LAN last read), or None."""
        return self.podcasts.resolve(ref) or self._refs().resolve(ref)      # (a podcast's episode: streamed)

    @staticmethod
    def _at_source(track, endpoint):
        """The URL of endpoint (file, cover, levels) for a song, at the library or the player it comes from."""
        from cutemusic.sharing import library_id
        return f'{track["remote"].rstrip("/")}/{endpoint}?' + urllib.parse.urlencode(
            dict(path=track['rel'], client=library_id(), name=os.path.basename(track['rel'])))

    def levels_entry(self, track):
        """Where the levels of track may be found (levels.find): its file; not here: the same song in this computer's
        library, where it comes from, the same song in the library on the LAN read, the other players."""
        entry = dict(path=track.path, duration=track.get('duration'))
        if os.path.exists(track.path) or not track.get('remote') or not track.get('rel'):
            return entry
        others = []
        for other in self._refs().copies(track):
            if not other.get('remote'):
                if not entry.get('copy') and os.path.exists(other['path']):
                    entry['copy'] = other['path']
            elif other.get('rel') and (other['remote'], other['rel']) != (track['remote'], track['rel']):
                others.append((urllib.parse.urlsplit(other['remote']).netloc, self._at_source(other, 'levels')))
        # (a player that handed over serves the levels of its queue's songs, as a library does)
        entry.update(self._levels_around(), url=self._at_source(track, 'file'), levels=self._at_source(track, 'levels'),
                     others=others, ref=self.track_ref(track))
        return entry

    def _levels_around(self):
        """Who may have a song's levels, asked by its tags: the libraries on the LAN, the other players."""
        from cutemusic.sync import reachable
        return dict(libraries=[(library['name'], library['address']) for library in self.discovery.libraries.values()],
                    players=[(player['name'], player['address']) for player in self.player_discovery.players.values()
                             if reachable(player['address'])])

    def levels_entry_of(self, ref):
        """levels_entry for a followed player's song not known here: by its ref alone."""
        return dict(self._levels_around(), path=f'{ref.get("library_id")}/{ref.get("rel")}', ref=ref,
                    duration=(ref.get('tags') or {}).get('duration'))

    def organize_library(self):
        """Compilations gathered, album folders named with their year, duplicates shown (organizer.py)."""
        from cutemusic.organizer import OrganizerDialog
        dialog = OrganizerDialog(self.local_tracks, self.root, self)
        dialog.organized.connect(self._organized)
        dialog.exec()

    def _organized(self, moved):
        """Files moved (old path: new): the queue and the history follow them, the library is read again."""
        for track in self.queue.tracks:
            if track.path in moved:
                track['path'] = moved[track.path]
        self.history.rename(moved)
        self._save_queue()
        self._prepare_next()
        self.history_view.refresh()
        self.load_library()

    def edit_tags(self, tracks, title):
        """Year, artist, album of tracks written in their files (tagedit.py); the queue follows, the library is
        read again (only the files changed) and the first of them selected in it."""
        from cutemusic.tagedit import TagEditor
        writer = None       # this computer's songs: written here (tagedit's own)
        if tracks and tracks[0].get('remote'):
            # another computer's songs (it gave this one write rights): sent to it, written there
            from cutemusic.sharing import post

            def remote_writer(track, changes):
                answer = post(track['remote'], '/tags', dict(changes, path=track['rel']))
                return None if answer.get('ok') else answer.get('error') or 'refused'
            writer = remote_writer
        known = self.browser.tracks if writer is not None else self.local_tracks
        genres = {genre for track in known for genre in (track.get('genres') or [])}
        dialog = TagEditor(tracks, title, self, genres, writer)
        dialog.edited.connect(self._tags_edited)
        dialog.exec()

    def set_colors(self, tracks, name, on):
        """A color marker on (or off) for tracks, written in their files (colors.py); the queue follows, the library
        is read again (only the files changed)."""
        from cutemusic.colors import NAMES, write_colors
        from PyQt6.QtWidgets import QApplication
        tracks = [track for track in tracks if not track.get('remote') and not track.get('pending')]
        changed, errors = [], []
        QApplication.setOverrideCursor(Qt.CursorShape.WaitCursor)
        try:
            for track in tracks:
                colors = set(track.get('colors') or ())
                wanted = colors | {name} if on else colors - {name}
                if wanted == colors:
                    continue
                wanted = [color for color in NAMES if color in wanted]
                error = write_colors(track.path, wanted)
                if error:
                    errors.append(f'{track.path}: {error}')
                    continue
                track['colors'] = wanted
                changed.append(track)
        finally:
            QApplication.restoreOverrideCursor()
        for error in errors:
            log.warning(f'[colors] {error}')
        if changed:
            edited = {track.path: track for track in changed}
            for track in self.queue.tracks:
                if track.path in edited and track is not edited[track.path]:
                    track['colors'] = list(edited[track.path]['colors'])
            self._save_queue()
            self.browser.rebuild()
            self.negatives_browser.rebuild()
            shown = getattr(self, '_now_playing_shown', None)     # the bar's song among them: its dots
            if shown is not None and shown[0] is not None and shown[0].path in edited:
                shown[0]['colors'] = list(edited[shown[0].path]['colors'])
                self._show_now_playing(*shown)
            self.scanner.scan(self.root)
        if errors:
            self._warn('Colors', f'{len(errors)} of {len(tracks)} files not written:\n\n' +
                                '\n'.join(errors[:10]) + ('\n...' if len(errors) > 10 else ''))

    def _tags_edited(self, tracks, changes):
        edited = {track.path: track for track in tracks}
        for track in self.queue.tracks:
            if track.path in edited and track is not edited[track.path]:
                for key in ('year', 'artist', 'albumartist', 'album', 'genres'):
                    track[key] = edited[track.path].get(key)
        self._save_queue()
        self._reveal = tracks[0]
        self.browser.tags_changed()     # (a genre new: in the Genre filter at once)
        self._reveal_track()
        if not any(track.get('remote') for track in tracks):      # (another computer's: it read them again itself)
            self.scanner.scan(self.root)

    def rename_track(self, track):
        """A song renamed in its folder (Rename...): this computer's here (library.rename_song), another computer's
        by it (write rights there: sharing.post /rename); the queue follows, the library shown again."""
        from PyQt6.QtWidgets import QInputDialog
        old_name = os.path.basename(track.get('rel') or track.path)
        base = os.path.splitext(old_name)[0]
        name, ok = QInputDialog.getText(self, 'Rename', f'New name of "{old_name}" (its folder and extension kept):',
                                        text=base)
        name = name.strip()
        if not ok or not name or name == base:
            return
        old_path = track.path
        if track.get('remote'):
            from cutemusic.sharing import cache_root, post
            answer = post(track['remote'], '/rename', dict(path=track['rel'], name=name))
            if not answer.get('ok'):
                self._warn('Rename', f'{old_name}: {answer.get("error") or "refused"}')
                return
            rel = answer['path']
            identifier = (self.remote or {}).get('id') or track.get('library') or ''
            changes = dict(rel=rel, path=os.path.join(cache_root(identifier), *rel.split('/')))
            told = answer.get('track') or {}
            changes.update({key: told[key] for key in ('title', 'artist', 'albumartist', 'album', 'genres', 'year', 'track',
                                                       'disc') if key in told})
            log.info(f'[sharing] renamed {track["rel"]} -> {rel} on {track["remote"]}')
        else:
            from cutemusic.library import rename_song
            target, error = rename_song(old_path, name)
            if error:
                self._warn('Rename', f'{old_name}: {error}')
                return
            changes = dict(path=target)
            log.info(f'[library] renamed {old_path} -> {target}')
        for queued in [track] + [queued for queued in self.queue.tracks if queued.path == old_path and queued is not track]:
            queued.update(changes)
        self._save_queue()
        self.browser.tags_changed()
        if not track.get('remote'):
            self.scanner.scan(self.root)

    def add_files(self, paths, target):
        """Files and folders dropped on the library shown, or Add Files...: looked at first (adding.analyze, in a
        thread: their tags, where each would go, what is there already or looks like a song the library has), shown
        (adding.PreviewWindow) to tick what goes; only then copied (_copy_files)."""
        import threading
        from cutemusic.adding import PreviewWindow, _key, analyze
        if self._adding is not None:        # one at a time: the one going shown
            self._adding.show()
            self._adding.raise_()
            return
        remote = self.remote
        root = self.root
        name = remote['name'] if remote is not None else 'this computer'
        where = (f'into {target}' if target else 'at the top' if target == '' else 'into folders by their tags')
        if remote is not None:
            there = {track.get('rel') for track in self.remote_tracks}
            exists = there.__contains__
        else:
            exists = lambda relative: os.path.lexists(os.path.join(root, *relative.split('/')))   # noqa: E731
        known = {}
        for track in (self.remote_tracks if remote is not None else self.local_tracks):
            if track.get('title'):
                known.setdefault((_key(track['title']), _key(track.get('artist') or track.get('albumartist'))),
                                 f'{track.get("artist") or "?"} \u2013 {track["title"]}')
        self._adding = True
        self.browser.status.setText(f'Looking at {len(paths)} item' + ('s' if len(paths) != 1 else '') + '...')

        def say(done, count):
            if done % 20 == 0:
                util.call_in_gui_thread(self.browser.status.setText, f'Reading the tags: {done} of {count}...')

        def work():
            try:
                parts = [part['name'] for part in (remote or {}).get('parts') or []] if remote is not None else None
                items, ignored = analyze(paths, target, exists, known, say, parts)
            except Exception as e:      # (a file that went away, unreadable)
                log.warning(f'[library] cannot look at {paths}: {e}')
                items, ignored = [], []
            util.call_in_gui_thread(show, items, ignored)

        def show(items, ignored):
            from PyQt6.QtWidgets import QMessageBox
            from cutemusic.adding import chosen
            self._adding = None
            self.browser.status.setText('')
            log.info(f'[library] to add to {name} ({where}): {sum(1 for i in items if i["song"])} songs, '
                     f'{len(ignored)} files left out')
            proposed = [item['checked'] for item in items]
            proposed_tags = [dict(item.get('tags') or {}) for item in items]
            if not any(item['song'] for item in items):
                QMessageBox.information(self, 'Add Files', 'No songs there' + (f' ({len(ignored)} other files, left out)'
                                                                              if ignored else '') + '.')
                return
            from cutemusic.adding import describe
            for line in describe(items, ignored, f'preview: adding to {name} {where} ({len(paths)} dropped: '
                                                  + ', '.join(paths[:5]) + (', ...' if len(paths) > 5 else '') + ')'):
                log.info(line)
            preview = PreviewWindow(name, where, items, ignored, self)
            accepted = preview.exec() == PreviewWindow.DialogCode.Accepted
            # what was changed in it (ticked, unticked), then what was decided
            changed = [item for item, before in zip(items, proposed) if item['checked'] != before and item['song']]
            for item in changed:
                log.info(f'[import]   {"ticked" if item["checked"] else "unticked"} in the preview: {item["rel"]}'
                         + (f' (look at: {", ".join(item["notes"])})' if item['notes'] else ''))
            for item, before in zip(items, proposed_tags):
                if (item.get('tags') or {}) != before:
                    log.info(f'[import]   edited in the preview: {item["rel"]}: {before} -> {item.get("tags") or {}}')
            log.info(f'[import] {"Add" if accepted else "Cancel"}: '
                     f'{sum(1 for item in items if item["song"] and item["checked"])} songs ticked, {len(changed)} '
                     f'changed in the preview' + (f', {len(chosen(items))} files to copy' if accepted else ''))
            if not accepted:
                return
            self._copy_files(chosen(items), name, where)

        threading.Thread(target=work, name='look at files', daemon=True).start()

    def transcribe_tracks(self, tracks):
        """Transcribe (Lyrics): the songs into the transcriptions' queue (transcribequeue.py: Whisper on this computer,
        one after the other, each one's speech as synced lyrics, an .lrc next to it), its window shown."""
        tracks = [track for track in tracks if track is not None and not track.get('pending')]
        if tracks:
            self.transcriptions.add(tracks)
        self.show_transcriptions()

    def show_transcriptions(self):
        """File -> Transcriptions...: the queue's window (each one's progress, Pause / Resume, Remove)."""
        from cutemusic.transcribequeue import TranscribeWindow
        if self._transcribe_window is None:
            self._transcribe_window = TranscribeWindow(self.transcriptions, self)
        self._transcribe_window.show()
        self._transcribe_window.raise_()

    def _transcribed(self, track):
        """One saved: its lyrics (its transcript) shown, when it plays."""
        self.browser.status.setText(f'Transcribed: {track.display_title}')
        self._show_lines(track)

    def _show_lines(self, track):
        """What is transcribed of track, all or so far: shown, when it is the one shown."""
        shown = self.track_shown
        if shown is not None and shown.path == track.path:
            self.visuals.lyrics_added(shown, self._position_seconds, self._duration)
            self.dock.lyrics.show_track(shown)
            self.dock._arrange()
            self.dock.lyrics.set_position(self._position_seconds, self._duration)
        # an episode still streamed: on from the file fetched for it, which the transcript's times are of
        current = self.queue.current
        if current is not None and current.path == track.path and self.player.streaming and not self.mirror.active:
            self.player.play_file(current.path, start=self._position_seconds, paused=self.player.state == 'paused')

    def _export_transcript(self, track):
        """Lyrics -> Export transcript...: the memo's transcript saved where asked, as text with times, plain text or
        subtitles (transcribe.export_transcript), its markers and notes in it."""
        from PyQt6.QtWidgets import QFileDialog
        from cutemusic.transcribe import EXPORTS, export_transcript
        if track is None:
            return
        base = os.path.splitext(track.path)[0]
        lrc = next((base + extension for extension in ('.lrc', '.LRC') if os.path.isfile(base + extension)), None)
        if lrc is None:
            self._warn('Export transcript', f'{track.display_title}: no transcript (.lrc) here')
            return
        folder = util.settings().value('transcribe/export_folder', os.path.expanduser('~/Documents'), type=str)
        name = re.sub(r'[/\\:*?"<>|]+', ' ', track.display_title).strip() or 'transcript'
        path, chosen = QFileDialog.getSaveFileName(self, 'Export transcript', os.path.join(folder, name + '.txt'),
                                                   ';;'.join(label for label, kind in EXPORTS))
        if not path:
            return
        kind = dict(EXPORTS).get(chosen, 'timed')
        if kind == 'srt' and not path.lower().endswith('.srt'):
            path = os.path.splitext(path)[0] + '.srt'
        elif kind != 'srt' and not os.path.splitext(path)[1]:
            path += '.txt'
        with open(lrc, encoding='utf-8', errors='replace') as f:
            text = f.read()
        heading = track.display_title + (f' \u2014 {track.get("album")}' if track.get('album') else '')
        try:
            with open(path, 'w', encoding='utf-8') as f:
                f.write(export_transcript(text, kind, heading, self.seek_slider.markers if track is self.queue.current
                                          else [], self._duration))
        except OSError as e:
            self._warn('Export transcript', f'{path}: {e.strerror or e}')
            return
        util.settings().setValue('transcribe/export_folder', os.path.dirname(path))
        log.info(f'[transcribe] {track.get("rel") or track.path}: exported ({kind}) to {path}')
        self.browser.status.setText(f'Transcript exported: {path}')
        util.reveal([path])

    def _clean_transcript(self, track):
        """Lyrics -> Clean up transcript: the memo's .lrc rewritten (transcribe.clean_lrc: its phrases begun with a
        capital, lines heard in silence and lines said again right after themselves left out), once confirmed: this
        computer's file; another computer's sent to it, the one before into its Trash (sharing.upload replace), the
        copy here too."""
        from cutemusic.transcribe import clean_lrc
        if track is None:
            return
        base = os.path.splitext(track.path)[0]
        lrc = next((base + extension for extension in ('.lrc', '.LRC') if os.path.isfile(base + extension)), None)
        if lrc is None:
            self._warn('Clean up transcript', f'{track.display_title}: no transcript (.lrc) here')
            return
        with open(lrc, encoding='utf-8', errors='replace') as f:
            text = f.read()
        cleaned, done = clean_lrc(text)
        log.info(f'[transcribe] clean up {track.get("rel") or lrc}: ' + ('; '.join(done) or 'nothing to do'))
        if not done:
            self.browser.status.setText(f'{track.display_title}: its transcript is clean already')
            return
        box = QMessageBox(QMessageBox.Icon.Question, 'Clean up transcript',
                          f'Clean up the transcript of "{track.display_title}"?', parent=self)
        box.setInformativeText('\n'.join('\u2022 ' + line for line in done) +
                               ('\n\nThe one before goes into the Trash on ' + ((self.remote or {}).get('name') or 'the server')
                                if track.get('remote') else ''))
        clean = box.addButton('Clean up', QMessageBox.ButtonRole.AcceptRole)
        box.addButton(QMessageBox.StandardButton.Cancel)
        box.exec()
        if box.clickedButton() is not clean:
            return
        if track.get('remote'):
            from cutemusic.sharing import upload
            temporary = lrc + '.cleaned'
            with open(temporary, 'w', encoding='utf-8') as f:
                f.write(cleaned)
            answer = upload(track['remote'], os.path.splitext(track['rel'])[0] + '.lrc', temporary, replace=True)
            if not answer.get('ok'):
                os.remove(temporary)
                self._warn('Clean up transcript', f'{track.display_title}: not written there: {answer.get("error")}')
                return
            os.replace(temporary, lrc)      # (the copy here: the same)
        else:
            with open(lrc, 'w', encoding='utf-8') as f:
                f.write(cleaned)
        log.info(f'[transcribe] {track.get("rel") or lrc}: cleaned up')
        self.browser.status.setText(f'{track.display_title}: transcript cleaned up')
        self.visuals.show_track(track)
        self.dock.show_track(track)

    def _offer_transcriptions(self):
        """Transcriptions not finished at the last quit: resumed at once, each from its last line (no question: File
        -> Transcriptions... to pause or remove them)."""
        entries = [entry for entry in self.transcriptions.entries if entry['state'] in ('paused', 'queued')]
        if not entries or self.transcriptions.running():
            return
        log.info('[transcribe] resumed at the start: ' + '; '.join(
            f'{entry["track"].get("title") or entry["key"]} (at {entry.get("until") or 0:.0f} s)' for entry in entries))
        self.transcriptions.resume_all()
        self.browser.status.setText(f'Transcribing again: {len(entries)} not finished (File -> Transcriptions...)')

    def _copy_files(self, jobs, name, where):
        """The files ticked (jobs: [(file, rel)]) copied into the library shown (adding.py: never over another
        file): this computer's, into its folder; another computer's, sent to it (write rights there). In a thread,
        its window (adding.ProgressWindow) and the status bar telling how far; the library read again after."""
        import threading
        from cutemusic.adding import Cancelled, ProgressWindow, copy_in
        remote = self.remote
        address = ((self.remote_tracks[0].get('remote') if self.remote_tracks else None) or remote['address']) \
            if remote is not None else None
        root = self.root
        stop = threading.Event()
        window = self._adding = ProgressWindow(name, where, stop.set, self)
        window.show()

        def gui(function, *args):
            util.call_in_gui_thread(function, *args)

        def work():
            from cutemusic.sharing import upload
            sizes = [os.path.getsize(file) for file, _, _ in jobs]
            gui(window.planned, len(jobs), sum(sizes))
            done, added, skipped, errors = 0, 0, [], []
            log.info(f'[library] adding {len(jobs)} files to {name} ({where})')
            for index, ((file, relative, tags), size) in enumerate(zip(jobs, sizes)):
                if stop.is_set():
                    break
                base = done
                gui(window.file_started, index, relative, size)
                gui(self.browser.status.setText, f'Adding to {name}: {index + 1} of {len(jobs)}')
                last = [0.0]

                def progress(sent, base=base, last=last):
                    import time
                    if stop.is_set() and sent < size:
                        raise Cancelled()
                    if time.monotonic() - last[0] > 0.2 or sent >= size:
                        last[0] = time.monotonic()
                        gui(window.progress, sent, base + sent)
                try:
                    if remote is not None:
                        answer = upload(address, relative, file, progress)
                        why = None if answer.get('ok') else \
                            'there already' if answer.get('status') == 409 else answer.get('error')
                    else:
                        why = copy_in(file, root, relative, progress)
                    if why is None and tags:        # (the copy's, never the file it came from)
                        if remote is not None:
                            from cutemusic.sharing import post
                            tagged = post(address, '/tags', dict(tags, path=relative))
                            untagged = None if tagged.get('ok') else tagged.get('error') or 'refused'
                        else:
                            from cutemusic.library import write_tags
                            untagged = write_tags(os.path.join(root, *relative.split('/')), tags)
                        if untagged:
                            log.warning(f'[library] {relative}: added, not tagged {tags}: {untagged}')
                        else:
                            log.info(f'[library] {relative}: tagged {tags}')
                except Cancelled:
                    gui(window.file_done, relative, 'error', 'stopped')
                    break
                done += size
                gui(window.progress, size, done)
                if why is None:
                    added += 1
                    gui(window.file_done, relative, 'added')
                elif why == 'there already':
                    skipped.append(relative)
                    gui(window.file_done, relative, 'there')
                else:
                    errors.append(f'{relative}: {why}')
                    gui(window.file_done, relative, 'error', why)
                    if remote is not None and 'Read only' in why:
                        break
            log.info(f'[library] {added} files added to {name}' + (f', {len(skipped)} there already' if skipped else '')
                     + (f', {len(errors)} not: {errors[0]}' if errors else '') + (' (stopped)' if stop.is_set() else ''))
            gui(finished, len(jobs), added, skipped, errors, stop.is_set())

        def finished(count, added, skipped, errors, cancelled):
            self._adding = None
            text = (f'{added} of {count} files added to {name}' if count else 'Nothing to add: no songs there') + \
                (f', {len(skipped)} there already' if skipped else '') + (f', {len(errors)} not added' if errors else '')
            self.browser.status.setText(text)
            window.all_done(text, cancelled)
            if added:
                if remote is not None:
                    if self.remote is remote:
                        self._show_library(remote)      # read again (the songs sent)
                else:
                    self.scanner.scan(self.root)

        threading.Thread(target=work, name='add files', daemon=True).start()

    def rename_folder(self, track):
        """The folder of a song renamed where it is (Rename Folder...; not the library's own folder): this computer's
        here (library.rename_folder), another computer's by it (write rights there: sharing.post /renamefolder); its
        songs follow, in the queue too, the library shown again."""
        from PyQt6.QtWidgets import QInputDialog, QMessageBox
        rel = track.get('rel') or os.path.relpath(track.path, self.root).replace(os.sep, '/')
        folder = rel.rpartition('/')[0]
        if not folder:
            QMessageBox.information(self, 'Rename Folder', f'"{os.path.basename(rel)}" is in the library\'s own folder.')
            return
        old_name = folder.rpartition('/')[2]
        name, ok = QInputDialog.getText(self, 'Rename Folder', f'New name of the folder "{folder}":', text=old_name)
        name = name.strip()
        if not ok or not name or name == old_name:
            return
        if track.get('remote'):
            from cutemusic.sharing import cache_root, post
            answer = post(track['remote'], '/renamefolder', dict(path=track['rel'], name=name))
            if not answer.get('ok'):
                self._warn('Rename Folder', f'{folder}: {answer.get("error") or "refused"}')
                return
            identifier = (self.remote or {}).get('id') or track.get('library') or ''
            renamed = {}
            for item in answer.get('tracks') or []:
                told = item.get('track') or {}
                new_rel = told.get('path') or ''
                changes = dict(rel=new_rel, path=os.path.join(cache_root(identifier), *new_rel.split('/')))
                changes.update({key: told[key] for key in ('title', 'artist', 'albumartist', 'album', 'genres', 'year',
                                                           'track', 'disc') if key in told})
                renamed[item.get('old')] = changes
            for known in {id(t): t for t in self.remote_tracks + self.browser.tracks + self.queue.tracks}.values():
                if known.get('remote') == track['remote'] and known.get('rel') in renamed:
                    known.update(renamed[known['rel']])
            log.info(f'[sharing] folder {folder} -> {answer.get("path")} on {track["remote"]} ({len(renamed)} songs)')
        else:
            from cutemusic.library import rename_folder
            old = os.path.dirname(track.path)
            target, error = rename_folder(old, name, self.root)
            if error:
                self._warn('Rename Folder', f'{folder}: {error}')
                return
            prefix = old.rstrip(os.sep) + os.sep
            for queued in self.queue.tracks:
                if queued.path.startswith(prefix):
                    queued['path'] = os.path.join(target, queued.path[len(prefix):])
            log.info(f'[library] folder {old} -> {target}')
        self._save_queue()
        self.browser.tags_changed()
        if not track.get('remote'):
            self.scanner.scan(self.root)

    def move_to_trash(self, tracks, title):
        """Songs moved to the Trash in the music folder (trash.py), once confirmed: out of the queue, the library read
        again."""
        from cutemusic.trash import move_to_trash
        if self.web_token is not None:      # a token's songs: removed (web.py), not the music folder's Trash
            return self._web_remove(tracks)
        if tracks and all(track.get('remote') for track in tracks) and self.browser.remote_write:
            return self._trash_remote(tracks, title)      # another computer's, that lets this one change them
        tracks = [track for track in tracks if not track.get('remote')]
        if not tracks:
            return
        count = f'{len(tracks)} song' + ('s' if len(tracks) != 1 else '')
        if len(tracks) == 1:
            what = f'"{title}"'
        elif title.endswith(' selected'):
            what = count
        else:
            what = f'"{title}" ({count})'
        box = QMessageBox(QMessageBox.Icon.Question, 'Move to Trash', f'Move {what} to the Trash?', parent=self)
        box.setInformativeText('They are taken out of the library, into the Trash in the music folder. '
                               'File -> Empty Trash deletes them for good.')
        box.setDetailedText('\n'.join(track.path for track in tracks))
        move = box.addButton('Move to Trash', QMessageBox.ButtonRole.DestructiveRole)
        box.addButton(QMessageBox.StandardButton.Cancel)
        box.setDefaultButton(move)
        box.exec()
        if box.clickedButton() is not move:
            return
        paths = {track.path for track in tracks}
        gone = [index for index, track in enumerate(self.queue.tracks) if track.path in paths]
        if gone:
            if self.queue.current is not None and self.queue.current.path in paths:
                self.player.stop()      # the file is not held open while it is moved
            self._remove_from_queue(gone)
        moved, errors = move_to_trash(sorted(paths), self.root)
        self.browser.status.setText(f'{moved} song' + ('s' if moved != 1 else '') + ' moved to the Trash')
        if errors:
            self._warn('Move to Trash', f'{len(errors)} not moved:\n\n' + '\n'.join(errors[:10]) +
                                ('\n...' if len(errors) > 10 else ''))
        self.scanner.scan(self.root)

    def _trash_remote(self, tracks, title):
        """Another computer's songs moved to its own Trash (write rights there: sharing.post /trash), once confirmed:
        out of the queue and of the library shown."""
        from cutemusic.sharing import post
        count = f'{len(tracks)} song' + ('s' if len(tracks) != 1 else '')
        name = (self.remote or {}).get('name') or 'the other computer'
        what = f'"{title}"' if len(tracks) == 1 else count
        box = QMessageBox(QMessageBox.Icon.Question, 'Move to Trash', f'Move {what} to the Trash on {name}?', parent=self)
        box.setInformativeText('They are taken out of its library, into the Trash in its music folder '
                               '(File -> Empty Trash there deletes them for good).')
        box.setDetailedText('\n'.join(track['rel'] for track in tracks))
        move = box.addButton('Move to Trash', QMessageBox.ButtonRole.DestructiveRole)
        box.addButton(QMessageBox.StandardButton.Cancel)
        box.setDefaultButton(move)
        box.exec()
        if box.clickedButton() is not move:
            return
        gone, errors = set(), []
        for track in tracks:
            answer = post(track['remote'], '/trash', dict(path=track['rel']))
            if answer.get('ok'):
                gone.add(track.path)
            else:
                errors.append(f'{track["rel"]}: {answer.get("error") or "refused"}')
        log.info(f'[sharing] {len(gone)} songs moved to the Trash on {name}' + (f', {len(errors)} not' if errors else ''))
        queued = [index for index, track in enumerate(self.queue.tracks) if track.path in gone]
        if queued:
            if self.queue.current is not None and self.queue.current.path in gone:
                self.player.stop()
            self._remove_from_queue(queued)
        self.remote_tracks = [track for track in self.remote_tracks if track.path not in gone]
        self.browser.tracks = [track for track in self.browser.tracks if track.path not in gone]
        self.browser.tags_changed()
        self.browser.status.setText(f'{len(gone)} song' + ('s' if len(gone) != 1 else '') + f' moved to the Trash on {name}')
        if errors:
            self._warn('Move to Trash', f'{len(errors)} not moved:\n\n' + '\n'.join(errors[:10]) +
                                ('\n...' if len(errors) > 10 else ''))

    def _update_trash_action(self):
        from cutemusic.trash import trash_contents
        files, size = trash_contents(self.root) if self.root else (0, 0)
        self.empty_trash_action.setEnabled(files > 0)
        self.empty_trash_action.setText(f'Empty Trash ({files} files, {size / 1e6:.0f} MB)...' if files else 'Empty Trash')

    def empty_trash(self):
        from cutemusic.trash import empty_trash, trash_contents, trash_folder
        files, size = trash_contents(self.root)
        if not files:
            return
        box = QMessageBox(QMessageBox.Icon.Warning, 'Empty Trash',
                          f'Delete the {files} files in the Trash ({size / 1e6:.0f} MB) for good?', parent=self)
        box.setInformativeText(f'{trash_folder(self.root)}\n\nThis cannot be undone.')
        delete = box.addButton('Empty Trash', QMessageBox.ButtonRole.DestructiveRole)
        box.addButton(QMessageBox.StandardButton.Cancel)
        box.setDefaultButton(QMessageBox.StandardButton.Cancel)
        box.exec()
        if box.clickedButton() is not delete:
            return
        error = empty_trash(self.root)
        if error:
            self._warn('Empty Trash', f'Not all deleted: {error}')
        else:
            self.browser.status.setText(f'Trash emptied: {files} files deleted')

    def _fill_recent_menu(self):
        menu = self.recent_menu
        menu.clear()
        current = os.path.normpath(self.root)
        folders = library.recent_folders()
        if current not in [os.path.normpath(folder) for folder in folders]:     # the one open: listed from the start
            folders.insert(0, self.root)
        for folder in folders:
            shown = folder.replace(os.path.expanduser('~'), '~', 1) if folder.startswith(os.path.expanduser('~')) else folder
            exists = os.path.isdir(folder)
            action = menu.addAction(shown if exists else f'{shown} (not found)')
            action.setCheckable(True)
            action.setChecked(os.path.normpath(folder) == current)
            action.setEnabled(exists)
            action.triggered.connect(lambda checked, folder=folder: self.open_folder(folder))
        menu.addSeparator()
        menu.addAction('Clear list', library.clear_recent_folders)

    def open_folder(self, folder):
        if os.path.normpath(folder) == os.path.normpath(self.root):
            return
        set_music_folder(folder)
        self.load_library()

    def choose_folder(self):
        folder = QFileDialog.getExistingDirectory(self, 'Music folder', self.root)
        if folder:
            set_music_folder(folder)
            self.load_library()

    _reveal = None

    def _reveal_track(self):
        if self._reveal is not None and self.browser.select_track(self._reveal):
            self._reveal = None

    def _scanned(self, tracks):
        self._local_library(tracks)
        self._reveal_track()
        if library.mutagen is None:
            self.browser.status.setText(self.browser.status.text() + ' — no tags: mutagen is missing (python3-mutagen)')

    # Negatives (negatives.py)

    def make_negatives(self, tracks):
        """Right-click -> Make negative: the songs' negatives queued, made in the background (not of negatives)."""
        if self.web_token is not None:      # a token's songs: Start (web.py)
            jobs = self.web.jobs_at([track.path for track in tracks])
            self.web.start_jobs(jobs)
            self.browser.status.setText(f'{self.web.title(self.web_token)}: {len(jobs)} song' + ('s' if len(jobs) != 1 else '') + ' started')
            return
        paths = [track.path for track in tracks if not track.get('remote') and not self._is_negative(track)]
        added = self.negatives.add(paths, self.root)
        from cutemusic.negatives import negatives_folder
        left = len(paths) - added
        self.browser.status.setText(f'Negatives: {added} song' + ('s' if added != 1 else '') + f' queued, made into {negatives_folder()}'
                                    + (f' ({left} made or queued already)' if left else ''))

    def _negatives_changed(self):
        installing = self.negatives.stage == 'install'
        self._separator_install_dialog(installing)
        self.stop_negatives_action.setEnabled(self.negatives.busy or bool(self.negatives.queue))
        self._show_negatives()      # the ones being made, queued, failed: in the Negatives tab with their state

    _install_dialog = None

    def _separator_install_dialog(self, shown):
        """The separator being installed (once, minutes: about 3 GB): a small window of its own with pip's latest
        line, closed when done; the queue then goes on as usual."""
        from PyQt6.QtWidgets import QProgressDialog
        if not shown:
            if self._install_dialog is not None:
                dialog, self._install_dialog = self._install_dialog, None
                dialog.canceled.disconnect()        # (closing it emits canceled: not a Stop)
                dialog.close()
                dialog.deleteLater()
            return
        if self._install_dialog is None:
            dialog = self._install_dialog = QProgressDialog(self)
            dialog.setWindowTitle('Negatives')
            dialog.setRange(0, 0)           # busy: pip's own progress is not counted
            dialog.setMinimumDuration(0)
            dialog.setMinimumWidth(520)
            dialog.setCancelButtonText('Stop')
            dialog.canceled.connect(self.negatives.stop)
            dialog.setWindowModality(Qt.WindowModality.NonModal)
            dialog.show()
        self._install_dialog.setLabelText('Installing the separator for making negatives (once, about 3 GB)...\n\n'
                                          + (self.negatives.message or ''))

    def _scan_negatives(self, cached):
        from cutemusic.negatives import negatives_folder
        folder = negatives_folder()
        if not os.path.isdir(folder):
            self._negatives_scanned([])
            return
        if cached:      # at once: what was found last time, else empty (never the songs while it is read)
            self._negatives_scanned(self.negative_scanner.cached(folder) or [])
        self.negative_scanner.scan(folder)

    def _negatives_scanned(self, tracks):
        self.negative_tracks = tracks
        self._show_negatives()

    def _show_negatives(self):
        """The Negatives tab: the negatives made, and the ones being made, queued or failed (this session) where
        they will be, dimmed with their state (not played: pending)."""
        from cutemusic.negatives import negative_path, negatives_folder
        if self.web_token is not None:      # a token's: its negatives, made or not
            songs, tracks, root = self.web.library(self.web_token)
            owner = self.web.title(self.web_token) if self.web.owner(self.web_token) else 'No account'
            tracks = [Track(dict(track, owner=owner, token=self.web_token, root=root)) for track in tracks]
            key = ['web'] + [(track.path, track.get('pending')) for track in tracks]
            if key != getattr(self, '_negatives_shown', None):
                self._negatives_shown = key
                self.negatives_browser.set_tracks(tracks, root)
            return
        negatives = self.negatives
        made = {track.path for track in self.negative_tracks}
        states = []         # (source, state)
        if negatives.current is not None:
            states.append((negatives.current[0], f'{negatives.percent}%'))
        states += [(source, 'queued') for source, negative in negatives.queue]
        states += [(source, f'failed: {error}') for source, negative, seconds, error in negatives.finished if error]
        pending, seen = [], set()
        for source, state in states:
            negative = negative_path(source, self.root)
            if negative is None or negative in made or negative in seen:
                continue
            seen.add(negative)
            original = self._tracks_by_path.get(source) or Track(
                path=source, title=os.path.splitext(os.path.basename(source))[0], artist='', albumartist='', album='',
                genres=[], year=0, track=0, disc=0, duration=0.0)
            pending.append(Track(dict(original, path=negative, pending=state)))
        # by whose they are: the ones made here (Local), then each web account's tokens' (a song copied into several
        # tokens: its negative under each)
        tracks = [Track(dict(track, owner='Local')) for track in self.negative_tracks + pending]
        for token in self.web.tokens():
            owner = self.web.title(token) if self.web.owner(token) else 'No account'
            songs, web_negatives, root = self.web.library(token)
            tracks += [Track(dict(track, owner=owner, token=token, root=root)) for track in web_negatives]
        key = [(track.path, track.get('pending'), track.get('owner')) for track in tracks]
        if key == getattr(self, '_negatives_shown', None):
            return          # (the separator's percent the same: nothing to draw again)
        self._negatives_shown = key
        self.negatives_browser.set_tracks(tracks, negatives_folder())
        if not tracks:
            self.negatives_browser.status.setText('No negatives yet: right-click songs, an album or a playlist -> Make negative')

    def trash_negatives(self, tracks, title):
        """Negatives moved to the system's Trash (not the music folder's), once confirmed, with their lyrics files;
        their folders gone when nothing else is in them but images. The songs stay; Make negative makes them again."""
        from PyQt6.QtCore import QFile
        from cutemusic.library import IMAGE_EXTENSIONS
        if self.web_token is not None:
            return self._web_remove(tracks)
        web = [track for track in tracks if track.get('token')]     # a web account's: its jobs removed (web.py)
        if web:
            self._web_remove(web)
        from cutemusic.negatives import negatives_folder
        tracks = [track for track in tracks if not track.get('token') and self._is_negative(track) and not track.get('pending')]
        if not tracks:
            return
        count = f'{len(tracks)} negative' + ('s' if len(tracks) != 1 else '')
        answer = QMessageBox.question(self, 'Move to Trash', f'Move {count} ({title}) to the Trash?\n\n'
                                      'The songs themselves stay; Make negative makes them again.')
        if answer != QMessageBox.StandardButton.Yes:
            return
        moved, errors, folders = 0, [], set()
        for track in tracks:
            base = os.path.splitext(track.path)[0]
            if not QFile.moveToTrash(track.path)[0]:       # (ok, where in the Trash): not there, left as it is
                errors.append(track.path)
                continue
            moved += 1
            for extension in ('.lrc', '.txt'):
                if os.path.exists(base + extension):
                    QFile.moveToTrash(base + extension)
            folders.add(os.path.dirname(track.path))
        top = os.path.abspath(negatives_folder())
        for folder in sorted(folders, key=len, reverse=True):       # emptied of songs: its images too, and up
            while os.path.abspath(folder).startswith(top + os.sep):
                try:
                    names = os.listdir(folder)
                except OSError:
                    break
                if any(os.path.isdir(os.path.join(folder, name)) or os.path.splitext(name)[1].lower() not in IMAGE_EXTENSIONS
                       for name in names if not name.startswith('.')):
                    break
                for name in names:
                    try:
                        os.remove(os.path.join(folder, name))
                    except OSError:
                        pass
                try:
                    os.rmdir(folder)
                except OSError:
                    break
                folder = os.path.dirname(folder)
        log.info(f'[negatives] {moved} moved to the Trash' + (f', {len(errors)} not: {errors}' if errors else ''))
        if errors:
            self._warn('Move to Trash', f'{len(errors)} not moved:\n\n' + '\n'.join(errors[:10]))
        self._scan_negatives(cached=False)
        self._update_version_button()

    def _negatives_menu(self, menu, tracks):
        """Delete negative: the negatives made of the songs among tracks (the Library's right-click menu), to the
        Trash once confirmed (trash_negatives); none made: nothing in the menu."""
        negatives = []
        for track in tracks:
            if self._is_negative(track):
                continue
            other = self._counterpart(track)
            if other is not None and self._is_negative(other) and not other.get('pending') and os.path.exists(other.path):
                negatives.append(other)
        if not negatives:
            return
        if len(negatives) == 1:
            title = negatives[0].display_title
            label = 'Delete negative...'
        else:
            title = f'{len(negatives)} negatives'
            label = f'Delete negatives ({len(negatives)})...'
        menu.addAction(label, lambda: self.trash_negatives(negatives, title))

    def _delete_negatives(self, made, pending):
        """The Negatives tab's Delete...: the negatives made to the Trash (trash_negatives, confirmed), the ones not
        made yet out of the queue or forgotten (failed), a token's jobs removed."""
        from cutemusic.negatives import original_relative
        if pending:
            if self.web_token is not None or any(track.get('token') for track in pending):
                self._web_remove([track for track in pending if self.web_token is not None or track.get('token')])
            local = [track for track in pending if self.web_token is None and not track.get('token')]
            sources = []
            for track in local:
                stem = original_relative(track.path)
                source = next((path for path in self._tracks_by_path
                               if os.path.splitext(os.path.relpath(path, self.root))[0] == stem), None)
                if source:
                    sources.append(source)
            if sources:
                self.negatives.remove(sources)
                self.negatives.forget(sources)
        if made:
            title = made[0].display_title if len(made) == 1 else f'{len(made)} negatives'
            self.trash_negatives(made, title)
        else:
            self._show_negatives()

    def _pending_menu(self, menu, tracks):
        """Right-click on negatives not made yet: out of the queue; Stop; the songs in the file manager."""
        from cutemusic.negatives import original_relative
        if self.web_token is not None:      # a token's (web.py)
            jobs = self.web.jobs_at([track.path for track in tracks])
            menu.addAction('Start', lambda: self.web.start_jobs(jobs)).setEnabled(
                any(track.get('pending', '').startswith(('waiting', 'failed')) for track in tracks))
            menu.addAction('Remove', lambda: self._web_remove(tracks)).setEnabled(bool(jobs))
            menu.addAction('Stop making negatives (the rest kept queued)', self.negatives.stop).setEnabled(self.negatives.busy)
            return
        sources = []
        for track in tracks:
            stem = original_relative(track.path)
            source = next((path for path in self._tracks_by_path
                           if os.path.splitext(os.path.relpath(path, self.root))[0] == stem), None)
            if source:
                sources.append(source)
        queued = [source for source in sources if source in {entry[0] for entry in self.negatives.queue}]
        failed = [source for source in sources if any(entry[0] == source and entry[3] for entry in self.negatives.finished)]
        menu.addAction('Remove from the queue', lambda: self.negatives.remove(queued)).setEnabled(bool(queued))
        menu.addAction('Try again', lambda: (self.negatives.forget(failed), self.negatives.add(failed, self.root))).setEnabled(bool(failed))
        menu.addAction('Stop making negatives (the rest kept queued)', self.negatives.stop).setEnabled(self.negatives.busy)
        menu.addAction('Start making negatives', self.negatives.start).setEnabled(not self.negatives.busy and bool(self.negatives.queue))
        menu.addSeparator()
        menu.addAction(f'{util.REVEAL_LABEL}: the song' + ('s' if len(sources) > 1 else ''), lambda: util.reveal(sources)).setEnabled(bool(sources))

    def _is_negative(self, track):
        from cutemusic.negatives import negatives_folder
        if track is None or track.get('remote'):
            return False
        if self.web.is_negative(track.path):        # a token's (web.py)
            return True
        folder = os.path.abspath(negatives_folder())
        return os.path.commonpath([os.path.abspath(track.path), folder]) == folder

    def _counterpart(self, track):
        """The other version of track: its negative when there is one, or the song a negative is of (from this
        computer's library); None."""
        if track is None or track.get('remote'):
            return None
        other = self.web.counterpart(track.path)       # a song sent from the web page, or its negative
        if other is not None:
            return read_track(other, os.path.dirname(other), durations=False)
        from cutemusic.negatives import negative_path, original_relative
        if self._is_negative(track):
            stem = original_relative(track.path)
            for candidate in self.local_tracks:
                if os.path.splitext(os.path.relpath(candidate.path, self.root))[0] == stem:
                    return candidate
            return None
        negative = negative_path(track.path, self.root)
        if negative is None or not os.path.exists(negative):
            return None
        return next((candidate for candidate in self.negative_tracks if candidate.path == negative), None) or \
            Track(dict(track, path=negative))

    def _update_version_button(self, track=None):
        track = track if track is not None else self.queue.current
        other = self._counterpart(track)
        on_mixer = self.visuals.stack.currentWidget() is self.visuals.mixer
        if other is None or on_mixer:
            self.version_button.hide()
            return
        playing = 'negative' if self._is_negative(track) else 'original'
        for key, button in self._version_buttons.items():
            button.setChecked(key == playing)
            button.setCursor(Qt.CursorShape.ArrowCursor if key == playing else Qt.CursorShape.PointingHandCursor)
            button.setToolTip(('Playing: ' if key == playing else 'Click: go on with ') +
                              ('the song, with its singer' if key == 'original' else 'its negative (no singer, for karaoke)') +
                              ('' if key == playing else ', from here'))
        self._version_corner.place()
        self.version_button.show()

    def _choose_version(self, key):
        """Original | Negative clicked: the other one from here; the one playing stays as it is (lit)."""
        playing = 'negative' if self._is_negative(self.queue.current) else 'original'
        if key != playing:
            self.switch_version()
        else:
            self._version_buttons[key].setChecked(True)

    def switch_version(self):
        """The song playing swapped for its other version (negative / original), from the same point, playing or
        paused as it was; in the queue in its place."""
        track = self.queue.current
        other = self._counterpart(track)
        if other is None:
            return
        seconds = self._position_seconds
        paused = self.player.state == 'paused'
        self.queue.tracks[self.queue.order[self.queue.position]] = other
        log.info(f'[player] {other.path} from {seconds:.0f} s (the other version)')
        self.player.play_file(other.path, seconds, paused=paused)
        self._update_track(other, lyrics=False)     # the view stays as it is (the amplifier, the VU meter...)
        self._position_seconds = seconds
        self._position(seconds, other.get('duration') or track.get('duration') or 0)
        self._prepare_next()
        self._save_queue()

    # Playing

    def play_tracks(self, tracks, index=0):
        if not tracks:
            return
        if self._send_tracks('play_tracks', tracks, index=index):       # following: played on the followed player
            return
        self.queue.set(tracks, index)
        self._play_current()

    def _enqueue(self, tracks, next_up):
        if self._send_tracks('enqueue', tracks, next_up=bool(next_up)):
            return
        if self.queue.current is None:
            self.play_tracks(tracks, 0)
            return
        self.queue.add(tracks, next_up)
        self._prepare_next()

    def _play_now(self, tracks):
        """Tracks played now, put after the one playing; the rest of the queue kept."""
        if self._send_tracks('play_now', tracks):
            return
        if self.queue.current is None:
            self.play_tracks(tracks, 0)
            return
        self.queue.add(tracks, True)
        self.queue.move(1)
        self._play_current()

    def _insert_dropped(self, paths, position):
        """Tracks dragged from the library to the Queue: put in at position in the play order (-1: the end)."""
        known = {track.path: track for track in self.browser.tracks}       # (the library shown: a remote one too)
        tracks = [known[path] for path in paths if path in known]
        if not tracks:
            return
        if self._send_tracks('enqueue', tracks, next_up=False):    # following: at the end of the followed queue
            return
        if self.queue.current is None and not self.queue.order:
            self.play_tracks(tracks, 0)
            return
        self.queue.insert(tracks, position)
        self._prepare_next()

    _start_at = None        # (path, seconds, paused): where the next _play_current of that track starts (a handoff)

    def play_queue_at(self, tracks, index, seconds, paused=False):
        """A queue handed over by another player (sync.py): played from track index, at seconds (paused: ready
        there); the songs only on that player fetched from it as they come."""
        self.queue.set(tracks, index)
        track = self.queue.current
        self._start_at = (track.path, seconds, paused) if track is not None and (seconds > 0.5 or paused) else None
        self._play_current()

    def _play_current(self):
        track = self.queue.current
        if track is None:
            self.stop()
            return
        if track.get('remote') and not os.path.exists(track.path) and not self.player.remote_output:
            # from a library on the LAN: fetched into the cache first, played when there (_downloaded); a Sonos
            # room fetches it from there itself
            self.player.stop()
            self._update_track(track)
            from cutemusic.sharing import known_libraries, on_lan
            # a public address (a name too: on_lan takes names as local) named, the LAN's said as such
            public = set((self.remote or {}).get('public') or [])
            public.update(url for kept in known_libraries().values() for url in kept.get('public') or [])
            remote = track['remote'].rstrip('/')
            source = urllib.parse.urlsplit(remote).netloc if remote in public or not on_lan(remote) else 'the LAN'
            self.now_playing.setText(f'Fetching {_html(track.display_title)} from {_html(source)}...')
            log.info(f'[player] fetching {track["rel"]} from {track["remote"]} into {track.path}')
            self.downloader.fetch(track, track.path, ('play', track.path))
            return
        start, paused = 0.0, False
        if self._start_at is not None:
            if self._start_at[0] == track.path:
                start, paused = self._start_at[1], self._start_at[2]
            self._start_at = None
        elif self.positions.get(track):     # a long one (a memo) left partway: on from there
            start = self.positions.get(track)
            log.info(f'[player] {track.display_title}: on from where it was left, {start:.0f} s')
            self.browser.status.setText(f'{track.display_title}: on from {_duration(start)}, where it was left')
        log.info(f'[player] {self._said_where(track)}' + (f' from {start:.1f} s' if start else '') + (' (paused)' if paused else ''))
        self.player.play_file(track.path, start=start, paused=paused)
        self._update_track(track)
        if start:
            self._position_seconds = start
        self._prepare_next()
        self._played(track, start)

    @staticmethod
    def _said_where(track):
        """What a song is played from, for the log: its file; an episode not fetched: its title and whole address."""
        if track.get('stream') and not os.path.exists(track.path):
            return f'{track.display_title} ({track.get("album")}), streamed from {track["stream"]}'
        return track.path

    def _played(self, track, start=0.0):
        from cutemusic.history import log_play
        if self.history.add(track, position=start):     # (not the one the player followed played, going on here)
            log_play(track)
        self.history_view.refresh()
        self._save_queue()

    def followed_played(self, ref, player, position):
        """A song the followed player (its entry) plays: in this one's history too, as a song played again from here: in
        its library, on the LAN, from that player while it has it queued; else its tags alone."""
        from cutemusic.history import log_play
        from cutemusic.sharing import cache_root
        track = next(iter(self.player_sync.tracks([ref], player['address'])[0]), None)
        if track is None:
            tags, rel = ref.get('tags') or {}, ref.get('rel') or ''
            track = Track(path=os.path.join(cache_root(ref.get('library_id') or '-'), *(rel or tags.get('title') or '-').split('/')),
                          title='', artist='', albumartist='', album='', genres=[], year=0, track=0, disc=0, duration=0.0, colors=[])
            track.update(tags)
        if self.history.add(track, on=player['name'], position=position):
            log_play(track)
            self.history_view.refresh()

    def _prepare_next(self):
        # called after every change of the queue: the next track for the gapless start, and the Queue tab
        following = self.queue.peek(1)
        if (following is not None and following.get('remote') and not os.path.exists(following.path)
                and not self.player.remote_output):
            self.player.set_next_file(None)         # fetched now; the next one when it is there (_downloaded)
            if following.path not in self._fetching:
                self._fetching.add(following.path)
                self.downloader.fetch(following, following.path, ('next', following.path))
        else:
            self.player.set_next_file(following.path if following is not None else None)
        self._refresh_queue_view()
        self._show_next_up(following)
        self._mpris_update()

    # Negatives for the LAN (web.py)

    @property
    def web_token(self):
        """The token whose songs are shown (the source button's "Web 12345"), else None."""
        return self.remote.get('web') if self.remote is not None else None

    def _show_web(self):
        """The Library tab on the shown token's songs sent, the Negatives tab on their negatives."""
        if self.web_token not in self.web.tokens():         # all its songs removed
            self._show_library(None)
            return
        songs, negatives, root = self.web.library(self.web_token)
        key = [(track.path, track.get('title')) for track in songs]
        if key != getattr(self, '_web_shown', None):
            self._web_shown = key
            self.browser.set_tracks(songs, root)
        self._show_negatives()

    def _web_confirm(self, title, what, detail):
        box = QMessageBox(QMessageBox.Icon.Question, title, what, parent=self)
        box.setInformativeText(detail)
        remove = box.addButton('Remove', QMessageBox.ButtonRole.DestructiveRole)
        box.addButton(QMessageBox.StandardButton.Cancel)
        box.exec()
        return box.clickedButton() is remove

    def _web_remove(self, tracks):
        """Songs of a token (sent, or their negatives) removed: the song sent and its negative deleted, once confirmed."""
        jobs = self.web.jobs_at([track.path for track in tracks])
        if jobs and self._web_confirm('Remove', f'Remove {len(jobs)} song' + ('s' if len(jobs) != 1 else '') + (f' of {self.web.title(self.web_token)}?' if self.web_token else ' from the web accounts?'),
                                      'The songs sent and their negatives are deleted, on the web page too (not the one being made).'):
            self.web.remove(jobs)

    def set_karaoke_features(self, on):
        util.settings().setValue('general/karaoke', bool(on))
        self._apply_karaoke_features()

    def _apply_karaoke_features(self):
        """The negatives' and the web libraries' menu items, right-click items and tabs shown or not (general/karaoke)."""
        on = karaoke_enabled()
        for action in (self.negatives_action, self.stop_negatives_action, self.web_users_action,
                       self.negatives_settings_menu.menuAction(), self.web_libraries_action):
            action.setVisible(on)
        self.negatives_action.setEnabled(on)          # (its shortcut too)
        self.browser.make_negatives = self.make_negatives if on else None
        self.browser.negatives_menu = self._negatives_menu if on else None
        self.browser.fill_web_menu = self._fill_web_menu if on else None
        self.playlist_view.make_negatives = self.make_negatives if on else None
        self.playlist_view.fill_web_menu = self._fill_web_menu if on else None
        negatives = self.tabs.indexOf(self.negatives_browser)
        if not on and self.tabs.currentIndex() in (negatives, self.tabs.indexOf(self.web_view)):
            self.tabs.setCurrentWidget(self.browser)
        self.tabs.setTabVisible(negatives, on)
        self.tabs.setTabVisible(self.tabs.indexOf(self.web_view), on and self.web_action.isChecked())

    def _serve_web(self, on):
        util.settings().setValue('web/on', on)
        self.tabs.setTabVisible(self.tabs.indexOf(self.web_view), on and karaoke_enabled())     # the Web tab: only while serving
        if not on:
            self.web.stop()
        elif not self.web.start():
            from cutemusic.web import port
            self.web_action.setChecked(False)
            self._warn('Negatives for the LAN', f'Cannot listen on port {port()} (in use?): File -> Web libraries... (port)')

    def _fill_web_menu(self, menu, tracks, browser=None):
        """Right-click -> Copy to web library: the songs copied into a token's library (played on its web page;
        their negatives made with Start), the tokens there are, or a new one."""
        paths = [track.path for track in tracks if not track.get('remote') and not track.get('pending')]
        count = f' ({len(paths)} songs)' if len(paths) > 1 else ''
        for token in self.web.tokens():
            if token != self.web_token:         # (not the token shown: its own songs)
                menu.addAction(f'{self.web.title(token)}{count}', lambda token=token: self._copy_to_web(paths, token, browser))
        if menu.actions():
            menu.addSeparator()
        menu.addAction('New token...', lambda: self._copy_to_web(paths, None, browser))
        menu.setEnabled(bool(paths))

    def _fill_negatives_web_menu(self, menu, tracks):
        """The Negatives tab's right-click -> Copy to web library: the songs the negatives are of, copied into a
        token's library with their negatives (web.add_local finds them in the Negatives folder: made at once).
        Not on a token's negatives (those are web ones already)."""
        if self.web_token is not None:
            menu.setEnabled(False)
            return
        songs = [song for song in (self._counterpart(track) for track in tracks) if song is not None]
        self._fill_web_menu(menu, songs, self.negatives_browser)

    def _copy_to_web(self, paths, token, browser=None):
        self.web_view.put(paths, token, ask=token is None)
        (browser or self.browser).status.setText(self.web_view.status.text())

    def _web_changed(self):
        """The Web tab's name: how many songs sent wait for Start, in amber; a new one: the window asks for attention.
        The tokens in the source button; the token shown, if one is, shown again."""
        self._libraries_found(list(self.discovery.libraries.values()))
        if self.web_token is not None:
            self._show_web()
        else:
            self._show_negatives()      # (the web accounts' negatives in the Negatives tab)
        from PyQt6.QtGui import QColor
        from cutemusic.web import WAITING_COLOR
        waiting = len(self.web.waiting())
        index = self.tabs.indexOf(self.web_view)
        self.tabs.setTabText(index, f'Web ({waiting})' if waiting else 'Web')
        self.tabs.tabBar().setTabTextColor(index, QColor(WAITING_COLOR) if waiting else QColor())
        self.tabs.setTabToolTip(index, f'{waiting} song' + ('s' if waiting != 1 else '') + ' sent from the LAN wait for Start'
                                if waiting else 'Songs sent from the LAN for their negatives')
        if waiting > self._web_waiting:
            self.browser.status.setText(f'Web: {waiting} song' + ('s' if waiting != 1 else '') + ' sent from the LAN wait for Start (the Web tab)')
            QApplication.alert(self)
        self._web_waiting = waiting
        asked = len(self.web.download_requests())      # Request download on the page: the window alerted too
        if asked > getattr(self, '_web_asked', asked):
            self.browser.status.setText(f'Web: {asked} download' + ('s' if asked != 1 else '') + ' requested (the Web tab: Allow download)')
            QApplication.alert(self)
        self._web_asked = asked

    # Libraries on the LAN

    _fetching = set()

    def _share(self, on):
        util.settings().setValue('sharing/on', on)
        if on:
            self.library_server.set_library(self.local_tracks, self.root)
            if not self.library_server.start():
                self.share_action.setChecked(False)
        else:
            self.library_server.stop()

    def _libraries_found(self, libraries):
        """The libraries on the LAN, those connected by address, and those seen with public addresses that are not
        on the LAN now (away from home: "<name> (away)", read through them)."""
        from cutemusic.sharing import known_libraries
        here = {entry.get('id') for entry in libraries + self._connected}
        away = [dict(name=f'{entry["name"]} (away)', id=identifier, address=entry.get('address') or entry['public'][0],
                     public=entry['public']) for identifier, entry in known_libraries().items()
                if identifier not in here and entry.get('public')]
        self.browser.source.set_libraries(libraries + self._connected + away + self.web.sources())

    _connected = []

    def _libraries_dialog(self):
        """File -> Cute Music Libraries...: the servers on the LAN, those away from home, one by address
        (librariesview.py), as the phone's Libraries view."""
        from cutemusic.librariesview import LibrariesDialog
        if getattr(self, '_libraries', None) is None:
            self._libraries = LibrariesDialog(self)
        util.bring_to_front(self._libraries, self)
        self._libraries.show()

    def _connect_to_library(self):
        from PyQt6.QtWidgets import QInputDialog
        from cutemusic.sharing import PORT
        text, ok = QInputDialog.getText(self, 'Connect to a library', 'Address of a computer sharing its library '
                                        f'(host:port; https:// when none is given, http://host on the LAN: port {PORT}):')
        text = text.strip()
        if not ok or not text:
            return
        from cutemusic.sharing import typed_address
        address = typed_address(text)
        self._show_library({'name': text, 'id': '', 'address': address})

    def _show_library(self, library, restoring=False):
        """The tree on a library on the LAN (read in a thread), or on this computer's (None)."""
        if not restoring:           # (one chosen: the last one no longer tried)
            self._restoring = None
        self._web_shown = None
        if library is None:
            self.remote = None
            util.settings().remove('sharing/last')         # this computer's: shown again at the next start
            self.browser.source.set_current(None)
            self._show_library_title()
            self.browser.set_tracks(self.local_tracks, self.root)
            self._show_negatives()
            return
        if library.get('web'):          # a token's songs sent from the web page (web.py)
            self.remote = library
            self.browser.source.set_current(library)
            self._show_library_title()
            self._show_web()
            return
        self.browser.status.setText(f'Reading the library of {library["name"]}...')
        self._access_timer.stop()
        import threading
        from cutemusic.sharing import AccessRefused, access_of, addresses_to_try, chosen_parts, fetch_library, on_lan, roaming
        tried = addresses_to_try(library)
        parts = chosen_parts(library.get('id'))
        mode = roaming(library.get('id'))

        def read():
            error = refused = None
            for address in tried:
                try:
                    read = fetch_library(address, parts or None)
                except AccessRefused as e:
                    error = refused = str(e)
                    break
                except (OSError, ValueError) as e:
                    error = error or str(e)         # the first address's error, when the others fail too
                    log.info(f'[sharing] {library["name"]} at {address}: {e}')
                    continue
                public = read['public']
                # its LAN address: the one asked for when it is not a public one, else as kept, else as it tells it
                # (not when it tells a public IP among them: a server on the Internet, its private ones a VPN's)
                told = read['lan'] if all(on_lan(url) for url in read['lan']) else []
                lan = next((url for url in [library.get('lan'), library['address']] if url and url not in public and on_lan(url)),
                           None) or (told or [None])[0]
                # whether it lets this computer change its songs (write rights there: ag-cute-music --write N)
                write = bool((access_of(address) or {}).get('write'))
                util.call_in_gui_thread(self._remote_library, dict(library, name=read['name'], id=read['id'], address=address,
                                                                   public=public, lan=lan or address, parts=read['parts'],
                                                                   write=write),
                                        read['tracks'], None)
                return
            if not tried:
                error = ('roaming always: no public address known yet (read it once on the LAN, approved)' if mode == 'always'
                         else 'no address to try')
            util.call_in_gui_thread(self._remote_library, library, [], error, refused is not None)
        threading.Thread(target=read, name='remote library', daemon=True).start()

    def _remote_library(self, library, tracks, error, refused=False):
        if error is not None:
            log.warning(f'[sharing] {library["address"]}: {error}')
            self.browser.status.setText(f'Cannot read the library of {library["name"]}: {error}')
            if refused:     # waiting for approval (or refused): asked again until it changes (_access_look)
                self._access_waiting = library
                self._access_timer.start()
            elif self._restoring is not None and library.get('id') == self._restoring.get('id'):
                log.info(f'[sharing] {library["name"]}: tried again in {self.RESTORE_AGAIN} s')
                QTimer.singleShot(self.RESTORE_AGAIN * 1000, self._restore_again)
            return
        self._restoring = None
        from cutemusic.sharing import cache_root, remember_library
        self._access_waiting = None
        # the library shown: shown again at the next start (_restore_library)
        util.settings().setValue('sharing/last', json.dumps({key: library.get(key) for key in ('name', 'id', 'address', 'lan',
                                                                                             'public')}))
        remember_library(library['id'], library['name'].removesuffix(' (away)'), library.get('lan') or library['address'],
                         library.get('public') or [])
        if library['address'] not in [entry['address'] for entry in self.discovery.libraries.values()] and \
                library['address'] not in [entry['address'] for entry in self._connected] and \
                library['address'] not in library.get('public', []):     # (through a public address: "(away)" already)
            self._connected = self._connected + [library]       # connected by address: kept in the list
        self._libraries_found(list(self.discovery.libraries.values()))
        self.remote = library
        self.remote_tracks = tracks
        self.browser.remote_write = bool(library.get('write'))
        self._resolver = None
        self.browser.source.set_current(library)
        self._show_library_title()
        self.browser.set_tracks(tracks, cache_root(library['id']))
        self._show_negatives()
        self._reroute(library)
        # where it came from and what: the LAN or its public address (the tunnel), its libraries chosen
        through = ('its public address ' if library['address'] in (library.get('public') or []) else 'the LAN ') + library['address']
        parts = library.get('parts') or []
        from cutemusic.sharing import chosen_parts
        chosen = chosen_parts(library['id'])
        shown = [part for part in parts if not chosen or part['name'] in chosen]
        what = (' (' + ', '.join(f'{part["name"]} {part["tracks"]}' for part in shown) + ')') if len(parts) > 1 else ''
        self.browser.status.setText(f'{library["name"]}: {len(tracks)} songs{what} through {through}')
        log.info(f'[sharing] showing {library["name"]}: {len(tracks)} songs{what} through {through}')

    def _access_look(self):
        """While a library refuses this computer (waiting for approval): asked again every few seconds; read as soon
        as it lets it in; refused for good (denied, revoked): no more asking."""
        library = self._access_waiting
        if library is None or self.remote is not None and self.remote.get('id') == library.get('id'):
            self._access_timer.stop()
            return
        import threading
        from cutemusic.sharing import access_of, addresses_to_try

        def ask():
            access = next((answer for answer in (access_of(address) for address in addresses_to_try(library)[:2]) if answer), None)
            util.call_in_gui_thread(self._access_answer, library, access)
        threading.Thread(target=ask, name='access', daemon=True).start()

    def _access_answer(self, library, access):
        if library is not self._access_waiting or access is None:
            return
        state = access.get('state')
        if state in ('approved', 'allowed'):
            log.info(f'[sharing] {library["name"]}: access {state}, reading it')
            self._access_timer.stop()
            self._show_library(library)
        elif state in ('denied', 'revoked'):
            self._access_timer.stop()
            self.browser.status.setText(f'{library["name"]}: {access.get("message") or "access " + state}')
        else:
            self.browser.status.setText(f'{library["name"]}: {access.get("message") or "waiting for approval"}')

    def _reroute(self, library):
        """The queue's songs of this library queued at another of its addresses (its LAN one, its public ones) fetched
        through the one it was read at now (a remote song is fetched before it plays: by its address)."""
        others = {url for url in [library.get('lan')] + list(library.get('public') or []) if url} - {library['address']}
        moved = 0
        for track in self.queue.tracks:
            if track.get('remote') in others:
                track['remote'] = library['address']
                moved += 1
        if moved:
            log.info(f'[sharing] {moved} queued songs of {library["name"]} fetched through {library["address"]} now')

    def _copy_local(self, tracks):
        """Tracks of a library on the LAN copied into this computer's music folder as <artist>/<album>/<file>: their
        path there without its top folder ("Old iTunes Music/...", "Music/..."); the ones already here left; the
        library read again after."""
        count = 0
        for track in tracks:
            if not track.get('remote'):
                continue
            parts = track['rel'].split('/')
            if len(parts) >= 4:         # <top folder>/<artist>/<album>/<file>: the top folder left out
                parts = parts[1:]
            destination = os.path.join(self.root, *parts)
            if os.path.exists(destination):
                continue
            self.downloader.fetch(track, destination, ('copy', destination))
            count += 1
        self._copied += count
        self.browser.status.setText(f'Copying {count} tracks to this computer...' if count else
                                    'Already on this computer')
        log.info(f'[sharing] copying {count} tracks into {self.root}')

    def _downloaded(self, tag, track, ok):
        kind, path = tag
        if kind == 'play':
            current = self.queue.current
            if current is not None and current.path == path:
                if ok and self.mirror.active:
                    # fetched for a handoff since superseded: this player follows another one now (its music is
                    # there), so not played here as well (two players, a Sonos room played by one nobody controls)
                    log.info(f'[player] {path} fetched, not played: following {self.mirror.entry["name"]} now')
                elif ok:
                    self._play_current()
                else:
                    self.now_playing.setText(f'Cannot fetch {_html(track.display_title)} from '
                                             f'{_html(urllib.parse.urlsplit(track["remote"]).netloc)}')
        elif kind == 'next':
            self._fetching.discard(path)
            if ok:
                self._prepare_next()
        elif kind == 'together':
            self.together.fetched(path, track, ok)
        elif kind == 'copy':
            self.browser.status.setText(f'Copying to this computer: {self.downloader.pending} to go...'
                                        if self.downloader.pending else self.browser.status.text())
            if ok:
                log.info(f'[sharing] copied {path}')

    def _downloads_idle(self):
        if self._copied:
            self.browser.status.setText(f'{self._copied} tracks copied to this computer')
            self._copied = 0
            self.scanner.scan(self.root)        # they appear in this computer's library

    # Playlists (playlists.py)

    def _fill_playlist_menu(self, menu, tracks):
        for playlist in self.playlist_view.playlists.items:
            menu.addAction(playlist.name, lambda playlist=playlist: self.playlist_view.add(playlist, tracks))
        if self.playlist_view.playlists.items:
            menu.addSeparator()
        menu.addAction('New playlist...', lambda: self.playlist_view.new_playlist(tracks))

    def _save_queue_as_playlist(self):
        tracks = [self.queue.tracks[index] for index in self.queue.order]
        if tracks and self.playlist_view.new_playlist(tracks) is not None:
            self.tabs.setCurrentWidget(self.playlist_view)

    def _import_playlists(self):
        paths, chosen = QFileDialog.getOpenFileNames(self, 'Import playlists', os.path.expanduser('~/Music'),
                                                     'Playlists (Library.xml *.xml *.m3u *.m3u8 *.pls)')
        if not paths:
            return
        from cutemusic.playlists import Playlist
        count, errors = 0, []
        for path in paths:
            try:
                if path.lower().endswith('.xml'):
                    count += self.playlist_view.import_library_xml(path)
                else:
                    loaded = Playlist.load(path)
                    self.playlist_view.playlists.create(loaded.name, loaded.entries, self.playlist_view.known)
                    count += 1
            except Exception as e:
                errors.append(f'{os.path.basename(path)}: {e}')
                log.warning(f'[playlists] cannot import {path}: {e}')
        self.playlist_view.refresh()
        self.tabs.setCurrentWidget(self.playlist_view)
        from PyQt6.QtWidgets import QMessageBox
        QMessageBox.information(self, 'Import playlists', f'{count} playlists imported.'
                                + ('\n\n' + '\n'.join(errors) if errors else ''))

    def _show_next_up(self, following):
        if self.queue.current is None:
            self.next_up.setText('')
            return
        dim = self.palette().color(self.palette().ColorRole.PlaceholderText).name()
        if following is None:
            text, tip = 'Last in the queue', 'Nothing after it: the queue ends here'
        else:
            wraps = self.queue.position + 1 >= len(self.queue.order)
            name = f'{following.display_title} – {following.get("artist") or following.album_artist}'
            text = 'Next: ' + self.next_up.fontMetrics().elidedText(name, Qt.TextElideMode.ElideRight, 260) + (' (again from the top)' if wraps else '')
            tip = f'Next: {name}' + (f'\n{following["album"]}' if following.get('album') else '') + '\nClick: the Queue'
        self.next_up.setText(f'<a href="queue" style="color: {dim}; text-decoration: none">{_html(text)}</a>')
        self.next_up.setToolTip(tip)

    def _refresh_queue_view(self):
        """The Queue tab: this computer's queue, or the followed player's while following (sync.py)."""
        followed = self.mirror.followed_queue() if self.mirror.active else None
        self.queue_view.refresh(followed if followed is not None else self.queue)

    def _queue_command(self, op, **args):
        """Following: a Queue tab action sent to the followed player, on the queue shown (its queue_seq)."""
        return self._following(op, base_seq=self.mirror.queue_seq, **args)

    def _jump(self, position):
        if self._queue_command('jump', position=position):
            return
        if 0 <= position < len(self.queue.order):
            self.queue.position = position
            self._play_current()

    def _remove_from_queue(self, indexes):
        if self._queue_command('remove', positions=list(indexes)):      # (shown in play order: positions)
            return
        playing = self.queue.current
        self.queue.remove(indexes)
        if self.queue.current is not playing:       # the one playing was removed: on to the next one, or none
            state = self.player.state
            if self.queue.current is None:
                self.stop()
            elif state == 'playing':
                self._play_current()
            else:
                self.player.play_file(self.queue.current.path, paused=True)
                self._update_track(self.queue.current)
                self._position_seconds = 0.0
        self._prepare_next()
        self._save_queue()

    def _reorder_queue(self, order):
        if self._queue_command('reorder', order=list(order)):
            return
        self.queue.reorder(order)
        self._prepare_next()
        self._save_queue()

    def _fill_follow_menu(self):
        menu = self.follow_menu
        menu.clear()
        group = QActionGroup(menu)
        followed = self.mirror.entry['dev'] if self.mirror.active else None
        action = menu.addAction('This computer', self.mirror.stop)
        action.setCheckable(True)
        action.setChecked(followed is None)
        group.addAction(action)
        players = sorted(self.player_discovery.players.values(), key=lambda entry: entry['name'].lower())
        if players:
            menu.addSeparator()
        for entry in players:
            action = menu.addAction(entry['name'], lambda entry=entry: self.mirror.follow(entry))
            action.setCheckable(True)
            action.setChecked(entry['dev'] == followed)
            group.addAction(action)
        if not players:
            menu.addAction('No other player on the LAN').setEnabled(False)

    def _control_toggled(self, on):
        util.settings().setValue('sync/control', on)
        log.info(f'[sync] control from the LAN {"allowed" if on else "not allowed"}')
        self.player_sync.control_changed()
        self.auto_follow.update()

    def _share_podcasts_toggled(self, on):
        """The shows subscribed to here readable by the others on the LAN (sync.py GET /player/podcasts), or no more."""
        util.settings().setValue('podcasts/share', on)
        log.info(f'[podcasts] {"shared" if on else "not shared"} on the LAN')

    def _now_playing_copies(self):
        """What the play bar's title has to copy: [(label, text)]: an episode's addresses, a song's title and file."""
        track = self.track_shown
        if track is None:
            return []
        found = [('Copy', self.now_playing.selectedText())]
        if track.get('podcast'):
            show = self.podcasts.show(track['podcast']) or {}
            found += [("Copy the episode's web page", track.get('link')), ("Copy the episode's audio address", track.get('stream')),
                      ("Copy the podcast's web page", show.get('link')), ("Copy the podcast's feed address", track['podcast'])]
        else:
            artist = track.get('artist') or track.album_artist
            found.append(('Copy the title', f'{artist} - {track.display_title}' if artist else track.display_title))
            if os.path.isfile(track.path):
                found.append(("Copy the file's path", track.path))
        return [(label, text) for label, text in found if text]

    def _now_playing_menu(self, position):
        from PyQt6.QtWidgets import QApplication, QMenu
        menu = QMenu(self)
        for label, text in self._now_playing_copies():
            menu.addAction(label, lambda text=text: QApplication.clipboard().setText(text))
        menu.addSeparator()
        menu.addAction(self.info_action)
        menu.exec(self.now_playing.mapToGlobal(position))

    _info_panel = None

    def show_info(self):
        """The Info panel, over the window or the dock, whichever is shown; open and in front already: closed."""
        from cutemusic.playinginfo import InfoPanel
        if self._info_panel is None:
            self._info_panel = InfoPanel(self)
            self._info_panel.addAction(self.info_action)        # (its shortcut there too: closes it)
        panel = self._info_panel
        if panel.isVisible() and panel.isActiveWindow():
            panel.close()
            return
        util.bring_to_front(panel, self.dock if self.dock.isVisible() else self)

    def _show_output_menu(self, label=None):
        """The Output device menu under the output's name: filled first, so it is placed by its real size -- moved
        up to stay on the screen (filled as it opened, it was placed by its empty size and ran off the bottom), and
        scrolled when taller than the screen."""
        self._fill_output_menu()
        self._output_menu_filled = True         # (not filled again as it opens)
        label = label or self.device_name
        util.popup_menu(self.output_menu, label.mapToGlobal(label.rect().bottomLeft()),
                        above=label.mapToGlobal(label.rect().topLeft()).y(), upward=True)

    _output_menu_filled = False

    def _fill_output_menu(self):
        if self._output_menu_filled:
            self._output_menu_filled = False
            return
        menu = self.output_menu
        menu.clear()
        group = QActionGroup(menu)
        mirror = self.mirror
        if mirror.active:       # following: the followed player's outputs, its own ticked (Sonos rooms: below)
            from cutemusic import sonos
            names = sorted((name for name in mirror.outputs or [] if sonos.room_of(name) is None), key=str.lower)
            current = mirror.output
            menu.addAction(f'{mirror.entry["name"]}:').setEnabled(False)
        else:
            names = sorted(self.player.output_names(), key=str.lower)     # (as last looked at: at once)
            current = self.player.output
        for name in [None] + names:
            action = menu.addAction(name or 'System default')
            action.setCheckable(True)
            action.setChecked(name == current)
            action.triggered.connect(lambda checked, name=name: self._set_output(name))
            group.addAction(action)
            if name is None and names:
                menu.addSeparator()
        from cutemusic import sonos
        if current and current not in names and sonos.room_of(current) is None:      # chosen, not connected now
            action = menu.addAction(f'{current} (not connected)')
            action.setEnabled(False)
        if mirror.active:       # this computer's: the followed player hands its music over to it
            menu.addSeparator()
            here = menu.addMenu('This computer')
            for name in [None] + sorted(self.player.output_names(), key=str.lower):
                here.addAction(name or 'System default',
                               lambda name=name: self._following('handoff', target=self._own_dev(), output=name or ''))
        self._add_remote_outputs(menu)
        if self.player_discovery.players:
            menu.addSeparator()
            menu.addAction('Play together...', self._show_together)

    def _together_changed(self):
        self._output_tooltip()
        self.player_sync._changed()             # (the others told: their label, their panel)

    _together_panel = None

    def _show_together(self):
        """The computers playing the same music in sync: which ones, their outputs, volumes, delays (together.py)."""
        if self._together_panel is None:
            from cutemusic.together import TogetherPanel
            self._together_panel = TogetherPanel(self)
        self._together_panel.show()
        util.bring_to_front(self._together_panel, self)

    @staticmethod
    def _own_dev():
        from cutemusic.sync import device_id
        return device_id()

    def _add_remote_outputs(self, menu):
        """The outputs elsewhere: the other players' (on the LAN), the Sonos rooms."""
        self._add_player_outputs(menu)
        self._add_sonos_outputs(menu)

    def _add_sonos_outputs(self, menu):
        """The Sonos rooms (sonos.py) as last found, in a submenu: chosen, the music plays there, this computer
        driving it (following: the followed player does)."""
        from cutemusic import sonos
        found = sonos.rooms()       # (looked for again when stale: for the next time the menu opens)
        if not found:
            return
        current = self.mirror.output if self.mirror.active else self.player.output
        menu.addSeparator()
        submenu = menu.addMenu('Sonos')
        group = QActionGroup(submenu)
        playing = sonos.room_of(current)
        submenu.menuAction().setCheckable(True)         # ticked: the music plays on a Sonos room
        submenu.menuAction().setChecked(playing in found)
        if len(found) > 1:
            # all the rooms as one group, played on: the room played on now (or the first group's) and every other
            action = submenu.addAction('All rooms')
            action.setCheckable(True)
            action.setChecked(playing in found and sonos.everywhere(found))
            action.triggered.connect(lambda checked, playing=playing: self._all_rooms(playing, checked))
            submenu.addSeparator()
        for head, members in sonos.groups(found):       # (a group once: "Living Room + Bedroom", played through its first)
            name = sonos.output_name(head)
            action = submenu.addAction(' + '.join(members))
            action.setCheckable(True)
            action.setChecked(playing in members)
            if playing not in members:          # (the group played on already: through whichever of its rooms)
                action.triggered.connect(lambda checked, name=name: self._set_output(name))
            group.addAction(action)
        if playing in found and len(found[playing]['group']) > 1:
            self._add_room_volumes(submenu, found[playing]['group'])
        if playing in found and len(found) > 1:
            # the other rooms, to play with it (a Sonos group: in sync, its queue; the group's volume then)
            submenu.addSeparator()
            submenu.addAction('Also play on:').setEnabled(False)
            for room in sorted(found, key=str.lower):
                if room == playing:
                    continue
                action = submenu.addAction(room)
                action.setCheckable(True)
                action.setChecked(room in found[playing]['group'])
                action.triggered.connect(lambda checked, room=room, playing=playing: self._group_room(room, playing, checked))

    def _add_room_volumes(self, menu, members):
        """A slider per room of the group played on: each room's own volume (the play bar's: the group's). Shown at
        once at the last known volumes, then set to the rooms' own when read (in a thread: the menu not delayed);
        same scale as the play bar's (player.room_level)."""
        import threading
        from PyQt6.QtWidgets import QWidgetAction
        from cutemusic import sonos
        from cutemusic.player import room_level, room_position
        menu.addSeparator()
        menu.addAction('Volume per room:').setEnabled(False)
        sliders = {}
        for room in members:
            row = QWidget(menu)
            layout = QHBoxLayout(row)
            layout.setContentsMargins(24, 2, 12, 2)
            label = QLabel(room, row)
            label.setMinimumWidth(90)
            slider = QSlider(Qt.Orientation.Horizontal, row)
            slider.setRange(0, 1000)
            slider.setMinimumWidth(160)
            known = sonos.known_volume(room)
            slider.setValue(round(room_position(known) * 1000) if known is not None else 0)
            slider.setEnabled(known is not None)
            slider.setProperty('touched', False)

            def changed(position, room=room, slider=slider):
                slider.setProperty('touched', True)
                sonos.set_room_volume(room, room_level(position / 1000))
            slider.valueChanged.connect(changed)
            layout.addWidget(label)
            layout.addWidget(slider, 1)
            action = QWidgetAction(menu)
            action.setDefaultWidget(row)
            menu.addAction(action)
            sliders[room] = slider

        def shown(room, value):
            slider = sliders[room]
            try:
                if slider.property('touched') or slider.isSliderDown():
                    return          # (moved meanwhile: the user's, not taken back)
                slider.blockSignals(True)
                slider.setValue(round(room_position(value) * 1000))
                slider.blockSignals(False)
                slider.setEnabled(True)
            except RuntimeError:    # (the menu closed and cleared meanwhile)
                pass

        def run():
            for room in sliders:
                try:
                    value = sonos.room_volume(room)
                except sonos.SonosError as e:
                    log.info(f'[sonos] {room}: volume: {e}')
                    continue
                util.call_in_gui_thread(shown, room, value)
        threading.Thread(target=run, name='sonos room volumes', daemon=True).start()

    def _all_rooms(self, playing, on):
        """Every Sonos room playing together (on), the room played on now as their head (none: the first group's,
        chosen as the output first); off: the room played on, on its own."""
        import threading
        from cutemusic import sonos
        found = sonos.rooms()
        if playing not in found:
            if not on:
                return
            playing = sonos.groups(found)[0][0]
            self._set_output(sonos.output_name(playing))
        self.browser.status.setText('All rooms: joining...' if on else f'{playing} on its own...')

        def run():
            try:
                sonos.group_all(playing, on)
                text = f'All rooms play with {playing}' if on else f'{playing} plays on its own'
            except sonos.SonosError as e:
                text = f'Sonos: {e}'
            util.call_in_gui_thread(self.browser.status.setText, text)
        threading.Thread(target=run, name='sonos group', daemon=True).start()

    def _group_room(self, room, playing, on):
        """A Sonos room added to the group of the room played on (on), or taken out of it."""
        import threading
        from cutemusic import sonos
        self.browser.status.setText(f'{room}: {"joining " + playing if on else "on its own"}...')

        def run():
            try:
                sonos.group(room, playing, on)
                text = f'{room} plays with {playing}' if on else f'{room} plays on its own'
            except sonos.SonosError as e:
                text = f'{room}: {e}'
            util.call_in_gui_thread(self.browser.status.setText, text)
        threading.Thread(target=run, name='sonos group', daemon=True).start()

    def _add_player_outputs(self, menu):
        """The other players on the LAN, a submenu each: their outputs (read when it opens), the one played on
        ticked; chosen, that player plays there (its control from the LAN allowed)."""
        from cutemusic.sync import reachable
        followed = self.mirror.entry['dev'] if self.mirror.active else None
        # (the one followed: its outputs above; one not answering, a phone asleep say: not listed)
        players = sorted((entry for entry in self.player_discovery.players.values()
                          if entry['dev'] != followed and reachable(entry['address'])),
                         key=lambda entry: entry['name'].lower())
        if not players:
            return
        menu.addSeparator()
        for entry in players:
            if not entry.get('control'):
                menu.addAction(f'{entry["name"]} (control not allowed)').setEnabled(False)
                continue
            submenu = menu.addMenu(entry['name'])
            submenu.addAction('Reading its outputs...').setEnabled(False)       # (not empty: shown everywhere)
            submenu.aboutToShow.connect(lambda submenu=submenu, entry=entry: self._fill_remote_outputs(submenu, entry))

    def _fill_remote_outputs(self, menu, entry):
        from cutemusic.sync import remote_state
        state = remote_state(entry['address'])
        menu.clear()
        if state is None:
            menu.addAction('Not reachable').setEnabled(False)
            return
        current = (state.get('output') or {}).get('output_id') or ''
        group = QActionGroup(menu)
        from cutemusic import sonos     # (its Sonos rooms: the Sonos submenu, once, played by the one playing now)
        for name in [''] + [name for name in state.get('outputs') or [] if sonos.room_of(name) is None]:
            action = menu.addAction(name or 'System default')
            action.setCheckable(True)
            action.setChecked(name == current)
            action.triggered.connect(lambda checked, name=name: self._set_remote_output(entry, name))
            group.addAction(action)

    def _set_remote_output(self, entry, name, handoff=True):
        """Another player's output chosen: the music moved there (a handoff: what plays here, or, following, what
        the followed player plays); nothing playing, or that player already playing it: its output only."""
        if handoff and self.mirror.active:
            if entry['dev'] == self.mirror.entry['dev']:            # the one followed: its output
                self._following('output', output=name or '', quiet=True)
            else:                                                   # a third one: the followed player hands over
                self._following('handoff', target=entry['dev'], output=name or '')
            return
        if handoff and self.queue.current is not None:
            self.player_sync.handoff(entry, name or '')
            return
        import threading
        from cutemusic.sync import send_command
        log.info(f'[sync] {entry["name"]}: output {name or "System default"} asked')

        def send():
            answer = send_command(entry['address'], dict(op='output', output=name))
            text = (f'{entry["name"]} plays on {name or "its system default"}' if answer.get('ok')
                    else f'{entry["name"]}: {answer.get("error")}')
            util.call_in_gui_thread(self.browser.status.setText, text)
            log.info(f'[sync] {text}')
        threading.Thread(target=send, name='remote output', daemon=True).start()

    def _set_output(self, name):
        if self._following('output', output=name or '', quiet=True):        # the followed player's output
            return
        self._set_own_output(name)

    def _set_own_output(self, name):
        """This computer's output, also while another player is followed (playing along with it: together.py)."""
        from cutemusic import sonos
        value = self._output_volumes().get(name or '')
        if isinstance(value, int) and not self.player.muted and sonos.room_of(name) is None:
            self.player.set_volume(value / 100)     # its volume before it plays: no burst at the old one
        self.player.set_output(name)        # (a Sonos room: its own volume, reported: _room_volume)
        util.settings().setValue('player/output', self.player.output or '')
        self._output_tooltip()
        self.visuals.amp.set_output(self.player.output)      # no device probe right after a switch
        for mic in self._mics():
            mic.set_output(self.player.local_output)
        self.call_audio.set_output(self.player.local_output)
        self.app_audio.set_output(self.player.local_output)
        self._restore_output_volume()
        self.together.output_changed()

    def _output_changed(self, name, why):
        """The player moved to another output by itself (plugged in, or gone): shown, and kept for the next start."""
        util.settings().setValue('player/output', name)
        self._output_tooltip()
        if not self.mirror.active:      # (following: the amplifier shows the followed player's output)
            self.visuals.amp.set_output(self.player.output)
        for mic in self._mics():
            mic.set_output(self.player.local_output)
        self.call_audio.set_output(self.player.local_output)
        self.app_audio.set_output(self.player.local_output)
        self._restore_output_volume()
        self.together.output_changed()
        self.next_up.setText(_html(why))          # where "Next: ..." is, for a few seconds
        from PyQt6.QtCore import QTimer
        QTimer.singleShot(8000, lambda: self._show_next_up(self.queue.peek(1)))
        log.info(f'[player] {why}')

    def _amp_outputs(self):
        """The amplifier's output selector: the outputs the Output device menu lists, the one played on. Asked for
        later, from the event loop (not while the output is being switched, nor while starting or showing), once
        for a burst of asks, and only while the amplifier is shown (it asks again when shown)."""
        if getattr(self, '_amp_outputs_pending', False):
            return
        self._amp_outputs_pending = True
        from PyQt6.QtCore import QTimer
        QTimer.singleShot(200, self._fill_amp_outputs)

    def _fill_amp_outputs(self):
        self._amp_outputs_pending = False
        amp = self.visuals.amp
        if amp.isVisible():
            mirror = self.mirror
            if mirror.active and mirror.outputs is not None:        # the followed player's outputs
                from cutemusic import sonos     # (its Sonos rooms: in the Other outputs menu's Sonos submenu)
                devices = [name for name in mirror.outputs if sonos.room_of(name) is None]
                given, current = mirror.kinds, mirror.output
            else:
                devices, given, current = self.player.output_devices(), None, self.player.output
            names, unavailable, kinds, others, usb = (self._amp_positions(devices, given, current) if given is not None
                                                      else self._amp_positions(devices))
            amp.set_outputs(names, current, unavailable, others, usb)
            icons = self._output_icons(devices, given)
            for name in unavailable:        # (a place kept: its icon as when it was there)
                icons[name] = kinds[name]
            icons[None] = 'default'         # the system's default: an icon of its own (which device: its tooltip)
            from cutemusic.amp import OTHER_OUTPUTS
            icons[OTHER_OUTPUTS] = 'more'
            amp.set_output_icons(icons)
            if given is not None:
                amp.default_output_name = given.get(None)
            elif sys.platform == 'darwin':
                from cutemusic import taps
                amp.default_output_name = taps.output_kinds().get(None)

    # the amplifier's OUTPUT, six positions: the system default (the selector adds it, its icon the circling arrow),
    # the computer's speakers, the headphones, a Bluetooth device, a USB one -- their places kept when they are not
    # there (grey), so they never move -- and the other outputs: a menu of them (there may be many), the position the
    # one of them played on (else "Other outputs", three dots). USB: the one played on, else the last used; more than
    # one plugged in, a menu of them (the last used first); a single one, played on as the others, no menu
    _AMP_FIXED = (('laptop', 'speakers', 'Speakers'), ('headset', 'headphones', 'Headphones'),
                  ('bluetooth', 'bluetooth', 'Bluetooth'), ('usb', 'usb', 'USB'))

    @staticmethod
    def _recent_usb():
        value = util.settings().value('amp/usb-recent', [])
        return [value] if isinstance(value, str) else list(value or [])

    def _used_usb(self, name):
        """A USB output played on: first of the last used (the USB position's menu, the one it shows)."""
        recent = self._recent_usb()
        if name and recent[:1] != [name]:
            util.settings().setValue('amp/usb-recent', ([name] + [other for other in recent if other != name])[:20])

    def _amp_positions(self, devices, kinds=None, current=False):
        """([the five positions after the default], {the names not there now: their places kept}, {name: its kind},
        [the other outputs, by name: the last position's menu], [the USB outputs, the last used first]). kinds and
        current given: a followed player's outputs (nothing of them remembered here)."""
        remote = kinds is not None
        if current is False:
            current = self.player.output
        if remote:
            kinds = dict(kinds)
            kinds.pop(None, None)
        elif sys.platform == 'darwin':
            from cutemusic import taps
            kinds = taps.output_kinds()
            kinds.pop(None, None)
        else:
            kinds = self._output_kinds(devices)
        kinds = {name: kind for name, kind in kinds.items() if name in devices}
        settings = util.settings()
        if kinds.get(current) == 'usb' and not remote:      # (chosen elsewhere too: the Output device menu)
            self._used_usb(current)
        recent = self._recent_usb()
        usb = sorted((name for name in devices if kinds.get(name) == 'usb'),
                     key=lambda name: (recent.index(name) if name in recent else len(recent), name.lower()))
        fixed, unavailable = [], set()
        for kind, key, label in self._AMP_FIXED:
            there = sorted((name for name in devices if kinds.get(name) == kind), key=str.lower)
            if kind == 'headset':       # the computer's own (the jack) before a USB or wired headset
                there.sort(key=lambda name: 0 if re.search(r'external headphones|headphones', name, re.I) else 1)
            elif kind == 'usb':         # the one played on, else the last used
                there = ([current] if current in usb else []) + usb
            if there:
                name = there[0]
                if not remote:
                    settings.setValue(f'amp/{key}', name)       # its name for when it is not there
            else:
                name = settings.value(f'amp/{key}', label, type=str) or label
                if name in devices:         # (the remembered name taken by another kind of device)
                    name = label
                unavailable.add(name)
            kinds.setdefault(name, kind)
            fixed.append(name)
        rest = sorted((name for name in devices if name not in fixed and name not in usb), key=str.lower)
        from cutemusic.amp import OTHER_OUTPUTS
        last = current if current in rest else OTHER_OUTPUTS
        return fixed + [last], unavailable, kinds, rest, usb

    @staticmethod
    def _output_icons(devices, kinds=None):
        """{output name (None the default): a line icon ('laptop', 'headset', 'bluetooth', 'wave'), or '@' and a
        letter for any other output: its first one, else the next of its name no other has (one letter each)}.
        kinds given: a followed player's ({None: its default's name, name: kind})."""
        default = None
        if kinds is not None:
            kinds = dict(kinds)
            default = kinds.pop(None, None)
        elif sys.platform == 'darwin':
            from cutemusic import taps
            kinds = taps.output_kinds()
            default = kinds.pop(None, None)
        else:
            kinds = MainWindow._output_kinds(devices)
        icons, taken = {}, set()
        for name in sorted(kinds, key=str.lower):
            if kinds[name] != 'speaker':
                icons[name] = kinds[name]
                continue
            letters = [char.upper() for char in name if char.isalnum()]
            letter = next((char for char in letters if char not in taken), None) or \
                next((char for char in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' if char not in taken), '?')
            taken.add(letter)
            icons[name] = '@' + letter
        if default in icons:
            icons[None] = icons[default]
        return icons

    @staticmethod
    def _output_kinds(devices):
        """{output name: 'laptop', 'headset', 'bluetooth', 'wave' or 'speaker'} from the sound server's device
        properties (Linux; macOS: taps.output_kinds)."""
        kinds = {}
        for name, device in devices.items():
            properties = device.get_properties()
            get = (lambda key: properties.get_string(key) or '') if properties is not None else (lambda key: '')
            form, bus = get('device.form_factor'), get('device.bus')
            kinds[name] = ('bluetooth' if bus == 'bluetooth' else
                           'headset' if form in ('headset', 'headphone', 'hands-free') else
                           'laptop' if form == 'internal' else
                           'wave' if get('device.class') == 'filter' or get('factory.name') == 'support.null-audio-sink' else
                           'usb' if bus == 'usb' else
                           'speaker')
        return kinds

    def _playing_together(self):
        """[(name, its output)] of the computers playing the same music in sync, the one leading first."""
        auto, mirror, together = getattr(self, 'auto_follow', None), self.mirror, self.together
        if auto is None:
            return []
        from cutemusic.sync import device_id, device_name
        own = (device_name(), self.player.output or 'System default')
        if mirror.active:
            leader, dev = (mirror.entry['name'], mirror.output or 'System default'), mirror.entry['dev']
        else:
            leader, dev = own, device_id()
        others = [(name, (state.get('output') or {}).get('output_id') or 'System default')
                  for name, state in auto.along(dev)]
        return [leader] + ([own] if mirror.active and together.on else []) + sorted(others)

    def _output_tooltip(self):
        from cutemusic.sonos import PREFIX as SONOS, label
        name = label(self.player.output or 'System default')        # (a Sonos group: all its rooms)
        tip = name
        if self.mirror.active:          # the followed player's output
            output = label(self.mirror.output or 'System default')
            # a Sonos room: a device of its own, named alone (not one of that player's), the player in the tooltip
            name = output if output.startswith(SONOS) else f'{self.mirror.entry["name"]}: {output}'
            tip = f'{output}, played by {self.mirror.entry["name"]}' \
                if output.startswith(SONOS) and not self.mirror.entry.get('room') else name     # (or by itself: rooms.py)
        group = self._playing_together()
        if len(group) > 1:              # several computers in sync (together.py): their names, the one leading first
            name = ' + '.join(device for device, output in group) if len(group) < 4 else \
                f'{group[0][0]} + {len(group) - 1} more'
            tip = 'playing together: ' + ', '.join(f'{device} ({label(output)})' for device, output in group)
        dim = self.palette().color(self.palette().ColorRole.PlaceholderText).name()
        shown = self.device_name.fontMetrics().elidedText(name, Qt.TextElideMode.ElideRight, self.device_name.width() - 4)
        self.device_name.setText(f'<a href="devices" style="color: {dim}; text-decoration: none">{_html(shown)}</a>')
        self.device_name.setToolTip(f'Output device: {tip} (click: another one)')
        if getattr(self, 'dock', None) is not None:
            self.dock.set_output(name, elsewhere=self.mirror.active or self.player.remote_output)

    def _started(self, uri):
        # a track began: the gapless next one moves the queue on
        path = QUrl(uri).toLocalFile()
        current = self.queue.current
        if current is not None and current.path == path:
            return
        following = self.queue.peek(1)
        if following is not None and following.path == path:
            self.queue.move(1)
            self._update_track(self.queue.current)
            self._prepare_next()
            self._played(self.queue.current)
        elif self.player.remote_output:     # (a Sonos room further on in its queue: it went on while this one was away)
            for step in range(2, min(self.ROOM_QUEUE, len(self.queue.order) - self.queue.position)):
                if self.queue.peek(step).path == path:
                    self.queue.move(step)
                    self._update_track(self.queue.current)
                    self._prepare_next()
                    self._played(self.queue.current)
                    break

    def _finished(self):
        # the end of the last track queued (the next ones go gapless): repeat or nothing more
        track = self.queue.move(1)
        if track is not None:
            self._play_current()
        else:       # the queue ended: the last track stays, greyed (Space plays it again), the bar as tall as ever
            self._update_track(self.queue.current, ended=True)

    def _error(self, text):
        track = self.queue.current
        log.warning(f'[player] {track.path if track else ""}: {text}')
        self.now_playing.setText(f'Cannot play {_html(track.display_title if track else "")}: {_html(str(text))}')
        if self.queue.peek(1) is not None and self.queue.peek(1) is not track:
            self.queue.move(1)
            self._play_current()

    def _send_tracks(self, op, tracks, **args):
        """Following: tracks sent to the followed player's queue (op: play_tracks, enqueue, play_now) as refs; it
        plays them itself (resolved there, or fetched from the library on the LAN they come from). True: sent."""
        if not self.mirror.active:
            return False
        entry = self.mirror.entry
        if entry.get('room'):           # a Sonos room going on by itself: driven from here from now on
            if op == 'play_tracks':
                room = entry['room']
                self.mirror.stop(quiet=True)
                self.mirror.following.emit('')
                from cutemusic.sonos import output_name
                self._set_own_output(output_name(room))
            else:
                self.room_watch.take()
            return False
        refs = [self.track_ref(track) for track in tracks]
        # where their libraries are: that player may not have read them (a phone's queue kept from before)
        args['libraries'] = {track['library']: track['remote'] for track in tracks
                             if track.get('library') and track.get('remote') and '/queue/' not in track['remote']}
        import threading
        from cutemusic.sync import send_command
        log.info(f'[sync] {op} {len(refs)} tracks sent to {entry["name"]}'
                 + ''.join(f'\n  {track.display_title}: {track["stream"]}' for track in tracks if track.get('stream')))

        def send():
            answer = send_command(entry['address'], dict(args, op=op, refs=refs), timeout=15)
            missing = answer.get('missing') or 0
            if not answer.get('ok'):
                text = f'{entry["name"]}: {answer.get("error")}'
            elif missing:
                text = f'{entry["name"]}: {missing} of {len(refs)} not available there (not shared on the LAN)'
            else:
                text = f'Sent to {entry["name"]}'
            util.call_in_gui_thread(self.browser.status.setText, text)
            if any(track.get('stream') for track in tracks):        # (the Podcasts tab has a line of its own)
                util.call_in_gui_thread(self.podcasts_view.say, text)
            log.info(f'[sync] {text}')
        threading.Thread(target=send, name='tracks sent', daemon=True).start()
        return True

    def _following(self, op, quiet=False, **args):
        """Following another player: the command sent to it (its control from the LAN allowed), not done here."""
        if not self.mirror.active:
            return False
        entry = self.mirror.entry
        if entry.get('room') and op in ('output', 'handoff', 'remove', 'reorder'):
            self._room_asked(op, entry, args)
            return True
        import threading
        from cutemusic.sync import send_command
        log.info(f'[sync] {op} sent to {entry["name"]}' + (f' {args}' if args else ''))

        def send():
            answer = send_command(entry['address'], dict(args, op=op))
            if not answer.get('ok'):
                text = f'{entry["name"]}: {answer.get("error")}'
                util.call_in_gui_thread(self.browser.status.setText, text)
                log.info(f'[sync] {text}')
        threading.Thread(target=send, name='remote command', daemon=True).start()
        return True

    def _room_asked(self, op, entry, args):
        """Following a Sonos room going on by itself: what it cannot do, done from here, its queue taken first."""
        from cutemusic import sonos
        watch = self.room_watch
        if op in ('remove', 'reorder'):
            if watch.take() is not None:
                self.player_sync._queue()
                self.player_sync.command(dict(args, op=op, base_seq=self.player_sync.queue_seq), 'here')
            return
        output, target = args.get('output') or '', args.get('target')
        room = sonos.room_of(output)
        if op == 'output' and sonos.same_room(room, entry['room']):
            return
        taken = watch.take(drive=False)
        if taken is None:
            return
        watch.pause(taken['address'])
        if op == 'output' or target == self._own_dev():
            self._set_own_output(output or None)
            self.play_queue_at(taken['tracks'], taken['index'], taken['position'], paused=not taken['playing'])
            return
        player = next((found for found in self.player_discovery.players.values() if found['dev'] == target), None)
        if player is not None:          # moved to another player: from this one, as if it played here
            self._position_seconds = taken['position']
            self.player_sync.handoff(player, output, playing=taken['playing'])

    def toggle(self):
        if self._following('toggle'):
            return
        log.info(f'[ui] play/pause ({self.player.state}, at {self._position_seconds:.1f} s)')
        if self.player.state == 'stopped':
            if self.queue.current is not None:
                self._play_current()
            else:
                self.browser._activated(self.browser.tree.currentItem() or self.browser.tree.topLevelItem(0))
        else:
            self.player.toggle()

    def stop(self):
        if self._following('pause'):
            return
        log.info('[ui] stop')
        self.player.stop()
        self._update_track(None)

    def next(self):
        if self._following('next'):
            return
        log.info('[ui] next')
        if self.queue.move(1) is not None:
            self._play_current()
            self._follow_in_library()
            return
        # nothing after it in the queue (a track double-clicked: queued alone): the one after it in the library
        track = self.queue.current
        if track is not None:
            following = (self.negatives_browser if self._is_negative(track) else self.browser).track_after(track)
            if following is not None:
                self._play_now([following])
                self._follow_in_library()

    def previous(self):
        if self._following('previous'):
            return
        log.info(f'[ui] previous (at {self._position_seconds:.1f} s)')
        if self._position_seconds > 3 or self.queue.peek(-1) is None:
            self._seek(0)
        elif self.queue.move(-1) is not None:
            self._play_current()
            self._follow_in_library()

    def _watch_screen(self):
        """Twice a second: the spectrum analysed only while one is on screen (the VU meters' spectrum style, the lava
        lamps), the animated views woken when they are back on screen (un-minimized, uncovered: no showEvent then);
        off screen they stop themselves."""
        meters = (self.visuals.vu, self.visuals.amp.meter, self.dock.vu)
        lamps = (self.visuals.lava, self.dock.lava)
        self.player.set_spectrum_wanted(any(meter.style == 'spectrum' and util.on_screen(meter) for meter in meters) or
                                        any(util.on_screen(lamp) for lamp in lamps))
        for view in (self.visuals.vu, self.visuals.amp, self.dock.vu):       # (the lamps watch themselves)
            view._wake()        # (at rest, paused: one tick, and stopped again)
        self.visuals.mixer.wake()

    def _follow_in_library(self):
        """Next or Previous by hand: the selection in the library moves to the track now playing (its album opened,
        it in view), the tab, the focus and the filters left as they are; not there (filtered out), nothing moves."""
        track = self.queue.current
        if track is not None:
            (self.negatives_browser if self._is_negative(track) else self.browser).select_track(track)

    def _skip(self, seconds):
        self._seek(self._position_seconds + seconds)

    def _seek(self, seconds):
        if self._following('seek', pos=max(0.0, float(seconds))):
            return
        self.player.seek(seconds)
        self._position_seconds = max(0.0, seconds)
        if self.mpris is not None:
            self.mpris.seeked()

    _position_seconds = 0.0

    def _position(self, seconds, duration):
        # following another player: the play bar, lyrics and dock show its position (sync.Mirror), not this one's
        # paused player's, which still reports where it stands (the two shown in turn: a jumping bar, lyrics flickering)
        if self.mirror.active:
            return
        self._position_seconds = seconds
        if duration:
            self._duration = duration
            current = self.queue.current
            if current is not None and not current.get('duration'):
                current['duration'] = duration      # the tags had none
        self.positions.note(self.queue.current, seconds, duration or self._duration)
        self.podcasts.note(self.queue.current, seconds, duration or self._duration)
        if time.monotonic() - self._saved_at > 10:
            self._save_queue()
        self._show_position(seconds)

    def _show_position(self, seconds):
        """The play bar, the views and the dock at seconds (of _duration): the local player's, or the one followed."""
        self._position_seconds = seconds
        self.visuals.set_position(seconds, self._duration)
        if self.dock.isVisible():
            self.dock.set_position(seconds, self._duration)
        if not self._seeking:
            self.seek_slider.setRange(0, int(self._duration))
            self.seek_slider.setValue(int(seconds))
        self.elapsed.setText(_duration(seconds))
        self.total.setText(_duration(self._duration))

    def _seek_released(self):
        self._seeking = False
        self._seek(self.seek_slider.value())

    def _seek_action(self, action):
        if action != QSlider.SliderAction.SliderMove:        # a click on the groove, the keys
            self._seek(self.seek_slider.sliderPosition())

    def _list_font_changed(self, font):
        """A− A+ in the library: the queue and the history in the same size."""
        self.queue_view.tree.setFont(font)
        self._refresh_queue_view()
        self.history_view.tree.setFont(font)
        self.history_view.refresh()
        if hasattr(self, 'playlist_view'):
            self.playlist_view.tree.setFont(font)
            self.playlist_view.refresh()
        if hasattr(self, 'podcasts_view'):
            self.podcasts_view.tree.setFont(font)
            self.podcasts_view.refresh()

    def _hang_up(self, target):
        """HANG UP: silence to Blink at once, whatever Blink does (a call it does not end, a request it does not get),
        till that call is gone from its list (_watch_blink); then asked of Blink."""
        self._hung_up.add((target.get('pid'), target.get('id')))
        self._set_send_cut(True)
        self._blink_request(target, 'hangup')

    def _set_send_cut(self, cut):
        if cut == self.link_sender.cut:
            return
        self.link_sender.cut = cut
        self.visuals.mixer.set_send_cut(cut)
        log.info(f'[mixer] {"HANG UP: nothing sent to Blink" if cut else "the call hung up is gone: sending to Blink again"}')

    # Auto-redial: a dropped call (nothing received any more, or a podcast's room that ended by itself) called again
    # after REDIAL_DELAY, up to REDIAL_TRIES times while it does not go through. Never one that somebody ended, here or
    # there, nor one that failed without us redialing it, nor one that is not in the mixer (Blink's microphone another).

    @staticmethod
    def _in_mixer(devices):
        """Whether the mixer is Blink's microphone, from the sound devices it tells (none told: no)."""
        return isinstance(devices, dict) and devices.get('input') == 'AG Podcast Mixer'

    def _watch_call_ends(self, states):
        """How the Blinks' last calls ended ('ended': {"seq", "at", "by", "address"}, "room" a podcast's, "no_redial" why
        Blink would not call it again; an older Blink tells none, or no 'dropped')."""
        from cutemusic.mixer import REDIAL_DELAY, REDIAL_TRIES, REDIAL_WINDOW
        mixer = self.visuals.mixer
        for state, channel in states:
            ended, pid = state.get('ended'), state.get('pid')
            if not isinstance(ended, dict) or pid is None:
                continue
            seen = self._ended_seen.get(pid)
            self._ended_seen[pid] = ended.get('seq')
            if seen == ended.get('seq'):
                continue
            if seen is None and time.time() - float(ended.get('at') or 0) > 15:      # (ended before we looked)
                continue
            by, address = ended.get('by'), str(ended.get('address') or '')
            if by == 'local':
                self._cancel_auto_redial(f'the call with {address or "?"} was hung up here')
                continue
            redials = self._redials
            redialing = redials is not None and redials['address'] == address.lower() \
                and time.monotonic() - redials['at'] < REDIAL_WINDOW
            refused = ended.get('no_redial')
            if not refused and (by == 'dropped' or (by == 'remote' and ended.get('room'))):
                tries, how = 0, 'was dropped'
            elif not refused and by == 'failed' and redialing:
                tries, how = redials['tries'], 'did not go through'
            else:
                if redialing:
                    self._cancel_auto_redial(f'the call with {address}: {refused or "the other side hung up"}')
                continue
            if not address or not mixer.auto_redial or not mixer.powered:
                continue
            if not self._in_mixer(state.get('devices')):
                self._cancel_auto_redial('Blink does not use the mixer')
                continue
            if tries >= REDIAL_TRIES:
                self._cancel_auto_redial(f'{address} not reached in {tries} calls')
                continue
            at = time.monotonic() + REDIAL_DELAY
            self._auto_redial = {'pid': pid, 'channel': channel, 'address': address, 'at': at}
            self._redials = {'address': address.lower(), 'tries': tries, 'at': at}
            log.info(f'[mixer] the call with {address} {how}: auto-redial in {REDIAL_DELAY:.0f} s ({tries + 1} of {REDIAL_TRIES})')
            QTimer.singleShot(int(REDIAL_DELAY * 1000) + 50, self._auto_redial_now)
        mixer.set_auto_redial_at(self._auto_redial['at'] if self._auto_redial else None)

    def _auto_redial_now(self):
        pending, mixer = self._auto_redial, self.visuals.mixer
        if pending is None or time.monotonic() < pending['at'] - 0.2:      # (cancelled, or made again since)
            return
        if not mixer.auto_redial or not mixer.powered or not mixer.blink:
            self._cancel_auto_redial('the mixer or Blink is off')
            return
        if not self._in_mixer(mixer.blink_devices):
            self._cancel_auto_redial('Blink does not use the mixer')
            return
        if mixer.blink_calls:       # a call is there again (answered, or called by hand): nothing to do
            self._cancel_auto_redial('a call is there already')
            return
        self._auto_redial = None
        mixer.set_auto_redial_at(None)
        self._redials = {'address': pending['address'].lower(), 'tries': self._redials['tries'] + 1, 'at': time.monotonic()}
        log.info(f'[mixer] auto-redial: calling {pending["address"]} again')
        self._blink_request(pending, 'call')

    def _cancel_auto_redial(self, why):
        if self._auto_redial is not None or self._redials is not None:
            log.info(f'[mixer] auto-redial stopped: {why}')
        self._auto_redial = self._redials = None
        self.visuals.mixer.set_auto_redial_at(None)

    def _blink_request(self, target, op):
        """HANG UP or REDIAL in the BLINK strip: asked of the Blink that has the call (target: its pid and the call's
        id) on the control channel (the driver's 'agrq' on macOS, D-Bus on Linux)."""
        from cutemusic import control
        request = {'seq': int(time.time() * 1000), 'pid': target.get('pid'), 'op': op}
        if op == 'hangup':
            request['id'] = target.get('id')
        elif op == 'call':
            request['address'] = target.get('address')
        elif op == 'mute':      # a room's participant: its MUTE in the BLINK strip
            request.update(id=target.get('id'), participant=target.get('participant'), muted=bool(target.get('muted')))
        done = control.request(json.dumps(request))
        log.info(f'[mixer] Blink asked to {op}' + ('' if done else ': failed'))
        QTimer.singleShot(300, self._watch_blink)       # the strip follows soon, not at the next 2 s

    def show_mixer(self):
        """The main window in front on its Mixer view (Blink's notice, --mixer): undocked, unminimized."""
        if self.full_screen:
            self.toggle_full_screen()
        if self.dock.isVisible():
            self.undock()
        if self.isMinimized():
            self.showNormal()
        self.show()
        self.raise_()
        self.activateWindow()
        self.visuals.show_page(next(i for i, (key, label) in enumerate(PAGES) if key == 'mixer'))

    # The AG Podcast Mixer driver (macOS, driver.py)

    def _update_driver_action(self):
        from cutemusic import driver
        state = driver.state()
        text = {'missing': 'Install AG Podcast Mixer driver...',
                'older': f'Update AG Podcast Mixer driver ({driver.installed_version()} to {driver.bundled_version()})...',
                'installed': f'Remove AG Podcast Mixer driver ({driver.installed_version()})...',
                'unavailable': 'Install AG Podcast Mixer driver (not in this build)'}.get(state)
        self.driver_action.setText(text or 'AG Podcast Mixer driver')
        self.driver_action.setEnabled(state in ('missing', 'older', 'installed'))

    def _driver_action(self):
        from cutemusic import driver
        state = driver.state()
        if state in ('missing', 'older'):
            self._install_driver()
        elif state == 'installed':
            answer = QMessageBox.question(self, 'AG Podcast Mixer driver',
                                          'Remove the AG Podcast Mixer driver?\n\nBlink then no longer has the mixer as '
                                          'its microphone (without the driver, only through the older link, not '
                                          'in Blink Pro). The sound stops for a moment on all devices while macOS '
                                          'restarts its audio.')
            if answer == QMessageBox.StandardButton.Yes:
                driver.uninstall(lambda error: self._driver_done('removed', error))

    def _install_driver(self):
        from cutemusic import driver
        driver.install(lambda error: self._driver_done('installed', error))

    def _offer_driver(self):
        """At start, once per driver version we carry: the install (or update) offered."""
        from cutemusic import driver
        if not driver.offer_at_start():
            return
        update = driver.state() == 'older'
        box = QMessageBox(QMessageBox.Icon.Question, 'AG Podcast Mixer driver',
                          (f'A newer AG Podcast Mixer driver comes with this AG CuteMusic ({driver.bundled_version()}; '
                           f'installed: {driver.installed_version()}).' if update else
                           'The AG Podcast Mixer driver makes the mixer a microphone for Blink, Blink Pro included.') +
                          '\n\nmacOS asks for the administrator\'s password, and the sound stops for a moment on '
                          'all devices while it restarts its audio. Later: Play -> Install AG Podcast Mixer driver.',
                          parent=self)
        install = box.addButton('Update' if update else 'Install', QMessageBox.ButtonRole.AcceptRole)
        box.addButton('Not now', QMessageBox.ButtonRole.RejectRole)
        box.exec()
        if box.clickedButton() is install:
            self._install_driver()

    def _driver_done(self, what, error):
        if error == '':
            return          # cancelled at the password
        if error:
            self._warn('AG Podcast Mixer driver', f'Not {what}: {error}')
            return
        # coreaudiod restarted: the link again (on the Feed when the driver is there) once it is up,
        # then what happened said
        self._relink_tries = 10
        self._driver_report = what
        QTimer.singleShot(1000, self._relink)

    def _report_driver(self):
        """After an install or a removal: what it did, and what to do next."""
        from cutemusic import driver
        what, self._driver_report = getattr(self, '_driver_report', None), None
        if what is None:
            return
        if what == 'removed':
            text = 'The AG Podcast Mixer driver is removed.'
        elif driver.feed_device() is None:
            text = (f'The AG Podcast Mixer driver {driver.installed_version()} is installed, but macOS has not loaded it '
                    f'yet: restart the Mac if Blink does not list "AG Podcast Mixer".')
        else:       # the device names, nothing more
            text = (f'AG Podcast Mixer driver {driver.installed_version()} installed.\n\n'
                    f'Blink: AG Podcast Mixer\nPodcasting and streaming apps: AG Podcast Streaming')
        QMessageBox.information(self, 'AG Podcast Mixer driver', text)

    def _relink(self):
        """After the driver was installed, updated or removed: the link built again, on the Feed when the driver is
        there (waiting up to 10 s for coreaudiod to load it)."""
        from cutemusic import driver
        if not self.visuals.mixer.powered:
            self._report_driver()
            return
        if driver.feed_device() is None and driver.state() in ('installed', 'older') and self._relink_tries > 0:
            self._relink_tries -= 1
            QTimer.singleShot(1000, self._relink)
            return
        self._stop_link()
        self._start_link()
        self._apply_share()
        log.info(f'[link] {self._link_kind()} from now on')
        self._report_driver()

    def _link_kind(self):
        """Where the mix goes to Blink, for the log."""
        return 'on the AG Podcast Mixer driver' if self.link_devices.feed is not None else \
            f'on the PipeWire node {self.link_devices.node}' if self.link_devices.node is not None else \
            'nowhere (POWER off, or no device: see [link])'

    def _start_link(self):
        """The link (the driver's Feed, the PipeWire node), and the mix sent through it
        (the mic always, the music with TO CALLS)."""
        from cutemusic.share import pipewire_nodes
        error = self.link_devices.start(pipewire=pipewire_nodes())
        self.visuals.mixer.set_share_available(self.player.available and self.link_devices.active)
        if error:
            log.warning(f'[link] the mixer is not Blink\'s device through the link: {error}')
            return
        if self.link_sender.start(self.link_devices.feed, self.link_devices.node):
            for mic in self._mics():
                mic.set_link(self.link_sender)

    def _stop_link(self):
        for mic in self._mics():
            mic.set_link(None)
        self.player.set_link(None)
        if self.call_audio.link_source is not None:
            self.call_audio.set_link_source(None)
        self.link_sender.stop()
        self.link_devices.stop()

    def _apply_share(self):
        """Each TO CALLS: the Local Library through the link (its own TO CALLS); the app AUDIO APPS through the link
        (its TO CALLS); off: not."""
        mixer = self.visuals.mixer
        linked = self.link_sender.pipeline is not None
        library = mixer.library_sharing
        self.player.set_link(self.link_sender if library and linked else None)
        if hasattr(self, 'app_audio'):
            app = getattr(self, '_capture', None) is not None
            self.app_audio.set_link(self.link_sender if mixer.sharing and app and linked else None)

    def _apps_fader(self, value):
        """AUDIO APPS' fader moved (0..100): a player app's own volume (Spotify, Music: what is heard of it, through
        the mixer or THRU, and so what goes into a call); another app's level in the mixer (kept: mixer/app_level)."""
        from cutemusic import taps
        capture = getattr(self, '_capture', None)
        if capture is not None and capture.bundle_id in taps.PLAYERS:
            self._player_volume = value
            self._player_volume_at = time.monotonic()
            if not self._player_volume_timer.isActive():         # (a drag: sent at most every 100 ms)
                self._player_volume_timer.start()
        else:
            self.app_audio.set_level(value / 100)
            util.settings().setValue('mixer/app_level', value / 100)

    def _send_player_volume(self):
        from cutemusic import taps
        capture = getattr(self, '_capture', None)
        if capture is not None and capture.bundle_id in taps.PLAYERS and self._player_volume is not None:
            taps.set_volume(capture.bundle_id, self._player_volume)

    def _unstick_music(self):
        """MUSIC muted 1 s and back, as by hand (a workaround: see _music_source).

        Off now (the cause found: two outputs on one device; mic.py's _Output plays them as one). Kept a while to
        compare: AG_CUTEMUSIC_UNSTICK picks what is muted: 'both' (as by hand), 'player' (only the paused player's
        playbin), 'app' (only the capture's volume); unset or 'off': nothing."""
        if self._capture is None or self.player.muted:
            return
        which = os.environ.get('AG_CUTEMUSIC_UNSTICK', 'off')
        if which == 'off':
            return
        log.info(f'[mixer] {"MUSIC" if which == "both" else "the " + which} muted 1 s and back (the distortion workaround, {which})')
        if which == 'player':
            self.player.set_muted(True)
            QTimer.singleShot(1000, lambda: self.player.set_muted(False))
        elif which == 'app':
            self.app_audio.set_mute(True)
            QTimer.singleShot(1000, lambda: self.app_audio.set_mute(False))
        else:
            self._set_muted(True)
            QTimer.singleShot(1000, lambda: self._set_muted(False))

    def _thru_active(self):
        """The app left as it plays, on its own output (THRU): always without a Blink call (THRU hidden: the fader
        drives a player's own volume, nothing goes anywhere else); in a call, as THRU is chosen."""
        return self.visuals.mixer.app_output or not getattr(self, '_in_call', False)

    def _source_turned(self, bundle_id):
        """SOURCE turned by hand: kept for the next start, the new source captured and heard here as usual, but not
        sent into a call (TO CALLS off) until the user turns TO CALLS on."""
        util.settings().setValue('mixer/source', bundle_id)
        mixer = self.visuals.mixer
        if mixer.sharing:
            mixer.set_share(False)
            util.settings().setValue('mixer/to_calls', False)
        self._music_source(bundle_id)       # (_apply_share: the music no longer sent)
        log.info('[mixer] new MUSIC source: heard here, not sent to calls (TO CALLS to send it)')

    def _music_source(self, bundle_id):
        """MUSIC's SOURCE turned: an app captured (taps.py; the player paused), or the player again ('').
        THRU: the app on its own output too (not then also on ours: heard once), else only through the mixer."""
        from cutemusic import taps
        mixer = self.visuals.mixer
        if self._capture is not None:
            self.app_audio.set_device(None)
            self._capture.close()
            self._capture = None
        if bundle_id and mixer.powered:
            try:
                self._capture = taps.Capture(bundle_id, mute=not self._thru_active())
            except Exception as e:
                log.warning(f'[taps] {bundle_id}: {e}')
                mixer.reset_source()
                self._warn('Music source', f'Cannot capture {mixer.source_selector.title(bundle_id)}: {e}')
            else:
                if self._in_call:
                    mixer.set_app_output(not self._capture.mute)    # (the lamp, shown in a call, as it is)
                self.app_audio.set_monitor(self._capture.mute)          # the mixer's copy heard: the app silent there
                self.app_audio.set_device(self._capture.device_id, self._capture.name)
                log.info(f'[mixer] THRU {"on: " + self._capture.name + " plays on its own output, the mixer only sends it" if not self._capture.mute else "off: " + self._capture.name + " heard only through the mixer"}')
                # an app's capture started while the mic runs sounded distorted until MUTE was pressed off and on:
                # the same, by itself, once it runs (the cause not found yet; Mic.kick, the capture's volume alone,
                # was not enough: the whole MUSIC mute, the paused player's too, as the hand does it)
                QTimer.singleShot(2500, self._unstick_music)
        self._apply_share()
        self._update_source_track()
        self._apply_transport()
        # MUSIC's fader: a player app's own volume (set when it is read: _update_source_track), another app's level,
        # or the Local Library's volume again
        from cutemusic import taps
        player = self._capture is not None and self._capture.bundle_id in taps.PLAYERS
        mixer.set_app_volume_control(player)
        if player:
            self.app_audio.set_level(1.0)           # (its own volume does it, heard and sent alike)
        else:
            self.app_audio.set_level(util.settings().value('mixer/app_level', 1.0, type=float))
            mixer.set_apps_level(round(self.app_audio.level * 100))
        log.info(f'[mixer] AUDIO APPS: {self._capture.name if self._capture else "Off"}')

    def _update_source_track(self):
        """What MUSIC plays, shown under SOURCE: an app's tune when it tells it (taps.now_playing: Spotify, Music),
        else the Local Library's song (playing or paused)."""
        from cutemusic import taps
        mixer = self.visuals.mixer
        track, playing = None, False
        if self._capture is not None:
            track = taps.now_playing(self._capture.bundle_id)
            self._update_remote(track)
            # the player's own volume on the fader (changed in the app too), unless the fader just moved it
            if track and track[3] is not None and time.monotonic() - self._player_volume_at > 1.5:
                mixer.set_apps_level(track[3])
            # playing: as the player says; an app that does not tell (a browser): captured, so taken as playing
            playing = bool(track[2]) if track else self._capture.bundle_id not in taps.PLAYERS
            track = track[:2] if track else None
        mixer.set_source_track(track, playing)
        # NOW PLAYING only while it plays; PAUSED paused; nothing once stopped (a tune that ended, the queue done)
        song = self.queue.current if self.player.state in ('playing', 'paused') else None
        mixer.set_library_track((song.display_title, song.get('artist') or '') if song is not None else None,
                                self.player.state == 'playing')

    def _refresh_sources(self):
        """MUSIC's SOURCE positions: the apps that play sound now (taps.py), while the mixer is shown."""
        from cutemusic import taps
        mixer = self.visuals.mixer
        if not mixer.sources_available:
            return
        try:
            found = taps.apps()
        except Exception as e:
            log.warning(f'[taps] cannot list the apps: {e}')
            return
        # offered: the apps playing now (not every app that once made a sound: Terminal's bell, notifications), and
        # the one MUSIC plays from, playing or not
        offered = [app for app in found if app.playing or app.bundle_id == mixer.source()]
        # logged when they change: each app, its bundle id, its processes (a browser's helpers)
        summary = '; '.join(f'{app.name} ({app.bundle_id}, {len(app.objects)} process{"es" if len(app.objects) > 1 else ""}'
                            f'{"" if app.playing else ", not playing"})' for app in offered) or 'no app playing'
        summary += f' ({len(found) - len(offered)} other apps silent)' if len(found) > len(offered) else ''
        if summary != getattr(self, '_sources_logged', None):
            self._sources_logged = summary
            log.info(f'[taps] MUSIC sources: {summary}')
        mixer.set_sources([(app.bundle_id, app.name) for app in offered], mixer.source())
        self._source_icons([(app.bundle_id, app.name) for app in offered])

    # avatars that say better who it is than the first letter (a name's start, any case: its letter): none for now
    # (Microsoft Teams Audio is M, the new Teams' "Teams audio" T: their first letters)
    AVATARS = ()

    @classmethod
    def _avatar(cls, name):
        """'@' and the first letter of name (an avatar, as a contact's without a picture: S Spotify, B BlackHole;
        AVATARS)."""
        lowered = name.strip().lstrip('\u200e\u200f').lower()
        for start, letters in cls.AVATARS:
            if lowered.startswith(start):
                return '@' + letters
        letter = next((char for char in name if char.isalnum()), '?')      # (WhatsApp's name starts with a mark)
        return '@' + letter.upper()

    def _source_icons(self, apps):
        """Around SOURCE: the Local Library a music note, each app an avatar of its first letter, as a contact
        without a picture ([(bundle id, name)])."""
        icons = {None: 'genre'}
        for bundle_id, name in apps:
            icons[bundle_id] = self._avatar(name)
        self.visuals.mixer.set_source_icons(icons)

    def _input_icons(self):
        """Around MICROPHONE's INPUT: Off written; a microphone its kind (taps.input_kinds: built in, Bluetooth,
        plugged in); a virtual input (BlackHole, Teams, an app's) an avatar of its first letter."""
        from cutemusic import taps
        icons = {None: '@Off'}         # (an avatar as the others)
        kinds = taps.input_kinds() if sys.platform == 'darwin' else self.mic.input_kinds()     # (Linux: GStreamer's)
        for name, kind in kinds.items():
            icons[name] = self._avatar(name) if kind == 'wave' else kind
        self.visuals.mixer.set_input_icons(icons)

    def _watch_listeners(self, blink_pids):
        """The other apps reading "AG Podcast Mixer" and "AG Podcast Streaming" (control.listeners): ON AIR with them.
        CoreAudio answers at once; pw-dump (Linux) in a thread."""
        from cutemusic import control
        mixer = self.visuals.mixer
        if sys.platform == 'darwin':
            mixer.set_listeners(control.listeners(blink_pids))
            return
        if self._listeners_busy:
            return
        self._listeners_busy = True

        def done(found):
            self._listeners_busy = False
            if self._blink_timer.isActive():        # (POWER off meanwhile: none)
                mixer.set_listeners(found)

        def read():
            util.call_in_gui_thread(done, control.listeners(blink_pids))
        import threading
        threading.Thread(target=read, name='listeners', daemon=True).start()

    @staticmethod
    def _shape(blinks):
        """The Blinks' entries as they are but for the participants' levels (those move every 0.3 s in a room)."""
        def plain(value):
            if isinstance(value, dict):
                return {key: plain(item) for key, item in value.items() if key != 'level'}
            if isinstance(value, list):
                return [plain(item) for item in value]
            return value
        return json.dumps(plain(blinks), sort_keys=True)

    def _blink_control(self):
        """A Blink set its entry: the room participants' meters at once; the rest (calls, redial, devices) only
        when more than the levels changed (_watch_blink: also every 2 s)."""
        from cutemusic import control
        from cutemusic.share import calls_of
        blinks = control.blinks() if self.link_devices.active else {}
        if self._shape(blinks) != self._blink_shape:
            self._watch_blink()
            return
        calls = [call for state in blinks.values() for call in calls_of(state, 'control')]
        self.visuals.mixer.set_blink_participants(self._participants_of(calls))

    @staticmethod
    def _participants_of(calls):
        """The rooms' participants, for their meters and MUTE in the BLINK strip: [{"key", "name", "level",
        "channels", "muted", "target"}], target what MUTE asks ({"pid", "id", "channel", "participant"})."""
        found = []
        for title, detail, held, quality, target in calls:
            for participant in (target or {}).get('participants') or []:
                found.append({'key': (target.get('pid'), target.get('id'), str(participant['id'])),
                              'name': str(participant.get('name') or ''), 'level': participant.get('level'), 'levels': participant.get('levels'),
                              'channels': participant.get('channels'), 'muted': bool(participant.get('muted')),
                              'target': {'pid': target.get('pid'), 'id': target.get('id'), 'channel': target.get('channel'),
                                         'participant': participant['id']}})
        return found

    def _watch_blink(self):
        """Blink started or quit: the mixer's BLINK strip shown and heard, or not; who is in its call, on the strip.
        (Also MUSIC's SOURCE positions, while the mixer is shown.)"""
        if self.visuals.mixer.isVisible():
            self._refresh_sources()
            self._update_source_track()
        from cutemusic import control
        from cutemusic.share import calls_of
        # the Blinks on the control channel: the driver's properties (macOS), D-Bus (Linux)
        device = control.control_device()
        if device != (self._blink_listener.device if self._blink_listener is not None else None):
            if self._blink_listener is not None:
                self._blink_listener.remove()
            self._blink_listener = control.PropertyListener(device, control.BLINK_CALLS, self.blink_control_changed.emit) \
                if device is not None else None
        blinks = control.blinks() if self.link_devices.active else {}
        self._blink_shape = self._shape(blinks)
        states = [(state, 'control') for state in blinks.values()]
        # Sylk Desktop (Electron: only listed devices): "AG Podcast Mixer" listed while it runs, its sound on the strip
        sylk = control.sylk_running() if self.link_devices.feed is not None else False
        if sylk != self._sylk_visible:
            if control.set_mixer_visible(sylk):
                log.info(f'[devices] Sylk Desktop {"runs: AG Podcast Mixer listed for it" if sylk else "is gone: AG Podcast Mixer hidden again"}')
            elif sylk:
                log.warning('[devices] Sylk Desktop runs, but the driver cannot list AG Podcast Mixer (older than 1.3.0?)')
            self._sylk_visible = sylk
        running = self.link_devices.active and (bool(blinks) or sylk)
        calls = [call for state, channel in states for call in calls_of(state, channel)] if running else []
        calls.sort(key=lambda call: call[2])        # the ones on hold last
        redial = next(({'pid': state.get('pid'), 'channel': channel,       # (as a call: its name if any, else its address)
                        'label': str(state['redial'].get('name') or state['redial'].get('address') or '')}
                       for state, channel in states if isinstance(state.get('redial'), dict) and state.get('pid') is not None),
                      None) if running else None
        mixer = self.visuals.mixer
        mixer.set_blink_redial(redial)
        self._watch_call_ends(states if running else [])
        # the sound devices chosen in Blink (a Blink that tells them: 'devices'): its mic the mixer, or not
        devices = next((state['devices'] for state, channel in states if isinstance(state.get('devices'), dict)), None) \
            if running else None
        if devices != mixer.blink_devices:
            log.info(f'[mixer] Blink\'s sound devices: {devices}' if devices is not None else '[mixer] Blink\'s sound devices: not told')
        mixer.set_blink_devices(devices)
        if self._hung_up:       # sending again once every call HANG UP was pressed for is gone (or Blink with it)
            listed = {(call[4].get('pid'), call[4].get('id')) for call in calls if call[4]}
            self._hung_up &= listed
            if not self._hung_up:
                self._set_send_cut(False)
        if bool(calls) != bool(mixer.blink_calls):       # KARAOKE off during a call (the echo, VOCAL CUT), as it was after
            mixer.set_blink_calls(calls)
            self._apply_karaoke_audio()
        mixer.set_blink_calls(calls)
        mixer.set_blink_participants(self._participants_of(calls))
        self._watch_listeners(set(blinks))
        in_call = any(not held for title, detail, held, quality, target in calls)
        if in_call != self._in_call:        # a call: not hearing oneself (TO AMPLIFIER off); after it, as it was
            self._in_call = in_call
            monitor = False if in_call else self._monitor_resting()     # after it: as before it
            self._set_monitor(monitor)
            log.info(f'[mixer] Blink {"in a call: the mic only to Blink" if in_call else "call over: the mic monitored" if monitor else "call over"}')
            if self._capture is not None and not mixer.app_output:      # taken over in a call, as it is without one
                self._music_source(self._capture.bundle_id)
        # what Blink plays: the Feed's input (macOS, the driver), the call sink's monitor (Linux, PipeWire)
        want = None
        if running:
            want = 'driver' if self.link_devices.feed is not None else 'pulse' if self.link_devices.node is not None else None
        feed_receiver = getattr(self, '_feed_receiver', None)
        have = 'pulse' if self.call_audio.pulse_source == f'{self._call_sink}.monitor' else \
            'other' if self.call_audio.pulse_source else \
            'driver' if feed_receiver is not None and self.call_audio.link_source is feed_receiver else None
        if want == have:
            return
        log.info(f'[devices] Blink {"runs: its strip in the mixer (" + want + ")" if want else "is gone: its strip hidden"}')
        if want == 'driver':        # the Feed's input, hidden: read through CoreAudio by its id (hal.py)
            from cutemusic.hal import FeedReceiver
            self.call_audio.stereo = True
            self._feed_receiver = FeedReceiver(self.link_devices.feed)
            self.call_audio.set_link_source(self._feed_receiver, 'Blink')
        elif want == 'pulse':
            self.call_audio.set_pulse_source(f'{self._call_sink}.monitor', 'Blink')
        elif have == 'driver':
            self.call_audio.set_link_source(None)
            self._feed_receiver = None
        else:
            self.call_audio.set_pulse_source(None)
        self.visuals.mixer.set_blink(want is not None)

    OFF_AIR_GRACE = 15.0        # s off air before an auto-recording stops (a call dropped and redialed: one file)

    def _record_by_hand(self, on):
        """REC pressed: as asked; stopped while on air, auto-record waits for the next time on air."""
        if not on and self.visuals.mixer.on_air():
            self._auto_record_held = True
        self._auto_recording = False
        self._record(on)

    def _watch_on_air(self):
        mixer = self.visuals.mixer
        on_air = mixer.powered and mixer.on_air()
        now = time.monotonic()
        if on_air:
            self._off_air_since = None
            if mixer.auto_record and not self._auto_record_held and not self.recorder.recording:
                log.info(f'[recorder] on air ({", ".join(mixer._on_air_with()) or "?"}): recording by itself (auto-record)')
                self._record(True)
                self._auto_recording = self.recorder.recording
            return
        self._auto_record_held = False
        if not (self._auto_recording and self.recorder.recording):
            self._auto_recording = False
            return
        if self._off_air_since is None:
            self._off_air_since = now
        elif now - self._off_air_since >= self.OFF_AIR_GRACE:
            log.info(f'[recorder] off air for {self.OFF_AIR_GRACE:.0f} s: the auto-recording stops')
            self._auto_recording = False
            self._off_air_since = None
            self._record(False)

    def _record(self, on):
        """RECORDER's REC: everything the strips play into one file in the music folder, then tagged and in the Local
        Library. In a Blink call: Blink Calls, by the party's SIP URI; else My Memos, by the Mac's user name; titled
        with when it started."""
        from cutemusic import recorder as _recorder
        mixer = self.visuals.mixer
        if not on:
            self._stop_recording()
            return
        if self.recorder.recording:
            return
        import datetime
        import getpass
        call = next((call for call in mixer.blink_calls if not call[2] and call[4] and not call[4].get('state')), None) \
            or next((call for call in mixer.blink_calls if not call[2]), None)
        if call is not None:
            address = (call[4] or {}).get('address') or call[1] or call[0]
            genre, artist = 'Blink Calls', address.split(':', 1)[1] if address.startswith(('sip:', 'sips:')) else address
        else:
            try:
                user = getpass.getuser()
            except Exception:
                user = 'me'
            genre, artist = 'My Memos', user
        # the title typed on the tape's label before it recorded, else when it started
        title = getattr(self, '_next_title', None) or datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
        self._next_title = None
        suffix = _recorder.extension()
        folder = os.path.join(self.root or music_folder(), genre, _safe_name(artist))     # Blink Calls/alice@example.com/
        path = os.path.join(folder, _safe_name(title) + suffix)
        if not self.recorder.start(path):
            mixer.set_recording(False, f'Cannot record into {folder}')
            return
        self._recording = (path, title, artist, genre)
        self._markers = []
        mixer.set_recording(True, f'{genre} \u00b7 {artist}', title)

    def _add_marker(self):
        """MARK (or M): a marker at this moment of the recording, named by its number (a chapter in the file)."""
        seconds = self.recorder.position
        if seconds is None:
            return
        name = f'Marker {len(self._markers) + 1}'
        self._markers.append((seconds, name))
        self.visuals.mixer.set_markers(len(self._markers))
        log.info(f'[recorder] {name} at {seconds:.1f} s')

    def _marker_clicked(self, index):
        """A marker's tick clicked on the play bar: playing from there."""
        seconds, name = self.seek_slider.markers[index][:2]
        log.info(f'[player] to {name} ({seconds:.1f} s)')
        self._seek(seconds)

    def _jump_marker(self, step):
        """[ or ]: to the previous marker (the one before where it plays: a second's grace, as Previous's 3) or the
        next one."""
        markers = self.seek_slider.markers
        if not markers or self.queue.current is None:
            return
        now = self._position_seconds
        if step > 0:
            target = next((marker[0] for marker in markers if marker[0] > now + 0.5), None)
        else:
            target = next((marker[0] for marker in reversed(markers) if marker[0] < now - 1.0), 0.0)
        if target is not None:
            self._seek(target)

    def _log_widget_under_pointer(self):
        """[widgets] the widget under the mouse pointer, then its parents: class, name, geometry, visible, and its
        siblings that overlap it (a stray one shown over the others)."""
        from PyQt6.QtGui import QCursor
        position = QCursor.pos()
        widget = QApplication.widgetAt(position)
        log.info(f'[widgets] under the pointer at {position.x()},{position.y()}: '
                 f'{type(widget).__module__ + "." + type(widget).__name__ if widget else None}')
        depth = 0
        while widget is not None:
            geometry = widget.geometry()
            log.info(f'[widgets] {"  " * depth}{type(widget).__module__}.{type(widget).__name__} '
                     f'{widget.objectName()!r} {geometry.x()},{geometry.y()} {geometry.width()}x{geometry.height()} '
                     f'visible={widget.isVisible()} style={getattr(widget, "style", None) if isinstance(getattr(widget, "style", None), str) else "-"}')
            parent = widget.parentWidget()
            if parent is not None:
                for sibling in parent.children():
                    if sibling is not widget and hasattr(sibling, 'geometry') and hasattr(sibling, 'isVisible') and \
                            sibling.isVisible() and sibling.geometry().intersects(geometry):
                        g = sibling.geometry()
                        log.info(f'[widgets] {"  " * depth}  overlapping: {type(sibling).__module__}.'
                                 f'{type(sibling).__name__} {g.x()},{g.y()} {g.width()}x{g.height()}')
            widget = parent
            depth += 1

    def _save_markers(self, track, markers, what):
        """The markers of track written as its chapters (chapters.py): this computer's file; another computer's by
        it (write rights there: sharing.post /markers), the copy fetched here too. Shown on the play bar; True when
        written."""
        from cutemusic.chapters import writable, write_markers
        from cutemusic.chapters import normalized
        markers = normalized(markers)
        if not writable(track.path):
            QMessageBox.information(self, 'Markers', f'No markers in a {os.path.splitext(track.path)[1]} file.')
            return False
        if track.get('remote'):
            from cutemusic.sharing import post, supports
            name = (self.remote or {}).get('name') or track['remote']
            if supports(track['remote'], 'markers') is False:
                self._warn('Markers', f'{name} runs an older AG CuteMusic, without markers: update it '
                                                     f'(there: the new package; from here: scripts/deploy-on-nas.sh).')
                return False
            answer = post(track['remote'], '/markers', dict(path=track['rel'], markers=[list(marker) for marker in markers]))
            if not answer.get('ok'):
                self._warn('Markers', f'{track.display_title}: {answer.get("error") or "refused"}')
                return False
            if os.path.isfile(track.path):
                write_markers(track.path, markers)      # (the copy played here: the same)
        elif not write_markers(track.path, markers):
            self._warn('Markers', f'Cannot write the markers into {track.path}')
            return False
        if self.queue.current is track:
            self.seek_slider.set_markers(markers)
            self.visuals.lyrics.set_markers(self.seek_slider.markers)
            self.visuals.show_track(track)      # (its lyrics: its markers' timeline, when it has no lyrics)
            self.dock.show_track(track)
        log.info(f'[player] {track.get("rel") or track.path}: {what} ({len(markers)} markers)')
        return True

    MARKER_ROOM = 16        # px the markers' line adds to the play bar

    def set_marker_bar(self, shown, save=True):
        """View -> Marker bar: the markers' line under the play line, with + and the speech bubble (else the markers
        small ticks on the play line; M, + and = add them all the same)."""
        self.seek_slider.set_lane_shown(shown)
        self.seek_slider.setMinimumHeight(36 if shown else 0)
        # the play bar of a fixed height (76): taller by the lane's room, else the slider squeezed drew the lane
        # over the line (full screen)
        height = 76 + (self.MARKER_ROOM if shown else 0)
        self.transport.setMinimumHeight(height)
        self.bar_slot.setFixedHeight(height)
        for button in (self.add_marker_button, self.comment_button):
            button.setVisible(shown)
        if save:
            util.settings().setValue('player/marker_bar', bool(shown))
            log.info(f'[ui] marker bar {"shown" if shown else "hidden"}')

    def _warn(self, title, text):
        """A failure told in a dialog, and logged ([ui] title: text) so the log has it too."""
        log.warning(f'[ui] {title}: {" ".join(str(text).split())}')
        return QMessageBox.warning(self, title, text)

    def _lane_clicked(self, seconds):
        """A click in the markers' lane under the play bar's line: Add marker (there at once, "Marker N"), or Pause
        and comment (the music paused, the marker's title and note asked, then it plays on)."""
        from PyQt6.QtGui import QCursor
        from PyQt6.QtWidgets import QMenu
        from cutemusic.markers import format_time
        if self.queue.current is None:
            return
        menu = QMenu(self)
        menu.addAction(f'Add marker at {format_time(seconds)}', lambda: self._add_marker_at(seconds, ask=False))
        menu.addAction('Pause and comment...', lambda: self._pause_and_comment(seconds))
        menu.exec(QCursor.pos())

    def _pause_and_comment(self, seconds):
        playing = self.player.state == 'playing'
        if playing:
            self.toggle()
        try:
            self._add_marker_at(seconds)
        finally:
            if playing and self.player.state == 'paused':
                self.toggle()

    def _add_marker_at(self, seconds, ask=True):
        """A marker on the song playing at seconds (a click in the lane, the line's menu: its name and note asked
        first, markers.MarkerDialog; M: "Marker N" at once, edited later), then written into it."""
        from cutemusic.markers import MarkerDialog
        track = self.queue.current
        if track is None or seconds is None:
            return
        markers = list(self.seek_slider.markers)
        name, note = f'Marker {len(markers) + 1}', ''
        if ask:
            dialog = MarkerDialog(seconds, name, title=track.display_title, parent=self)
            if dialog.exec() != MarkerDialog.DialogCode.Accepted:
                return
            name, note = dialog.values()
            if not name:
                return
        self._save_markers(track, markers + [(float(seconds), name, note)], f'marker {name!r} added at {seconds:.1f} s')

    def _note_marker(self, index):
        """Add note... / Edit note... on a marker's tick: its note (longer text, several lines), written with it;
        shown under the VU meter and in Lyrics when it plays there, as lyrics are."""
        from PyQt6.QtWidgets import QInputDialog
        from cutemusic.markers import format_time
        track = self.queue.current
        markers = list(self.seek_slider.markers)
        if track is None or not 0 <= index < len(markers):
            return
        seconds, name, note = markers[index]
        text, ok = QInputDialog.getMultiLineText(self, 'Note', f'{name}, at {format_time(seconds)}:', note)
        if not ok or text.strip() == note.strip():
            return
        markers[index] = (seconds, name, text.strip())
        self._save_markers(track, markers, f'note of marker {name!r} ' + ('written' if text.strip() else 'removed'))

    def _delete_marker(self, index):
        track = self.queue.current
        markers = list(self.seek_slider.markers)
        if track is None or not 0 <= index < len(markers):
            return
        seconds, name = markers.pop(index)[:2]
        self._save_markers(track, markers, f'marker {name!r} at {seconds:.1f} s deleted')

    def _rename_marker(self, index):
        """Edit name and note... on a marker's tick: both asked (markers.MarkerDialog), written into the file."""
        from cutemusic.markers import MarkerDialog
        track = self.queue.current
        markers = list(self.seek_slider.markers)
        if track is None or not 0 <= index < len(markers):
            return
        seconds, name, note = markers[index]
        dialog = MarkerDialog(seconds, name, note, title=track.display_title, new=False, parent=self)
        if dialog.exec() != MarkerDialog.DialogCode.Accepted:
            return
        new, text = dialog.values()
        if not new or (new, text) == (name, note):
            return
        markers[index] = (seconds, new, text)
        self._save_markers(track, markers, f'marker {index + 1} now {new!r}' + (' with a note' if text else ''))

    def _show_recordings(self):
        """RECORDER's TAPE: the library shown with the recordings' genre ticked and the recording selected: the one
        recording now (once it is saved and scanned; till then its genre), else the last saved; neither, the genre
        the next one goes to (Blink Calls during a call, else My Memos). Pressed again (the recordings still shown):
        the library back as it was before, at the same place."""
        browser = self.browser
        back, self._tapes_back = self._tapes_back, None
        if back is not None and browser.genres.selected == back['genres'] and self._library_shown() and \
                self.tabs.currentWidget() is browser:
            browser.restore_view_state(back['browser'])
            self.tabs.setCurrentWidget(back['tab'])
            if not back['library']:
                self.set_library_shown(False)
            log.info('[ui] TAPES again: the library as it was')
            return
        before = {'browser': browser.view_state(), 'tab': self.tabs.currentWidget(), 'library': self._library_shown()}
        recording = self._recording or self._recorded
        if recording is not None:
            path, genre = recording[0], recording[3]
        else:
            calls = self.visuals.mixer.blink_calls
            path, genre = None, 'Blink Calls' if any(not call[2] for call in calls) else 'My Memos'
        self.set_library_shown(True)
        self.tabs.setCurrentWidget(self.browser)
        if browser.filter.text():
            browser.filter.clear()
        if browser.compilations.state == 'only':        # (the recordings are none)
            browser.compilations.set_state('grouped')
        if not browser.genres.select_only(genre):
            browser.status.setText(f'No {genre} recordings yet')
        track = next((track for track in self.local_tracks if track.path == path), None) if path else None
        if track is not None and not browser.select_track(track):
            browser.clear_filters()
            browser.select_track(track)
        browser.tree.setFocus()
        self._tapes_back = dict(before, genres=set(browser.genres.selected))

    def _stop_recording(self):
        """The recording finished, tagged, scanned into the Local Library."""
        from cutemusic import recorder as _recorder
        recording = getattr(self, '_recording', None)
        path = self.recorder.stop()
        self._recording = None
        mixer = self.visuals.mixer
        if path is None or recording is None:
            mixer.set_recording(False)
            return
        path, title, artist, genre = recording
        path = self._renamed_path(path, title)         # its label edited while it recorded: that name
        _recorder.tag(path, title, artist, genre)
        markers, self._markers = self._markers, []
        if markers:
            _recorder.write_markers(path, markers, self.recorder.last_seconds)
        self._recorded = (path, title, artist, genre)
        log.info(f'[recorder] saved {path} ({genre}, {artist})')
        mixer.set_recording(False, f'Saved in {genre}: {title}', title)
        self.scanner.scan(self.root)        # in the Local Library

    def _set_streaming(self, on):
        """STREAMING turned: macOS, the driver adds "AG Podcast Streaming" (and the output the mix is played into: its
        Feed), the recorder's mix played there, off: both gone; Linux, the recorder's mix played into the PipeWire
        Streaming Feed (always there: AG Podcast Streaming silent while off)."""
        from cutemusic import control, driver
        mixer = self.visuals.mixer
        if not on:
            self.recorder.stop_streaming()
            control.set_streaming(False)
            log.info('[mixer] streaming off' + (': AG Podcast Streaming silent' if sys.platform.startswith('linux') else ': AG Podcast Streaming gone'))
            return
        if sys.platform.startswith('linux'):
            from cutemusic.share import STREAM_FEED, streaming_nodes
            if not mixer.powered or not streaming_nodes():
                if mixer.powered:
                    log.warning('[mixer] cannot stream: the PipeWire streaming nodes are not there (log in again)')
                mixer.set_streaming(False)
                return
            if self.recorder.start_streaming(node=STREAM_FEED):
                log.info('[mixer] streaming on: AG Podcast Streaming carries what the recorder hears')
            else:
                mixer.set_streaming(False)
            return
        if not mixer.powered or driver.feed_device() is None:
            mixer.set_streaming(False)
            return
        if not control.set_streaming(True):
            log.warning('[mixer] cannot turn streaming on (an older driver?)')
            mixer.set_streaming(False)
            return
        self._stream_tries = 0
        self._start_streaming()

    def _start_streaming(self):
        """The mix into the streaming Feed once macOS lists it (the driver adds it: a moment)."""
        from cutemusic import driver
        mixer = self.visuals.mixer
        if not mixer.streaming() or self.recorder.streaming:
            return
        device = driver.device_id(driver.STREAM_FEED_UID)
        if device is None:
            self._stream_tries += 1
            if self._stream_tries <= 20:
                QTimer.singleShot(150, self._start_streaming)
            else:
                log.warning('[mixer] AG Podcast Streaming did not appear')
                mixer.set_streaming(False)
            return
        if self.recorder.start_streaming(device):
            log.info('[mixer] streaming on: AG Podcast Streaming carries what the recorder hears')
        else:
            mixer.set_streaming(False)

    def _rename_recording(self, title):
        """The tape's label edited: the recording's title; recording, its file named so when it stops; saved, its
        file renamed and its title tag set now (the Local Library scanned again)."""
        from cutemusic import recorder as _recorder
        if self._recording is not None and self.recorder.recording:
            path, old, artist, genre = self._recording
            self._recording = (path, title, artist, genre)
            log.info(f'[recorder] the recording to be saved as {title!r}')
            return
        if self._recorded is None:          # nothing recorded yet: the next recording's title
            self._next_title = title
            log.info(f'[recorder] the next recording to be titled {title!r}')
            return
        path, old, artist, genre = self._recorded
        if not os.path.exists(path):
            log.warning(f'[recorder] cannot rename {path}: it is gone')
            return
        new = self._renamed_path(path, title)
        _recorder.tag(new, title, artist, genre)
        self._recorded = (new, title, artist, genre)
        self.visuals.mixer.set_recording(False, f'Saved in {genre}: {title}', title)
        self.scanner.scan(self.root)

    def _renamed_path(self, path, title):
        """path renamed after title (in its folder, its extension kept, another's name not taken); path itself
        when it is already so named or cannot be renamed."""
        folder, name = os.path.split(path)
        suffix = os.path.splitext(name)[1]
        stem = _safe_name(title)
        new, count = os.path.join(folder, stem + suffix), 2
        if new == path:
            return path
        while os.path.exists(new):
            new, count = os.path.join(folder, f'{stem} ({count}){suffix}'), count + 1
        try:
            os.replace(path, new)
        except OSError as e:
            log.warning(f'[recorder] cannot rename {path} to {new}: {e}')
            return path
        log.info(f'[recorder] renamed {path} to {new}')
        return new

    def _mics(self):
        """The input strips' Mics: the first's, then the others' (mixer.py: + and -)."""
        return [self.mic] + list(self.slot_mics.values())

    def _slot_added(self, key, start=True):
        """+ (or a strip kept from the last time): its Mic, made as the first's (output, link, monitor, echo),
        its device played once chosen (start: now; else at _start_slots, once the microphone permission is there)."""
        from cutemusic.mic import Mic
        mixer = self.visuals.mixer
        slot = mixer._slot(key)
        if slot is None or key in self.slot_mics:
            return
        mic = Mic(self)
        mic.buffer = self.mic.buffer
        mic.link_name = f'mic-{key}'        # its own input in the LinkSender's mix (and the recorder's)
        mic.set_recorder(self.recorder)
        mic.set_output(self.player.output)
        mic.set_level(slot.fader.value)
        mic.set_echo(mixer.echo.value if mixer.karaoke_on() else 0.0)
        mic.set_monitor(self.mic.monitor)
        mic.set_mute(bool(mixer.muted.get(key)))
        sender = getattr(self, 'link_sender', None)     # (at start, not made yet: _start_link links them all)
        if sender is not None and sender.pipeline is not None:
            mic.set_link(sender)
        mic.levels.connect(lambda rms, key=key: mixer.set_slot_levels(key, rms))
        self._feed_amp_from(mic, key)
        self.slot_mics[key] = mic
        log.info(f'[mixer] {mixer.strip_title(key)} added')
        if start and slot.input:
            mic.set_input(slot.input)

    def _slot_removed(self, key):
        mic = self.slot_mics.pop(key, None)
        if mic is not None:
            mic.stop()
            mic.set_link(None)
            log.info(f'[mixer] an input strip removed ({mic.input or "Off"})')

    def _start_slots(self):
        """The other strips' devices played (at start, POWER on): those there now; one gone stays Off."""
        mixer = self.visuals.mixer
        if not mixer.powered:
            return
        devices = self.mic.input_devices()
        for slot in mixer.slots:
            mic = self.slot_mics.get(slot.key)
            if mic is None or not slot.input:
                continue
            if slot.input in devices:
                mic.set_input(slot.input)
            else:
                log.info(f'[mic] {mixer.strip_title(slot.key)}: {slot.input} is not there')

    def _default_mic(self):
        """INPUTS' device at start (and POWER on): the one last chosen (mixer/input) when it is there; Off when Off was
        chosen last, or that device is gone; the first time (nothing chosen yet), on macOS, the built-in microphone
        (taps.builtin_microphone). Once the microphone permission is given."""
        from cutemusic import taps
        from cutemusic.mic import microphone_access
        if self.mic.input or not self.visuals.mixer.powered:
            return
        saved = util.settings().value('mixer/input', None, type=str)       # None: never chosen; '': Off
        if saved == '':
            log.info('[mic] INPUTS off, as last chosen')
            if microphone_access(self._start_slots):
                self._start_slots()
            return

        def choose():
            if self.mic.input:
                return
            self.mic.forget_devices()
            devices = self.mic.input_devices()
            name = saved if saved is not None else taps.builtin_microphone()
            self._start_slots()         # the other strips' devices, whatever the first's
            if not name or name not in devices:
                log.info(f'[mic] INPUTS off: {saved + " is not there" if saved else "no built-in microphone"} '
                         f'({", ".join(devices) or "no inputs"})')
                return
            log.info(f'[mic] {name}: {"as last chosen" if saved is not None else "the built-in microphone, the first time"}')
            self.mic.set_input(name)
            self.visuals.mixer.set_inputs(sorted(devices, key=str.lower), name)
        if microphone_access(choose):
            choose()

    def _default_source(self):
        """MUSIC's source as last chosen (mixer/source), when that app is running and has used sound; else the
        player (the choice kept for the next start)."""
        from cutemusic import taps
        mixer = self.visuals.mixer
        saved = util.settings().value('mixer/source', '', type=str)
        if not saved or mixer.source() or not mixer.powered or not mixer.sources_available:
            return
        try:
            apps = [(app.bundle_id, app.name) for app in taps.apps() if app.playing]
        except Exception as e:
            log.warning(f'[taps] cannot list the apps: {e}')
            return
        if saved not in dict(apps):
            log.info(f'[mixer] MUSIC from the Local Library: {saved}, last chosen, is not playing now')
            return
        mixer.set_sources(apps, saved)
        self._music_source(saved)

    def _watch_inputs(self):
        """The MIC's list made again when an input is plugged in or taken out (the mixer shown; else when shown)."""
        mixer = self.visuals.mixer
        if not mixer.isVisible():
            self._inputs_seen = None
            return
        try:
            names = sorted(self.mic.input_devices(), key=str.lower)
        except Exception as e:
            log.warning(f'[mic] cannot list the inputs: {e}')
            return
        before, self._inputs_seen = self._inputs_seen, names
        if before is None or names == before:
            return
        for name in sorted(set(names) - set(before)):
            log.info(f'[mic] input plugged in: {name}')
        for name in sorted(set(before) - set(names)):
            log.info(f'[mic] input gone: {name}')
        mixer.set_inputs(names, self.mic.input)
        self._input_icons()

    def _mixer_inputs(self):
        """The MIC's list of inputs (the mixer shown): on macOS, the microphone permission asked for first (no inputs
        without it), the list made again once given."""
        from cutemusic.mic import microphone_access
        mixer = self.visuals.mixer

        def fill():
            mixer.set_inputs(sorted(self.mic.input_devices(), key=str.lower), self.mic.input)

        def given():
            self.mic.forget_devices()
            fill()
        microphone_access(given)
        fill()
        self._input_icons()
        # all of what the strips can play, logged each time the mixer is shown
        inputs = sorted(self.mic.input_devices(), key=str.lower)
        log.info(f'[mixer] shown. MIC inputs: {", ".join(inputs) or "none"} (on: {self.mic.input or "Off"}); '
                 f'AUDIO APPS: {self._capture.name if self._capture else "Off"}'
                 f'{"" if mixer.sources_available else " (no other apps: macOS 14.2+ only)"}; '
                 f'BLINK: {"Blink runs" if mixer.blink else "Blink not running"}; '
                 f'to Blink: {self._link_kind()}')
        self._sources_logged = None         # MUSIC's sources logged now too, not only when they change
        self._refresh_sources()

    def _apply_karaoke_audio(self):
        """The echo and VOCAL CUT heard as KARAOKE acts (mixer.karaoke_on: not while Blink runs)."""
        mixer = self.visuals.mixer
        on = mixer.karaoke_on()
        for mic in self._mics():
            mic.set_echo(mixer.echo.value if on else 0.0)
        self.player.set_vocal_cut(mixer.vocal_cut and on)

    def _feed_amp_from(self, mic, key):
        """The amplifier's meters to show a mixer input too, while it is heard on the amplifier's output (its
        monitor on: TO AMPLIFIER for a mic, Blink's call, an app's sound heard through the mixer)."""
        mic.levels.connect(lambda rms, mic=mic, key=key:
                           self.visuals.set_heard_levels(key, rms if mic.monitor and self.visuals.mixer.powered else []))

    def _monitor_clicked(self, on):
        """TO AMPLIFIER clicked: as it is now, and what it comes back to after karaoke or a call."""
        self._monitor_wanted = on
        util.settings().setValue('mixer/to_amplifier', on)
        for mic in self._mics():
            mic.set_monitor(on)

    def _monitor_resting(self):
        """TO AMPLIFIER outside a call: on in KARAOKE, else as last clicked."""
        return self.visuals.mixer.karaoke_on() or self._monitor_wanted

    def _set_monitor(self, on):
        self.visuals.mixer.set_monitor(on)
        for mic in self._mics():
            mic.set_monitor(on)

    def _mixer_karaoke(self, on, quiet=False):
        """KARAOKE turned, or Blink started or quit (quiet): the echo, VOCAL CUT and TO AMPLIFIER as KARAOKE acts
        (mixer.karaoke_on: off while Blink runs)."""
        mixer = self.visuals.mixer
        self._apply_karaoke_audio()
        acting = mixer.karaoke_on()
        if not self._in_call:           # TO AMPLIFIER: on to sing (in the headset), else as clicked; a call keeps it off
            self._set_monitor(self._monitor_resting())
        if not quiet:
            log.info(f'[mixer] karaoke {"on: echo and VOCAL CUT" if acting else "off"}')
        elif on:
            log.info(f'[mixer] karaoke {"on again: Blink quit" if acting else "off while Blink runs"}')

    def _mixer_power(self, on):
        """The mixer on (its devices for Blink, the mic, what Blink plays, the music to calls) or off (all of it
        gone: Blink falls back to the system default)."""
        mixer = self.visuals.mixer
        if on:
            self._start_link()
            self._apply_share()
            if self.mic.input:
                self.mic.set_input(self.mic.input)      # (built again)
                self._start_slots()
            else:
                self._default_mic()
            self._music_source(mixer.source() or '')        # an app as MUSIC's source captured again
            if mixer.streaming():
                self._set_streaming(True)
            self._blink_timer.start()
            self._watch_blink()
        else:
            if self.recorder.recording:         # POWER off: the recording ends there
                self._stop_recording()
            if self.recorder.streaming:         # and the streaming, its device gone (back with POWER)
                from cutemusic import control
                self.recorder.stop_streaming()
                control.set_streaming(False)
            self._blink_timer.stop()
            for mic in self._mics():
                mic.stop()
            self._music_source('')          # an app no longer captured (its sound back on its own output)
            if self.call_audio.link_source is not None:     # (the driver's Feed: what Blink plays)
                self.call_audio.set_link_source(None)
            self._feed_receiver = None
            self.call_audio.set_pulse_source(None)
            self._stop_link()
            mixer.set_blink(False)
            mixer.set_blink_calls([])
            mixer.set_listeners({})
            mixer.set_blink_redial(None)
            self._hung_up.clear()           # POWER on again: sending as usual
            self._set_send_cut(False)
            self._in_call = False
        log.info(f'[mixer] {"on" if on else "off: no device for Blink, no mic"}')

    def _mixer_mute(self, strip, muted):
        """A mixer strip's MUTE: the mic (headset and call), what Blink plays (the call goes on), the music (the
        play bar's mute)."""
        log.info(f'[mixer] {strip} {"muted" if muted else "unmuted"}')
        if strip == 'MIC':
            self.mic.set_mute(muted)
        elif strip in self.slot_mics:
            self.slot_mics[strip].set_mute(muted)
        elif strip == 'BLINK':
            self.call_audio.set_mute(muted)
        elif strip == 'MUSIC':          # AUDIO APPS: the app's sound through the mixer
            self.app_audio.set_mute(muted)
        else:                           # LOCAL LIBRARY: the player (the play bar's mute)
            self._set_muted(muted)

    def _set_muted(self, muted):
        if not self._mirror_ui and self._following('mute', muted=bool(muted)):
            self._show_muted(muted)
            return
        if self._mirror_ui:             # the followed player's, shown only
            self._show_muted(muted)
            return
        self.player.set_muted(muted)
        self._show_muted(muted)

    _mirror_ui = False      # the followed player's volume or mute being shown: not applied here, nor sent back

    def _show_muted(self, muted):
        self.visuals.amp.set_muted(muted)
        if getattr(self, 'dock', None) is not None:
            self.dock.set_muted(muted)
        self.visuals.mixer.set_muted('LIBRARY', muted)
        set_line_icon(self.mute_button, 'muted' if muted else 'speaker')
        self.mute_button.setToolTip('Unmute' if muted else 'Mute')
        if self.mute_button.isChecked() != muted:
            self.mute_button.setChecked(muted)

    def show_followed_volume(self, volume, muted):
        """The followed player's volume (0..1) and mute shown on the knob, the slider and the mute button."""
        self._mirror_ui = True
        try:
            value = int(round(volume * 100))
            # (not while it is being turned here: the followed player's answers to the last values sent)
            if value != self.volume.value() and time.monotonic() - getattr(self, '_followed_volume_at', 0) > 1.0:
                self.volume.setValue(value)
            if muted != self.mute_button.isChecked():
                self._set_muted(muted)
        finally:
            self._mirror_ui = False

    def _volume_changed(self, value):
        if self._mirror_ui:
            return
        if self.mirror.active:          # the followed player's volume, sent (the last one, once it rests a little)
            self._followed_volume = value
            self._followed_volume_at = time.monotonic()
            if not hasattr(self, '_followed_volume_timer'):
                from PyQt6.QtCore import QTimer
                self._followed_volume_timer = QTimer(self, singleShot=True, interval=120)
                self._followed_volume_timer.timeout.connect(
                    lambda: self._following('volume', value=self._followed_volume / 100))
            self._followed_volume_timer.start()
            return
        if self.player.muted:
            self._set_muted(False)
        self.player.set_volume(value / 100)
        # logged once it rests (a fader dragged: one line)
        if not hasattr(self, '_volume_log'):
            from PyQt6.QtCore import QTimer
            self._volume_log = QTimer(self, singleShot=True, interval=400)
            self._volume_log.timeout.connect(lambda: log.info(f'[player] volume {self.volume.value()} ({self.player.applied()})'))
        self._volume_log.start()
        util.settings().setValue('player/volume', value)
        volumes = self._output_volumes()        # and the output's own: back to it when it is played on again
        volumes[self.player.output or ''] = value
        util.settings().setValue('player/output_volumes', json.dumps(volumes))
        self._mpris_update()

    LEVELS_LATE = 4.0       # s playing without levels before the meters go dark
    _levels_at = 0.0        # when the meters last got any
    _unlit = False

    def _got_levels(self, rms, peak):
        if rms:
            self._levels_at = time.monotonic()
            if self._unlit:
                self._set_unlit(False)

    def _look_levels(self):
        """The meters' lamps off while the music is heard and nobody has its levels (a needle at rest is silence); paused:
        as they are."""
        state = self.mirror.state if self.mirror.active else self.player.state
        now = time.monotonic()
        if state != 'playing' or self._waiting_text:
            self._levels_at = max(self._levels_at, now - 1.0)
            if state == 'stopped' and self._unlit:
                self._set_unlit(False)
        elif now - self._levels_at > self.LEVELS_LATE and not self._unlit:
            self._set_unlit(True)

    def _set_unlit(self, on):
        self._unlit = on
        self.visuals.set_unlit(on)
        self.dock.vu.set_unlit(on)

    def _room_busy(self, other):
        from PyQt6.QtWidgets import QMessageBox
        from cutemusic.sonos import room_of
        room = room_of(self.player.output)
        box = QMessageBox(QMessageBox.Icon.Question, 'Sonos', f'{room} is playing {other}. Replace it?', parent=self)
        replace = box.addButton('Replace', QMessageBox.ButtonRole.AcceptRole)
        box.addButton(QMessageBox.StandardButton.Cancel)
        box.setModal(True)
        box.buttonClicked.connect(lambda button: self.player.replace_room() if button is replace else None)
        box.show()
        self._busy_box = box

    _waiting_text = ''      # what is waited for, as last shown
    _waiting_since = 0.0

    def show_waiting(self):
        """What is waited for before anything is heard (Player.waiting, the followed player's), with the seconds it takes."""
        following = self.mirror.active and self.mirror.entry
        text = str(self.mirror._state.get('waiting') or '') if following else self.player.waiting
        if text and following:
            text = f'{self.mirror.entry["name"]}: {text}'
        before, self._waiting_text = self._waiting_text, text
        if not text:
            self._waiting_timer.stop()
            self._waiting_label.hide()
            if before:
                self._show_now_playing(*getattr(self, '_now_playing_shown', (None, False)))
            return
        if not before:
            self._waiting_since = time.monotonic()
            self._waiting_timer.start()
        seconds = int(time.monotonic() - self._waiting_since)
        said = text + '...' + (f' {seconds} s' if seconds >= 2 else '')
        self._waiting_label.setText(said)
        self._waiting_label.adjustSize()
        view = self.visuals.stack.geometry()        # (under the views' buttons)
        self._waiting_label.move(view.center().x() - self._waiting_label.width() // 2, view.top() + 14)
        self._waiting_label.show()
        self._waiting_label.raise_()
        if text != before:
            self._show_now_playing(*getattr(self, '_now_playing_shown', (None, False)))

    _room_said = ''

    def _room_driven(self, room):
        """(not in the GUI thread) Whether another player on the LAN plays on that Sonos room now."""
        from cutemusic import sonos
        from cutemusic.sync import remote_state
        if self.mirror.active:
            return True
        for entry in list(self.player_discovery.players.values()):
            state = remote_state(entry['address']) or {}
            theirs = sonos.room_of((state.get('output') or {}).get('output_id'))
            if state.get('state') == 'playing' and state.get('owner', entry['dev']) == entry['dev'] and sonos.same_room(theirs, room):
                return True
        return False

    room_sent = {}          # {path: the address a room was given for it by another player} (rooms.RoomWatch.take)
    ROOM_QUEUE = 300        # songs a Sonos room is given at most

    def _room_queue(self):
        """The queue from the song playing on, as a Sonos room is given it (sonos.Renderer): a file here as it is, a
        song of a library on the LAN not fetched here with where the room fetches it (the library's /file, this
        computer's client id: its access rules apply as to this computer), its cover and where its levels may be."""
        queue, entries = self.queue, []
        if queue.position < 0:
            return entries
        for index in queue.order[queue.position:queue.position + self.ROOM_QUEUE]:
            track = queue.tracks[index]
            entry = dict(path=track.path, url=None, title=track.get('title'), artist=track.get('artist'),
                         album=track.get('album'), duration=track.get('duration'), cover=None)
            if track.get('remote') and track.get('rel') and not os.path.exists(track.path):
                entry.update(self.levels_entry(track))
                if '/queue/' not in track['remote']:        # (a player that handed over has no covers)
                    entry.update(cover=self._at_source(track, 'cover'))
            elif not os.path.exists(track.path):
                if not track.get('stream'):
                    continue
                entry.update(url=track['stream'], stream=track['stream'], cover=track.get('image') or None)     # (the room streams it itself)
            entry['sent'] = self.room_sent.get(track.path)          # (taken over from a room: as it was given to it)
            entries.append(entry)
        return entries

    def _room_status(self, text):
        """A Sonos room converting, loading, buffering: said in the status line until it plays (then cleared, unless
        something else was said meanwhile)."""
        status = self.browser.status
        if text:
            status.setText(text)
        elif status.text() == self._room_said:
            status.setText('')
        self._room_said = text

    def _room_volume(self, value):
        """A Sonos room's own volume (when chosen, and changed there: the Sonos app): the slider follows it."""
        from cutemusic.player import room_level, room_position
        position = round(room_position(value) * 100)
        if not self.mirror.active and self.player.remote_output and value != room_level(self.volume.value() / 100):
            log.info(f'[player] {self.player.output}: volume {value} there (the slider at {position})')
            self.volume.setValue(position)

    def _output_volumes(self):
        """{output's name ('' the system's default): its volume (0..100)}, the last set on each."""
        try:
            volumes = json.loads(util.settings().value('player/output_volumes', '{}', type=str))
        except ValueError:
            return {}
        return volumes if isinstance(volumes, dict) else {}

    def _restore_output_volume(self):
        """Another output played on: its volume, the last set on it (unchanged if never played on)."""
        if self.mirror.active:          # the volume shown is the followed player's (not this one's, nor sent to it)
            return
        if self.player.remote_output:   # a Sonos room: its own volume (_room_volume)
            return
        value = self._output_volumes().get(self.player.output or '')
        if isinstance(value, int) and value != self.volume.value():
            self.volume.setValue(value)

    def _shuffle_toggled(self, on):
        self.queue.set_shuffle(on)
        util.settings().setValue('player/shuffle', on)
        self._prepare_next()
        self._mpris_update()

    def _repeat_toggled(self, on):
        self.queue.repeat = on
        util.settings().setValue('player/repeat', on)
        self._prepare_next()
        self._mpris_update()

    def _state_changed(self, state):
        if state == 'paused':
            self._save_queue()
        self.play_button.setProperty('transport_icon', 'pause' if state == 'playing' else 'play')
        self.play_button.setIcon(transport_icon(self.play_button.property('transport_icon')))
        self.play_button.setToolTip('Pause' if state == 'playing' else 'Play')
        self.dock.set_state(state)
        self._mpris_update()

    def _forget_lyrics(self):
        from cutemusic import online
        track = self.track_shown
        if track is None:
            return
        online.forget_lyrics(track)
        self.visuals.show_track(track)
        self.dock.show_track(track)

    def _online_found(self, path):
        track = self.track_shown
        if track is None or track.path != path:
            return
        self.visuals.show_track(track)
        self.dock.show_track(track)
        if self.mpris is not None:
            self.mpris._cover_for = None    # the cover again
        self._mpris_update()

    def _arrow(self, step):
        """Right (+1) / Left (-1): on Lyrics, its next or previous line (a transcript's, the markers'), played from
        there; elsewhere (or no lines) the next or previous song. The memo's slides having the keys (clicked): the
        previous or next image of the folder shown instead (Tab: round to the transcript)."""
        lyrics = self.visuals.lyrics
        if lyrics.viewer.keys():         # (the keys on the slides, list or image: the folder's previous or next)
            lyrics.viewer.arrow(step)
            return
        if self.visuals.stack.currentWidget() is lyrics and self.queue.current is not None:
            target = lyrics.step_time(step, self._position_seconds)
            if target is not None:
                self._seek(target)
                lyrics.follow()         # (read back by hand: to the line now)
                return
            if lyrics.synced or lyrics.indexed:
                return      # (at its first or last line: the song stays)
        self.next() if step > 0 else self.previous()

    def show_track_in_library(self, track, level='track'):
        """A track (History's Show in Library), or its album, selected in the library; the filter cleared when it
        hides it."""
        if track is None:
            return
        if track.get('podcast'):
            self._show_podcasts(track)
            return
        self.tabs.setCurrentWidget(self.browser)
        if not self._select_in_browser(track, level) and self.browser.has_filters():
            self.browser.clear_filters()
            self._select_in_browser(track, level)
        self.browser.tree.setFocus()

    def show_playing_track(self, level='track'):
        """The track playing ('track'), its album or its artist selected in the library, its tab shown; the filter
        cleared when it hides it."""
        # the track shown in the play bar: the followed player's while following, else this one's
        track = (getattr(self, '_now_playing_shown', None) or (None,))[0] or self.queue.current
        if track is None:
            return
        if track.get('podcast'):
            self._show_podcasts(track)
            return
        self.tabs.setCurrentWidget(self.browser)
        if level not in ('track', 'album', 'artist'):
            level = 'track'
        if not self._select_in_browser(track, level) and self.browser.has_filters():
            self.browser.clear_filters()
            self._select_in_browser(track, level)
        self.browser.tree.setFocus()

    def _show_podcasts(self, track=None):
        """The Podcasts tab, on an episode when one is given."""
        self.tabs.setCurrentWidget(self.podcasts_view)
        if track is not None:
            self.podcasts_view.show_track(track)

    _podcast_shown = None       # (track, captions): the show or episode picked, in the cover view until a track plays

    def _podcast_picked(self, track, lines):
        self._podcast_shown = (track, lines)
        self.visuals.cover.show_track(track, lines)
        self.podcasts.want_cover(track)

    def _podcast_cover(self, path):
        """A picture has come: shown for what plays, and for what is picked."""
        self._online_found(path)
        if self._podcast_shown is not None and self._podcast_shown[0].path == path:
            self.visuals.cover.show_track(*self._podcast_shown)

    def _select_in_browser(self, track, level):
        """track selected in the library shown; not there by its file (another copy: the LAN's, the followed
        player's, the one shown by its tags), the same song by its tags."""
        if self.browser.select_track(track, level):
            return True
        from cutemusic.library import song_key
        key = song_key(track)
        same = next((other for other in self.browser.tracks if key is not None and song_key(other) == key), None)
        if same is None and level == 'artist':      # no such song here: the artist's first one
            artist = (track.get('albumartist') or track.get('artist') or '').lower()
            same = next((other for other in self.browser.tracks if artist and other.album_artist.lower() == artist), None)
        return same is not None and self.browser.select_track(same, level)

    def _update_track(self, track, ended=False, lyrics=True):
        self._podcast_shown = None
        self.visuals.show_track(track)
        if lyrics and self._is_negative(track):        # a negative: the lyrics to sing along (not on a switch)
            self.visuals.show_page(next(i for i, (key, label) in enumerate(PAGES) if key == 'lyrics'))
        self._update_version_button(track)
        self.dock.show_track(track)
        if track is not None and track.get('podcast'):      # (its show's cover; no song's lyrics for it)
            self.podcasts.want_cover(track)
        else:
            self.online.want(track)
        self._show_next_up(self.queue.peek(1))
        self._duration = (track.get('duration') or 0.0) if track else 0.0
        self._position_seconds = 0.0
        from cutemusic import recorder as _recorder
        self.seek_slider.set_markers(_recorder.read_markers(track.path) if track is not None else [])     # its chapters
        self.visuals.lyrics.set_markers(self.seek_slider.markers)       # (Lyrics: their index, a song without lyrics)
        self.seek_slider.setRange(0, int(self._duration))
        self.seek_slider.setValue(0)
        self.elapsed.setText('0:00')
        self.total.setText(_duration(self._duration))
        self._mpris_update()
        self._show_now_playing(track, ended)

    def _show_now_playing(self, track, ended=False):
        """The bar's title, artist and album (links), in the theme's text colour (written into the links: shown
        again when the theme changes, changeEvent)."""
        self._now_playing_shown = (track, ended)
        following = self.mirror.entry['name'] if self.mirror.active and self.mirror.entry else None
        # following another player: said first (what plays is its, the controls act on it)
        lead = (f'<span style="color: {self.palette().color(self.palette().ColorRole.Highlight).name()}">'
                f'\u21c4 Following {_html(following)}</span>' if following else '')
        self.now_playing.setToolTip(f'Following {following}: its songs, play and pause, volume and output'
                                    if following else '')
        if self._waiting_text:
            lead += (' \u00b7 ' if lead else '') + f'<span style="color: #f0a030">{_html(self._waiting_text)}...</span>'
        if track is None:
            self.now_playing.setText(lead)
            return
        artist = track.get('artist') or track.album_artist
        palette = self.now_playing.palette()
        color = (palette.color(palette.ColorGroup.Disabled, palette.ColorRole.WindowText) if ended
                 else palette.color(self.now_playing.foregroundRole())).name()
        link = f'style="color: {color}; text-decoration: none"'
        # its color markers (colors.py) before the title
        from cutemusic.colors import QCOLORS
        dots = ''.join(f'<span style="color: {QCOLORS[name].name()}">\u25cf</span>'
                       for name in (track.get('colors') or ()) if name in QCOLORS)
        self.now_playing.setText((lead + ' \u00b7 ' if lead else '') + (dots + '&nbsp;' if dots else '') +
                                 f'<a href="track" {link}><b>{_html(track.display_title)}</b></a>'
                                 f' — <a href="artist" {link}>{_html(artist)}</a>'
                                 + (f' · <a href="album" {link}>{_html(track["album"])}</a>' if track.get('album') else ''))

    def _show_library_title(self):
        """The window's title: the library shown (as its source button names it), not the song playing (the bar);
        the player followed, when one is."""
        following = self.mirror.entry['name'] if self.mirror.active and self.mirror.entry else None
        shown = self.browser.source.text()
        parts = [part['name'] for part in (self.remote or {}).get('parts') or []]
        if self.remote is not None and len(parts) > 1:     # a server sharing several: the one chosen, or how many
            from cutemusic.sharing import chosen_parts
            chosen = [name for name in chosen_parts(self.remote.get('id')) if name in parts] or parts
            shown += f' - {chosen[0]}' if len(chosen) == 1 else f' - {len(chosen)} libraries'
        self.setWindowTitle(shown + (f' — following {following}' if following else '') + f' — {APP_NAME}')

    def _show_following(self, name):
        """Following another player (name), or no more (''): said in the bar and the title."""
        self._show_library_title()
        self._show_now_playing(*getattr(self, '_now_playing_shown', (None, False)))

    # Where it was left: the queue, the track playing and the point in it (~/.ag-cute-music/queue.json)

    @property
    def _queue_path(self):
        return os.path.join(util.CONFIG_DIR, 'queue.json')

    def _save_queue(self):
        self._saved_at = time.monotonic()
        self.positions.save()
        state = self.queue.state() if self.queue.current is not None else {}
        if state:
            state['seconds'] = self._position_seconds
        temporary = self._queue_path + '.tmp'
        try:
            with open(temporary, 'w', encoding='utf-8') as f:
                json.dump(state, f)
            os.replace(temporary, self._queue_path)
        except OSError as e:
            log.warning(f'[queue] cannot save {self._queue_path}: {e}')

    def _resume(self, play=False):
        """At start (and switching queues): the queue as it was, at the track and the point it was left, paused
        (Space plays on) unless play. False when there is none."""
        try:
            with open(self._queue_path, encoding='utf-8') as f:
                state = json.load(f)
        except (OSError, ValueError):
            return False
        if not isinstance(state, dict) or not self.queue.restore(state):
            return False
        track = self.queue.current
        streamed = bool(track.get('stream')) and not os.path.exists(track.path)
        if not os.path.exists(track.path) and not streamed:
            self.queue.set([], -1)
            return False
        seconds = float(state.get('seconds') or 0)
        self.queue.shuffle = self.shuffle_action.isChecked()
        self.queue.repeat = self.repeat_action.isChecked()
        self._update_track(track)
        self._position_seconds = seconds
        self._reveal = track        # shown in the library once it is there (the scan may still be going)
        self._reveal_track()
        if self.player.remote_output and not play:      # a Sonos room: not touched, maybe playing this already
            self.player.hold_file(track.path, seconds)
        elif streamed and not play:     # a podcast: nothing fetched until Play (_play_current starts it there)
            self._start_at = (track.path, seconds, False)
        else:
            self.player.play_file(track.path, seconds, paused=not play)
        self._prepare_next()
        self._position(seconds, track.get('duration') or 0)
        log.info(f'[queue] resumed at {track.path}, {seconds:.0f} s')
        return True

    # Files from the command line (and the desktop: Exec=ag-cute-music %F)

    def open_paths(self, paths):
        tracks = []
        for path in paths:
            path = os.path.abspath(os.path.expanduser(path))
            if os.path.isdir(path):
                for directory, folders, names in os.walk(path):
                    folders.sort()
                    tracks += [read_track(os.path.join(directory, name), path) for name in sorted(names)
                               if os.path.splitext(name)[1].lower() in AUDIO_EXTENSIONS]
            elif os.path.splitext(path)[1].lower() in AUDIO_EXTENSIONS:
                tracks.append(read_track(path, os.path.dirname(path)))
        if tracks:
            self.play_tracks(tracks, 0)

    def closeEvent(self, event):
        if self.recorder.recording:
            self._stop_recording()
        if self.recorder.streaming:         # AG Podcast Streaming gone with us (its choice kept for the next start)
            from cutemusic import control
            self.recorder.stop_streaming()
            control.set_streaming(False)
        for mic in self._mics():
            mic.stop()
        self.call_audio.stop()
        if getattr(self, '_feed_receiver', None) is not None:       # (the Feed's input closed)
            self._feed_receiver.stop()
        self._music_source('')          # an app's tap removed: its sound back on its own output
        self._stop_link()           # Blink no longer lists the mixer
        if self._sylk_visible:      # hidden again: listed only while we run and Sylk Desktop does
            from cutemusic import control
            control.set_mixer_visible(False)
            self._sylk_visible = False
        from cutemusic import control as _control      # (Linux: off the session bus)
        _control.stop_bus()
        if self._blink_listener is not None:        # CoreAudio calls no one gone
            self._blink_listener.remove()
            self._blink_listener = None
        settings = util.settings()
        if self.full_screen:        # kept as it was before full screen
            maximized, state, geometry = self._full_screen_from
            settings.setValue('window/geometry', geometry)
            settings.setValue('window/splitter', state)
        else:
            settings.setValue('window/geometry', self.saveGeometry())
            settings.setValue('window/splitter', self.splitter.saveState())
        self._save_queue()
        self.player.quit()
        self.scanner.stop()
        self.negative_scanner.stop()
        self.negatives.detach()     # the worker goes on making them (negatives.py)
        self.library_server.stop()
        self.web.stop()
        self.discovery.stop()
        self.auto_follow.stop()
        if self.room_watch is not None:
            self.room_watch.quit()      # (a Sonos room nobody else controls: stopped)
            self.room_watch.stop()
        self.mirror.stop(quiet=True)
        self.player_discovery.stop()
        self.player_sync.stop()
        if self.mpris is not None:
            self.mpris.close()
        docked = self.dock.isVisible()
        self.dock.hide()
        settings.setValue('window/docked', docked)
        super().closeEvent(event)
        # quit-on-last-window-closed only counts a visible window being closed: docked, the main window was
        # hidden and the dock just hidden above, so the event loop would go on with nothing on the screen
        QApplication.quit()


def _html(text):
    import html
    return html.escape(text or '', quote=False)     # (no &#x27;: a label's rich text shows it as typed)
