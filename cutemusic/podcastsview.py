"""The Podcasts tab: the shows subscribed to (those starred first), each opening onto its episodes (the newest first, by year
when they are of several: the newest year open; in bold those
come out since it was subscribed to, dimmed those played); or, after a search, the shows and the episodes found (podcasts.py). The field takes words, or a link: Spotify's,
Apple Podcasts' or a feed's address. With a show selected it looks in that show's episodes instead, as it is typed (All
podcasts: everywhere again). A double click plays an episode, as a song in the Library. Find on my LAN...: the shows
that other devices share, to pick from (LanPodcastsDialog)."""

import os
import re
import threading
import time
import unicodedata

from PyQt6.QtCore import Qt, QTimer, QUrl, pyqtSignal
from PyQt6.QtGui import QAction, QDesktopServices, QFont, QKeySequence
from PyQt6.QtWidgets import (QAbstractItemView, QApplication, QCheckBox, QDialog, QHBoxLayout, QLabel, QLineEdit, QMenu, QPushButton,
                             QSizePolicy, QTreeWidget, QTreeWidgetItem, QVBoxLayout, QWidget)

from cutemusic import util
from cutemusic.browser import _duration, _rows_seen, collapse_button
from cutemusic.library import Track
from cutemusic.podcasts import OnlySpotify, find_link, is_link, read_feed, search, show_folder
from cutemusic.style import make_segmented
from cutemusic.util import log


__all__ = ['PodcastsView']


SHOW = Qt.ItemDataRole.UserRole             # a show's item: the show
TRACK = Qt.ItemDataRole.UserRole + 1        # an episode's item: its Track
YEAR = Qt.ItemDataRole.UserRole + 2         # a year's item, in a show: the year (0: its episodes have no date)


def _date(stamp):
    return time.strftime('%d %b %Y', time.localtime(stamp)) if stamp else ''


def _by_year(episodes):
    """[(year, its episodes)], the newest first; those without a date last (0)."""
    years = {}
    for episode in episodes:
        stamp = episode.get('published')
        years.setdefault(time.localtime(stamp).tm_year if stamp else 0, []).append(episode)
    return sorted(years.items(), reverse=True)


def _plain(text):
    """As words are looked for: no capitals, no accents."""
    text = (text or '').casefold()
    return text if text.isascii() else ''.join(c for c in unicodedata.normalize('NFKD', text) if not unicodedata.combining(c))


def _tip(*lines):
    """A tooltip of plain lines: what a feed says is never taken for HTML."""
    import html
    return '<p>' + '<br>'.join(html.escape(line).replace('\n', '<br>') for line in lines if line) + '</p>'


class PodcastsView(QWidget):
    """play(tracks, index), play_now(tracks), queue(tracks, next up) as the Library's; selected(track, captions)."""

    play = pyqtSignal(list, int)
    play_now = pyqtSignal(list)
    queue = pyqtSignal(list, bool)
    selected = pyqtSignal(object, list)
    transcribe = pyqtSignal(list)           # (episodes): their speech as synced lyrics, as the Library's

    def __init__(self, podcasts, positions=None, parent=None):
        super().__init__(parent)
        self.podcasts = podcasts
        self.positions = positions          # (where an episode was left: "left at 23:41")
        self.found = None                   # what was searched for: {title, shows, episodes}; None: the shows subscribed to
        self._previews = {}                 # {feed: (show, episodes)}: shows read without being subscribed to
        self._years = {}                    # {feed: the years open}, of the shows opened since the start
        self._scope = None                  # the show the field looks in, while there are words in it; None: everywhere
        self._everywhere = False            # All podcasts: the show selected left aside, till another is
        self._words = []                    # what is looked for in _scope
        self._plain = {}                    # {an episode's path: its title and notes, _plain}
        self._reading = set()
        self._asked = 0                     # the last search: an older one's answer is dropped
        self.discovery = None               # the players on the LAN (sync.PlayerDiscovery), set by the window
        self.share_action = None            # its Share my podcasts on the LAN
        self._lan_dialog = None
        self._spotify = None                # the page of what only Spotify has (the status line's link)
        layout = QVBoxLayout(self)
        layout.setContentsMargins(6, 6, 0, 6)
        top = QHBoxLayout()
        self.back = QPushButton('‹ My shows')
        self.back.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.back.clicked.connect(self.show_mine)
        self.back.hide()
        top.addWidget(self.back)
        self.field = QLineEdit()
        self.field.setPlaceholderText('Search podcasts, or paste a Spotify link')
        self.field.setClearButtonEnabled(True)
        self.field.setFocusPolicy(Qt.FocusPolicy.ClickFocus)
        self.field.setProperty('space_plays_when_empty', True)      # (as the Library's search field)
        self.field.returnPressed.connect(self._search)
        self.field.textChanged.connect(self._typed)
        self._typing = QTimer(self, singleShot=True, interval=150)
        self._typing.timeout.connect(self._look_inside)
        top.addWidget(self.field, 1)
        self.everywhere = QPushButton('All podcasts')
        self.everywhere.setToolTip('Search for podcasts again, not in the one selected')
        self.everywhere.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.everywhere.clicked.connect(self._search_everywhere)
        self.everywhere.hide()
        top.addWidget(self.everywhere)
        self.collapse = collapse_button(self.collapse_all)
        top.addWidget(self.collapse)
        layout.addLayout(top)
        self.tree = QTreeWidget()
        self.tree.setHeaderLabels(['Name', 'Duration', 'Date'])
        self.tree.setUniformRowHeights(True)
        self.tree.setTextElideMode(Qt.TextElideMode.ElideRight)
        self.tree.setSelectionMode(QAbstractItemView.SelectionMode.ExtendedSelection)
        header = self.tree.header()
        header.setStretchLastSection(False)
        header.setSectionResizeMode(0, header.ResizeMode.Stretch)
        header.setSectionResizeMode(1, header.ResizeMode.ResizeToContents)
        header.setSectionResizeMode(2, header.ResizeMode.ResizeToContents)
        self.tree.setContextMenuPolicy(Qt.ContextMenuPolicy.CustomContextMenu)
        self.tree.customContextMenuRequested.connect(self._context_menu)
        self.tree.itemExpanded.connect(self._expanded)
        self.tree.itemCollapsed.connect(self._collapsed)
        self.tree.itemActivated.connect(self._activated)
        self.tree.itemSelectionChanged.connect(self._selection_changed)
        self.tree.currentItemChanged.connect(self._current_changed)
        play = QAction('Play', self.tree)
        play.setShortcuts([QKeySequence(Qt.Key.Key_Return), QKeySequence(Qt.Key.Key_Enter)])
        play.setShortcutContext(Qt.ShortcutContext.WidgetShortcut)
        play.triggered.connect(lambda: self._activated(self.tree.currentItem(), keyboard=True))
        self.tree.addAction(play)
        layout.addWidget(self.tree, 1)
        actions = QHBoxLayout()
        actions.setSpacing(0)
        self.play_button, self.next_button, self.add_button = QPushButton('Play'), QPushButton('Play next'), QPushButton('Add to queue')
        for button, slot in ((self.play_button, lambda: self.play_now.emit(self._selected())),
                             (self.next_button, lambda: self.queue.emit(self._selected(), True)),
                             (self.add_button, lambda: self.queue.emit(self._selected(), False))):
            button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
            button.clicked.connect(lambda checked, slot=slot: self._selected() and slot())
            actions.addWidget(button)
        make_segmented('podcast-actions', self.play_button, self.next_button, self.add_button)
        actions.addStretch(1)
        self.star_button = QPushButton('☆')
        self.star_button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.star_button.setFixedWidth(34)
        self.star_button.clicked.connect(lambda: self._shown_show() and self._star(self._shown_show()['feed']))
        actions.addWidget(self.star_button)
        actions.addSpacing(6)
        self.subscribe_button = QPushButton('Subscribe')
        self.subscribe_button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.subscribe_button.clicked.connect(lambda: self._shown_show() and self._subscribe(self._shown_show()))
        actions.addWidget(self.subscribe_button)
        layout.addLayout(actions)
        line = QHBoxLayout()
        self.status = QLabel()
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setStyleSheet('color: palette(mid)')
        self.status.setSizePolicy(QSizePolicy.Policy.Ignored, QSizePolicy.Policy.Preferred)
        line.addWidget(self.status, 1)
        self.spotify_button = QPushButton('Open in Spotify')
        self.spotify_button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.spotify_button.clicked.connect(lambda: self._spotify and QDesktopServices.openUrl(QUrl(self._spotify)))
        self.spotify_button.hide()
        line.addWidget(self.spotify_button)
        self.lan_button = QPushButton('Find on my LAN...')
        self.lan_button.setToolTip('The podcasts your other devices share: pick those to subscribe to here')
        self.lan_button.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.lan_button.clicked.connect(self.find_on_lan)
        line.addWidget(self.lan_button)
        layout.addLayout(line)
        podcasts.changed.connect(self.refresh)
        self.refresh()

    # What is shown

    def refresh(self):
        """The tree again: the shows open, the selection and the place scrolled to kept."""
        opened, picked, scrolled = set(), self._picked(), self.tree.verticalScrollBar().value()
        for item in self._items():
            if item.isExpanded() and item.data(0, SHOW) is not None:
                opened.add(item.data(0, SHOW)['feed'])
        self.tree.blockSignals(True)
        self.tree.clear()
        if self._scope is not None:     # (looked in: it alone)
            self._add_show(self.tree, self._scope, {self._scope['feed']})
        elif self.found is None:
            for show in sorted(self.podcasts.shows, key=lambda show: (not show.get('starred'), show['title'].casefold())):
                self._add_show(self.tree, show, opened)
        else:
            for title, rows, add in (('Shows', self.found['shows'], lambda parent, show: self._add_show(parent, show, opened)),
                                     ('Episodes', self.found['episodes'], lambda parent, track: self._add_episode(parent, track, True))):
                if rows:
                    section = QTreeWidgetItem(self.tree, [title])
                    font = QFont(self.tree.font())
                    font.setBold(True)
                    section.setFont(0, font)
                    section.setFlags(Qt.ItemFlag.ItemIsEnabled)
                    section.setExpanded(True)
                    for row in rows:
                        add(section, row)
        first, picked = (picked or [None])[0], set(picked)
        for item in self._items():
            if self._identity(item) in picked:      # (once: an episode found may be under its show too)
                picked.discard(self._identity(item))
                item.setSelected(True)
                if self._identity(item) == first:
                    self.tree.setCurrentItem(item, 0, self.tree.selectionModel().SelectionFlag.NoUpdate)
        self.tree.blockSignals(False)
        self.tree.verticalScrollBar().setValue(scrolled)
        self._fit_columns()
        self.back.setVisible(self.found is not None)
        self.lan_button.setVisible(self.found is None)
        self._selection_changed()
        if self._scope is not None:
            known = self._known_episodes(self._scope['feed'])
            if known is not None:
                self.say(f'{len(self._matching(known))} of {len(known)} episodes of {self._scope["title"]}')
        elif self.found is None:
            count = len(self.podcasts.shows)
            new = sum(self.podcasts.is_new(episode) for show in self.podcasts.shows
                      for episode in self.podcasts.episodes(show['feed']))
            self.say(f'{count} show' + ('s' if count != 1 else '') + (f', {new} new episode' + ('s' if new != 1 else '') if new else '') if count else
                      'No shows yet: search for one above')

    def say(self, text, spotify=None):
        self.status.setText(text)
        self.status.setToolTip(_tip(text))
        self._spotify = spotify
        self.spotify_button.setVisible(spotify is not None)

    def find_on_lan(self):
        if self._lan_dialog is None:
            self._lan_dialog = LanPodcastsDialog(self.podcasts, self.discovery, self.share_action, self.window())
        self._lan_dialog.show()
        self._lan_dialog.raise_()
        self._lan_dialog.activateWindow()

    def _items(self):
        items, found = [self.tree.invisibleRootItem()], []
        while items:
            item = items.pop(0)
            children = [item.child(index) for index in range(item.childCount())]
            found += children
            items += children
        return found

    @staticmethod
    def _identity(item):
        if item.data(0, TRACK) is not None:
            return item.data(0, TRACK).path
        if item.data(0, YEAR) is not None:
            return item.parent().data(0, SHOW)['feed'], item.data(0, YEAR)
        return item.data(0, SHOW)['feed'] if item.data(0, SHOW) is not None else item.text(0)

    def _picked(self):
        current = self.tree.currentItem()
        picked = [self._identity(current)] if current is not None and current.isSelected() else []
        return picked + [self._identity(item) for item in self.tree.selectedItems()]

    def _add_show(self, parent, show, opened):
        episodes = self._known_episodes(show['feed'])
        item = QTreeWidgetItem(parent, [('★ ' if self.podcasts.is_starred(show['feed']) else '') + show['title'] + (f' – {show["author"]}' if self.found is not None and show.get('author') else ''),
                                        '', _date(episodes[0].get('published')) if episodes else ''])
        item.setData(0, SHOW, show)
        item.setToolTip(0, _tip(show['title'], show.get('author'), (show.get('description') or '')[:600]))
        item.setChildIndicatorPolicy(QTreeWidgetItem.ChildIndicatorPolicy.ShowIndicator)
        if show['feed'] in opened:      # (its episodes' items made only when it is open: a show may have thousands)
            self._fill(item)
            item.setExpanded(True)
        return item

    def _known_episodes(self, feed):
        """The episodes of a show subscribed to, or read since the start; None: not read."""
        if self.podcasts.show(feed) is not None:
            return self.podcasts.episodes(feed)
        return self._previews[feed][1] if feed in self._previews else None

    def _fill(self, item):
        item.takeChildren()
        episodes = self._known_episodes(item.data(0, SHOW)['feed'])
        if episodes is None:
            QTreeWidgetItem(item, ['Reading...']).setFlags(Qt.ItemFlag.NoItemFlags)
            self._read(item.data(0, SHOW))
            return
        looking = self._scope is not None
        episodes = self._matching(episodes)
        if looking and not episodes:
            QTreeWidgetItem(item, ['No episode with these words: Enter searches all podcasts']).setFlags(Qt.ItemFlag.NoItemFlags)
            return
        years = _by_year(episodes)
        if len(years) < 2:
            for episode in episodes:
                self._add_episode(item, episode)
            return
        opened = dict(years) if looking else self._years.setdefault(item.data(0, SHOW)['feed'], {years[0][0]})
        for year, its in years:
            row = QTreeWidgetItem(item, [f'{year or "No date"}  ({len(its)})'])
            row.setData(0, YEAR, year)
            row.setChildIndicatorPolicy(QTreeWidgetItem.ChildIndicatorPolicy.ShowIndicator)
            if any(self.podcasts.is_new(episode) for episode in its):
                font = QFont(self.tree.font())
                font.setBold(True)
                row.setFont(0, font)
            if year in opened:
                self._fill_year(row, its)
                row.setExpanded(True)

    def _fill_year(self, item, episodes=None):
        if episodes is None:
            episodes = self._of_year(item)
        for episode in episodes:
            self._add_episode(item, episode)

    def _of_year(self, item):
        """The episodes of a year's item."""
        return dict(_by_year(self._matching(self._known_episodes(item.parent().data(0, SHOW)['feed']) or []))).get(item.data(0, YEAR), [])

    def _add_episode(self, parent, track, with_show=False):
        left = self.positions.get(track) if self.positions is not None else 0
        item = QTreeWidgetItem(parent, [track.display_title + (f' – {track["album"]}' if with_show else '')
                                        + (f'  ·  left at {_duration(left)}' if left else ''),
                                        _duration(track['duration']) if track.get('duration') else '', _date(track.get('published'))])
        item.setData(0, TRACK, track)
        item.setToolTip(0, _tip(track.display_title, (track.get('description') or '')[:900]))
        item.setTextAlignment(1, Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)
        if self.podcasts.is_played(track):
            dim = self.palette().color(self.palette().ColorRole.PlaceholderText)
            for column in range(3):
                item.setForeground(column, dim)
        elif self.podcasts.is_new(track):
            font = QFont(self.tree.font())
            font.setBold(True)
            item.setFont(0, font)

    def show_mine(self):
        self._asked += 1
        self.found = None
        self._leave_scope()
        self.field.clear()
        self._typing.stop()
        self.refresh()

    def show_track(self, track):
        """The episode selected in its show, in the shows subscribed to; False when it is not there."""
        if self.podcasts.show(track.get('podcast')) is None:
            return False
        if self.found is not None or self._scope is not None:
            self.show_mine()
        return self._select(track['podcast'], track.path)

    def _select(self, feed, path=None):
        for item in self._items():
            show = item.data(0, SHOW)
            if show is None or show['feed'] != feed:
                continue
            item.setExpanded(True)
            target = item if path is None else None
            parents = [item]
            if path is not None and item.childCount() and item.child(0).data(0, YEAR) is not None:
                year = next((year for year, its in _by_year(self._known_episodes(feed) or []) if any(track.path == path for track in its)), None)
                parents = [item.child(index) for index in range(item.childCount()) if item.child(index).data(0, YEAR) == year]
            for parent in parents if path is not None else ():
                parent.setExpanded(True)
                target = next((parent.child(index) for index in range(parent.childCount())
                               if parent.child(index).data(0, TRACK) is not None and parent.child(index).data(0, TRACK).path == path), None)
            if target is None:
                return False
            self.tree.clearSelection()
            self.tree.setCurrentItem(target)
            self.tree.scrollToItem(target, QAbstractItemView.ScrollHint.PositionAtCenter)
            return True
        return False

    # Searching and reading

    def _search(self):
        text = self.field.text().strip()
        if not text:
            self.show_mine()
            return
        if self._looks_in() is not None and not is_link(text):      # (looked for as typed: on to what was found)
            self._typing.stop()
            self._look_inside()
            first = next((item for item in self._items() if item.data(0, TRACK) is not None), None)
            if first is not None:
                self.tree.setCurrentItem(first)
                self.tree.setFocus()
                return
            if self._known_episodes(self._scope['feed']) is None:       # (its feed being read)
                return
            self._everywhere = True     # (none there)
        self._leave_scope()
        self._asked += 1
        asked, link = self._asked, is_link(text)
        self.say('Looking it up...' if link else f'Searching for {text}...')

        def look():
            result = error = None
            try:
                result = find_link(text) if link else search(text)
            except Exception as e:      # (the network, a page or a feed not as expected: said, never a crash)
                error = e
                log.info(f'[podcasts] {text}: {e!r}')
            util.call_in_gui_thread(self._answered, asked, text, link, result, error)
        threading.Thread(target=look, name='podcast search', daemon=True).start()

    # In the show selected

    def _looks_in(self):
        """The show the field looks in: the one being looked in, else the one selected; None: everywhere."""
        return self._scope or (None if self._everywhere else self._shown_show())

    def _typed(self):
        if self._looks_in() is not None:
            self._typing.start()

    def _look_inside(self):
        text = self.field.text().strip()
        show = self._looks_in()
        if show is None:
            return
        if not text or is_link(text):       # (a link: Enter looks it up)
            if self._scope is not None:
                self._leave_scope()
                self.refresh()
                self._select(show['feed'])
            return
        self._scope, self._words = show, _plain(text).split()
        self.refresh()

    def _leave_scope(self):
        self._typing.stop()
        self._scope, self._words = None, []

    def _matching(self, episodes):
        """Those with all the words looked for, in their title or their notes."""
        if self._scope is None:
            return episodes
        found = []
        for episode in episodes:
            text = self._plain.get(episode.path)
            if text is None:
                text = self._plain[episode.path] = _plain(f'{episode.display_title}\n{episode.get("description") or ""}')
            if all(word in text for word in self._words):
                found.append(episode)
        return found

    def _search_everywhere(self):
        text = self.field.text().strip()
        self._everywhere = True
        self._leave_scope()
        if text:
            self._search()
        else:
            self.refresh()
        self._scope_shown()
        self.field.setFocus()

    def _scope_shown(self):
        show = self._looks_in()
        title = show['title'] if show is not None else ''
        self.field.setPlaceholderText(f'Search in {title if len(title) <= 40 else title[:39] + "…"}' if show is not None else
                                      'Search podcasts, or paste a Spotify link')
        self.everywhere.setVisible(show is not None)

    def _answered(self, asked, text, link, result, error):
        if asked != self._asked:
            return
        if error is not None:
            self.say(str(error) if isinstance(error, OnlySpotify) else f'Not found: {error}',
                      error.link if isinstance(error, OnlySpotify) else None)
            return
        if not link:
            shows, episodes = result
            self.found = dict(shows=shows, episodes=episodes)
            self.refresh()
            self.tree.scrollToTop()
            self.say(f'Found: shows {len(shows)}, episodes {len(episodes)}' if shows or episodes else f'Nothing found for {text}')
            return
        show, episodes, episode = result
        self._previews[show['feed']] = (show, episodes)
        self.found = dict(shows=[show], episodes=[])
        self.refresh()
        self._select(show['feed'], episode.path if episode is not None else None)
        self.say(f'{episode["title"]}: found in the feed of {show["title"]}' if episode is not None else
                  f'{show["title"]}: {len(episodes)} episodes')

    def _read(self, show, then=None):
        """The feed of a show not subscribed to, read in a thread; then() after, when it was."""
        feed = show['feed']
        if feed in self._reading and then is None:
            return
        self._reading.add(feed)

        def read():
            result = error = None
            try:
                result = read_feed(feed)
            except Exception as e:
                error = e
                log.info(f'[podcasts] {feed}: {e!r}')
            util.call_in_gui_thread(self._was_read, show, result, error, then)
        threading.Thread(target=read, name='podcast feed', daemon=True).start()

    def _was_read(self, show, result, error, then):
        self._reading.discard(show['feed'])
        if error is not None:
            self.say(f'Cannot read {show["title"]}: {error}')
            for item in self._items():      # closed: opened again, read again
                if item.data(0, SHOW) is not None and item.data(0, SHOW)['feed'] == show['feed']:
                    item.takeChildren()
                    item.setExpanded(False)
            return
        self._previews[show['feed']] = result
        self.refresh()
        if then is not None:
            then()

    def _subscribe(self, show):
        feed = show['feed']
        if self.podcasts.show(feed) is not None:
            self.podcasts.unsubscribe(feed)
            return
        if feed not in self._previews:
            self.say(f'Reading {show["title"]}...')
            self._read(show, lambda: self._subscribe(show))
            return
        self.podcasts.subscribe(*self._previews[feed])
        self.say(f'Subscribed to {show["title"]}')

    def _star(self, feed):
        self.podcasts.set_starred(feed, not self.podcasts.is_starred(feed))

    # The selection and its actions

    def _selected(self):
        """The episodes selected; a show's: none (its thousand episodes are not queued by one click)."""
        tracks = {}
        for item in self.tree.selectedItems():
            if item.data(0, TRACK) is not None:
                tracks.setdefault(item.data(0, TRACK).path, item.data(0, TRACK))
        return list(tracks.values())

    def _shown_show(self):
        """The show selected, or that of the episode selected."""
        item = self.tree.currentItem()
        if item is None:
            return None
        if item.data(0, SHOW) is not None:
            return item.data(0, SHOW)
        track, parent = item.data(0, TRACK), item.parent()
        while parent is not None and parent.data(0, SHOW) is None:      # (its year)
            parent = parent.parent()
        if parent is not None:
            return parent.data(0, SHOW)
        if track is None:
            return None
        return dict(feed=track['podcast'], title=track['album'], author='', image=track.get('image'), description='')

    def _selection_changed(self):
        for button in (self.play_button, self.next_button, self.add_button):
            button.setEnabled(bool(self._selected()))
        show = self._shown_show()
        self.subscribe_button.setEnabled(show is not None)
        starred = show is not None and self.podcasts.is_starred(show['feed'])
        self.star_button.setEnabled(show is not None and self.podcasts.show(show['feed']) is not None)
        self.star_button.setText('★' if starred else '☆')
        self.star_button.setToolTip('Remove the star' if starred else 'Star: this show on top of the list')
        self._scope_shown()
        self.subscribe_button.setText('Unsubscribe' if show is not None and self.podcasts.show(show['feed']) else 'Subscribe')

    def _current_changed(self, item, previous):
        if item is not None:
            self._everywhere = False
        self._selection_changed()
        track = item.data(0, TRACK) if item is not None else None
        show = item.data(0, SHOW) if item is not None else None
        if track is not None:
            self.selected.emit(track, [])
        elif show is not None:          # a show: its own picture, its name and author
            self.selected.emit(Track(path=os.path.join(show_folder(show['feed']), 'show'), podcast=show['feed'],
                                     title=show['title'], image=show.get('image') or ''), [show['title'], show.get('author') or ''])

    def _expanded(self, item):
        if item.data(0, SHOW) is not None and not item.childCount():
            self._fill(item)
        elif item.data(0, YEAR) is not None:
            if self._scope is None:
                self._years.setdefault(item.parent().data(0, SHOW)['feed'], set()).add(item.data(0, YEAR))
            if not item.childCount():
                self._fill_year(item)
        self._fit_columns()

    def _collapsed(self, item):
        if item.data(0, YEAR) is not None and self._scope is None:
            self._years.get(item.parent().data(0, SHOW)['feed'], set()).discard(item.data(0, YEAR))
        self._fit_columns()

    def _fit_columns(self):
        """Duration: only while an episode is to be seen (all the shows closed: their names have its room); the button
        that closes them all: only while one is open."""
        root = self.tree.invisibleRootItem()
        self.tree.setColumnHidden(1, not any(item.data(0, TRACK) is not None for item in _rows_seen(root)))
        self.collapse.setEnabled(any(item.data(0, SHOW) is not None and item.isExpanded() for item in _rows_seen(root)))

    def collapse_all(self):
        """Every show closed (a search's two sections left open)."""
        for item in list(_rows_seen(self.tree.invisibleRootItem())):
            if item.data(0, SHOW) is not None:
                item.setExpanded(False)

    def _activated(self, item, keyboard=False):
        if item is None:
            return
        if item.data(0, TRACK) is not None:
            self.play_now.emit([item.data(0, TRACK)])
        elif keyboard:
            item.setExpanded(not item.isExpanded())

    def _context_menu(self, position):
        item = self.tree.itemAt(position)
        menu = QMenu(self)
        tracks, show = self._selected(), self._shown_show() if item is not None else None
        if item is not None and tracks:
            menu.addAction('Play (replaces the queue)', lambda: self.play.emit(tracks, 0))
            menu.addAction('Play next', lambda: self.queue.emit(tracks, True))
            menu.addAction('Add to queue', lambda: self.queue.emit(tracks, False))
            menu.addSeparator()
            menu.addAction('Transcribe (subtitles)...', lambda: self.transcribe.emit(tracks))
            menu.addAction('Mark as played', lambda: self.podcasts.set_played(tracks, True))
            menu.addAction('Mark as not played', lambda: self.podcasts.set_played(tracks, False))
            menu.addSeparator()
        if show is not None:
            subscribed = self.podcasts.show(show['feed']) is not None
            if subscribed and not tracks and item.data(0, YEAR) is not None:
                its = self._of_year(item)
                menu.addAction(f'Mark {item.data(0, YEAR) or "those without a date"} as played', lambda: self.podcasts.set_played(its, True))
            elif subscribed and not tracks:
                menu.addAction('Mark all as played', lambda: self.podcasts.set_played(self.podcasts.episodes(show['feed']), True))
            if subscribed:
                menu.addAction('Remove the star' if self.podcasts.is_starred(show['feed']) else 'Star (on top of the list)',
                               lambda: self._star(show['feed']))
            menu.addAction('Unsubscribe' if subscribed else 'Subscribe', lambda: self._subscribe(show))
            menu.addAction("Copy the feed's address", lambda: QApplication.clipboard().setText(show['feed']))
            menu.addSeparator()
        menu.addAction('Find on my LAN...', self.find_on_lan)
        menu.addAction('Look for new episodes', self.podcasts.refresh).setEnabled(bool(self.podcasts.shows))
        menu.exec(self.tree.viewport().mapToGlobal(position))


# Those of the other devices

LOOK = 4000         # ms between two looks at the devices, while the window is open (one may start sharing meanwhile)


def _same_feed(feed):
    """A feed's address to compare: the same one with http or https, or a slash at its end."""
    return re.sub(r'^https?://', '', feed.strip(), flags=re.IGNORECASE).rstrip('/')


class LanPodcastsDialog(QDialog):
    """The shows the other devices on the LAN share (sync.remote_podcasts), device by device, each with a box: those ticked
    are subscribed to here, once; nothing is kept in step afterwards. Each device is asked on its own: one that does
    not answer holds nobody up."""

    def __init__(self, podcasts, discovery, share_action=None, parent=None):
        super().__init__(parent)
        self.podcasts, self.discovery = podcasts, discovery
        self.shared = {}            # {dev: its shows; None: it does not share them; False: it does not answer}
        self.ticked = set()         # (the feeds)
        self._asking = set()        # the devices being asked
        self._subscribing = None    # {left, done, failed} while the shows ticked are read
        self._said = ''             # how the last subscribing went, till another box is ticked
        self._shown = None
        self.setWindowTitle('Podcasts on my LAN')
        self.resize(480, 460)
        layout = QVBoxLayout(self)
        self.tree = QTreeWidget()
        self.tree.setHeaderHidden(True)
        self.tree.setColumnCount(2)
        self.tree.setUniformRowHeights(True)
        header = self.tree.header()
        header.setStretchLastSection(False)
        header.setSectionResizeMode(0, header.ResizeMode.Stretch)
        header.setSectionResizeMode(1, header.ResizeMode.ResizeToContents)
        self.tree.itemChanged.connect(self._item_changed)
        layout.addWidget(self.tree, 1)
        self.status = QLabel()
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setWordWrap(True)
        layout.addWidget(self.status)
        self.share_box = QCheckBox('Share my podcasts on the LAN')
        self.share_box.setToolTip(_tip('Your other devices can see which shows you are subscribed to here, while this app is open. '
                                       'Anyone else on this network with AG CuteMusic can too, private feed addresses included.'))
        if share_action is not None:        # (the same switch as the Play menu's)
            self.share_box.setChecked(share_action.isChecked())
            self.share_box.toggled.connect(share_action.setChecked)
            share_action.toggled.connect(self.share_box.setChecked)
        else:
            self.share_box.hide()
        layout.addWidget(self.share_box)
        row = QHBoxLayout()
        self.all_button = QPushButton('Select all')
        self.all_button.clicked.connect(self._select_all)
        row.addWidget(self.all_button)
        row.addStretch(1)
        close = QPushButton('Close')
        close.clicked.connect(self.close)
        row.addWidget(close)
        self.subscribe_button = QPushButton('Subscribe')
        self.subscribe_button.clicked.connect(self._subscribe)
        row.addWidget(self.subscribe_button)
        for button in (self.all_button, close, self.subscribe_button):
            button.setAutoDefault(False)
        layout.addLayout(row)
        self.timer = QTimer(self, interval=LOOK)
        self.timer.timeout.connect(self._look)
        podcasts.changed.connect(self.refresh)
        if discovery is not None:
            discovery.changed.connect(lambda players: self.isVisible() and self._look())

    def showEvent(self, event):
        super().showEvent(event)
        self._said = ''
        self.refresh()
        self._look()
        self.timer.start()

    def hideEvent(self, event):
        self.timer.stop()
        super().hideEvent(event)

    def _players(self):
        players = {entry['dev']: entry for entry in self.discovery.players.values()} if self.discovery is not None else {}
        return sorted(players.values(), key=lambda entry: entry['name'].casefold())

    def _look(self):
        """Each device asked what it shares, in a thread of its own."""
        from cutemusic.sync import remote_podcasts
        for entry in self._players():
            if entry['dev'] in self._asking:
                continue
            self._asking.add(entry['dev'])

            def ask(entry=entry):
                try:
                    shows = remote_podcasts(entry['address'])
                except Exception as e:
                    shows = False
                    if entry['dev'] not in self.shared or self.shared[entry['dev']] is None:        # (told once)
                        log.info(f'[podcasts] {entry["name"]} at {entry["address"]} not answering: {e}')
                util.call_in_gui_thread(self._answered, entry, shows)
            threading.Thread(target=ask, name='podcasts on the LAN', daemon=True).start()
        self.refresh()

    def _answered(self, entry, shows):
        self._asking.discard(entry['dev'])
        if shows and not self.shared.get(entry['dev']):
            log.info(f'[podcasts] {entry["name"]} shares {len(shows)}')
        if shows is not False or not isinstance(self.shared.get(entry['dev']), list):
            self.shared[entry['dev']] = shows       # (a phone gone to sleep meanwhile: its list as it was)
        self.refresh()

    def _mine(self):
        return {_same_feed(show['feed']) for show in self.podcasts.shows}

    def _listed(self):
        """[(device, its shows)] of those that share theirs."""
        return [(entry, self.shared[entry['dev']]) for entry in self._players()
                if isinstance(self.shared.get(entry['dev']), list)]

    def _offered(self):
        """{feed: show} of those not subscribed to here, each once (two devices may share the same)."""
        mine, offered = self._mine(), {}
        for _, shows in self._listed():
            for show in shows:
                if _same_feed(show['feed']) not in mine:
                    offered.setdefault(_same_feed(show['feed']), show)
        return offered

    def refresh(self):
        if not self.isVisible() and self._subscribing is None:
            return
        mine, listed, offered = self._mine(), self._listed(), self._offered()
        self.ticked &= set(offered)
        shown = [(entry['dev'], entry['name'], [(show['feed'], show['title'], show['author'], _same_feed(show['feed']) in mine)
                                                for show in shows]) for entry, shows in listed]
        if shown != self._shown:        # (looked at every few seconds: made again only when something changed)
            self._shown = shown
            closed = {item.data(0, SHOW) for item in self._devices() if not item.isExpanded()}
            scrolled = self.tree.verticalScrollBar().value()
            self.tree.blockSignals(True)
            self.tree.clear()
            for (entry, shows) in listed:
                device = QTreeWidgetItem(self.tree, [f'{entry["name"]}: {len(shows)} podcast' + ('s' if len(shows) != 1 else '')])
                device.setData(0, SHOW, entry['dev'])
                device.setFlags(Qt.ItemFlag.ItemIsEnabled)
                font = QFont(self.tree.font())
                font.setBold(True)
                device.setFont(0, font)
                for show in sorted(shows, key=lambda show: show['title'].casefold()):
                    feed = _same_feed(show['feed'])
                    item = QTreeWidgetItem(device, [show['title'] + (f' – {show["author"]}' if show['author'] else ''),
                                                    'Subscribed' if feed in mine else ''])
                    item.setData(0, TRACK, feed)
                    item.setToolTip(0, _tip(show['title'], show['author'], show['feed']))
                    if feed in mine:
                        item.setFlags(Qt.ItemFlag.NoItemFlags)
                    else:
                        item.setFlags(Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable | Qt.ItemFlag.ItemIsUserCheckable)
                        item.setCheckState(0, Qt.CheckState.Checked if feed in self.ticked else Qt.CheckState.Unchecked)
                device.setExpanded(entry['dev'] not in closed)
            self.tree.blockSignals(False)
            self.tree.verticalScrollBar().setValue(scrolled)
        self._update()

    def _devices(self):
        return [self.tree.topLevelItem(index) for index in range(self.tree.topLevelItemCount())]

    def _item_changed(self, item, column):
        feed = item.data(0, TRACK)
        if feed is None or column != 0:
            return
        (self.ticked.add if item.checkState(0) == Qt.CheckState.Checked else self.ticked.discard)(feed)
        self._said = ''
        self._tick()

    def _select_all(self):
        offered = set(self._offered())
        self.ticked = set() if offered <= self.ticked else offered
        self._said = ''
        self._tick()

    def _tick(self):
        """The boxes as ticked (the same show under two devices: both)."""
        self.tree.blockSignals(True)
        for device in self._devices():
            for item in (device.child(index) for index in range(device.childCount())):
                if item.flags() & Qt.ItemFlag.ItemIsUserCheckable:
                    item.setCheckState(0, Qt.CheckState.Checked if item.data(0, TRACK) in self.ticked else Qt.CheckState.Unchecked)
        self.tree.blockSignals(False)
        self._update()

    def _update(self):
        """The buttons, and the line under the list."""
        busy, offered = self._subscribing is not None, self._offered()
        self.subscribe_button.setText(f'Subscribe ({len(self.ticked)})' if self.ticked else 'Subscribe')
        self.subscribe_button.setEnabled(bool(self.ticked) and not busy)
        self.all_button.setEnabled(bool(offered) and not busy)
        self.all_button.setText('Select none' if offered and set(offered) <= self.ticked else 'Select all')
        self.tree.setEnabled(not busy)
        if busy:
            done = self._subscribing['done'] + len(self._subscribing['failed'])
            self.status.setText(f'Subscribing: {done + 1} of {self._subscribing["all"]}...')
            return
        lines = [self._said] if self._said else []
        listed = self._listed()
        players = self._players()
        if not listed:
            from cutemusic import sync
            if sync.zeroconf is None:
                lines.append('Cannot look on the LAN: python3-zeroconf is missing.')
            elif any(entry['dev'] in self._asking and entry['dev'] not in self.shared for entry in players):
                lines.append('Looking...')
            else:
                lines.append('No podcasts shared on the LAN yet. On the other device, open AG CuteMusic and turn on '
                             'Share my podcasts on the LAN.')
        elif not offered and any(shows for _, shows in listed) and not self._said:
            lines.append('You are subscribed to all of them already.')
        for state, text in ((None, 'Not sharing'), (False, 'Not answering')):
            names = [entry['name'] for entry in players if entry['dev'] in self.shared and self.shared[entry['dev']] is state]
            if names:
                lines.append(f'{text}: {", ".join(names)}')
        self.status.setText('\n'.join(lines))
        self._fit_status()

    def _fit_status(self):
        """Room for all its lines (a label that wraps is cut otherwise, when its text grows)."""
        self.status.setMinimumHeight(self.status.heightForWidth(max(self.status.width(), 200)))

    def resizeEvent(self, event):
        super().resizeEvent(event)
        QTimer.singleShot(0, self._fit_status)

    def _subscribe(self):
        """The feeds of those ticked read one after the other, each subscribed to as it comes."""
        offered = self._offered()
        wanted = [offered[feed] for feed in sorted(self.ticked, key=lambda feed: offered[feed]['title'].casefold())
                  if feed in offered]
        if not wanted or self._subscribing is not None:
            return
        self._subscribing = dict(all=len(wanted), done=0, failed=[])
        self._update()

        def read():
            for show in wanted:
                result = error = None
                try:
                    result = read_feed(show['feed'])
                except Exception as e:
                    error = e
                    log.info(f'[podcasts] {show["feed"]}: {e!r}')
                util.call_in_gui_thread(self._was_read, show, result, error)
            util.call_in_gui_thread(self._subscribed)
        threading.Thread(target=read, name='podcasts subscribed to', daemon=True).start()

    def _was_read(self, show, result, error):
        if error is not None:
            self._subscribing['failed'].append(show['title'])
            self._update()
            return
        self._subscribing['done'] += 1
        self.podcasts.subscribe(*result)        # (changed: listed as subscribed, refresh)

    def _subscribed(self):
        done, failed = self._subscribing['done'], self._subscribing['failed']
        self._subscribing = None
        said = [f'Subscribed to {done} podcast' + ('s.' if done != 1 else '.')] if done else []
        if failed:                              # (still ticked: Subscribe tries them again)
            said.append(f'Could not be read: {", ".join(failed)}')
        self._said = ' '.join(said)
        self.refresh()
