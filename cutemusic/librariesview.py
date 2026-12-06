"""File -> Cute Music Libraries...: the libraries this computer can open, as the phone's Libraries view (mobile/src/
Libraries.tsx): the servers found on the LAN (Bonjour: sharing.Discovery), those known away from home (their public
addresses kept: sharing.known_libraries) and one typed by address. Under each: where it is reached (the address the
one shown was read at), this computer's access while waiting or refused (asked again every few seconds while the
dialog is open: a library approved meanwhile opened at once), its other address (its public one on the LAN, its LAN
one through the tunnel), its roaming (Off, Auto, Always) once its public address is known, and its libraries when it
shares several (all, or some). Open: the browser on it (MainWindow._show_library).
"""

import threading

from PyQt6.QtCore import QObject, Qt, QTimer, pyqtSignal
from PyQt6.QtWidgets import (QCheckBox, QComboBox, QDialog, QDialogButtonBox, QFrame, QHBoxLayout, QLabel, QLineEdit,
                             QPushButton, QScrollArea, QVBoxLayout, QWidget)

from cutemusic import util
from cutemusic.sharing import (PORT, ROAMING, about, chosen_parts, known_libraries, roaming, set_parts, set_roaming)


__all__ = ['LibrariesDialog']


WAITING_COLOR = '#f0a030'
REFUSED_COLOR = '#ff6b5a'
LOOK = 4000         # ms between two looks at the servers' access (while one waits: approved meanwhile, opened)


def _bare(url):
    return (url or '').split('://', 1)[-1]


class _Answers(QObject):
    done = pyqtSignal(dict)


class LibrariesDialog(QDialog):
    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self.setWindowTitle('Cute Music Libraries')
        self.resize(560, 620)
        self.answers = {}           # id -> {access, libraries} as last asked
        self.asking = False
        self.waiting = set()        # ids seen waiting for approval (opened once approved)
        self._answers = _Answers(self)
        self._answers.done.connect(self._answered)
        layout = QVBoxLayout(self)
        self.scroll = QScrollArea()
        self.scroll.setWidgetResizable(True)
        self.scroll.setFrameShape(QFrame.Shape.NoFrame)
        layout.addWidget(self.scroll, 1)
        row = QHBoxLayout()
        self.address = QLineEdit()
        self.address.setPlaceholderText(f'host or host:port (:{PORT} when none)')
        self.address.returnPressed.connect(self._connect_typed)
        row.addWidget(QLabel('By address:'))
        row.addWidget(self.address, 1)
        connect = QPushButton('Open')
        connect.clicked.connect(self._connect_typed)
        row.addWidget(connect)
        layout.addLayout(row)
        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Close)
        buttons.rejected.connect(self.close)
        layout.addWidget(buttons)
        self.timer = QTimer(self, interval=LOOK)
        self.timer.timeout.connect(self._look)
        window.discovery.changed.connect(lambda *_: self.refresh())

    # the servers listed

    def _targets(self):
        """[(section, entry, address asked at)]: those found on the LAN, then those known away from home."""
        found = list(self.window.discovery.libraries.values())
        targets = [('Cute Music servers on LAN', entry, entry['address']) for entry in found]
        ids = {entry.get('id') for entry in found}
        for identifier, kept in known_libraries().items():
            if identifier not in ids and kept.get('public'):
                entry = dict(name=kept.get('name') or identifier, id=identifier, address=kept.get('address') or kept['public'][0],
                             public=kept['public'])
                targets.append(('Away from home', entry, kept['public'][0]))
        return targets

    def showEvent(self, event):
        super().showEvent(event)
        self.refresh()
        self._look()
        self.timer.start()

    def hideEvent(self, event):
        self.timer.stop()
        super().hideEvent(event)

    def _look(self):
        """Each server asked (in a thread) for this computer's access and its libraries."""
        if self.asking:
            return
        self.asking = True
        targets = [(entry.get('id'), address) for _, entry, address in self._targets() if entry.get('id')]

        def ask():
            self._answers.done.emit({identifier: about(address) for identifier, address in targets})
        threading.Thread(target=ask, name='libraries', daemon=True).start()

    def _answered(self, answers):
        self.asking = False
        for _, entry, _ in self._targets():
            identifier = entry.get('id')
            state = ((answers.get(identifier) or {}).get('access') or {}).get('state')
            if state == 'pending':
                self.waiting.add(identifier)
            elif identifier in self.waiting and state in ('approved', 'allowed'):
                self.waiting.discard(identifier)
                util.log.info(f'[sharing] {entry["name"]}: approved, opening it')
                self._open(entry)
        self.answers = answers
        self.refresh()

    # the view

    def refresh(self):
        current = self.window.remote if self.window.remote and not self.window.remote.get('web') else None
        page = QWidget()
        layout = QVBoxLayout(page)
        layout.setContentsMargins(4, 4, 4, 4)
        section = None
        targets = self._targets()
        if not self.window.discovery.available:
            layout.addWidget(self._note('Not looking on the LAN: python3-zeroconf is missing (open one by address, below).'))
        elif not any(kind.startswith('Cute') for kind, _, _ in targets):
            layout.addWidget(self._heading('Cute Music servers on LAN'))
            layout.addWidget(self._note('Looking… (AG CuteMusic with File → Share my library on the LAN, or --headless)'))
            section = 'Cute Music servers on LAN'
        for kind, entry, address in targets:
            if kind != section:
                layout.addWidget(self._heading(kind))
                section = kind
            layout.addWidget(self._card(entry, current, away=kind == 'Away from home'))
        layout.addStretch(1)
        self.scroll.setWidget(page)

    def _heading(self, text):
        label = QLabel(text.upper())
        label.setStyleSheet('color: palette(placeholder-text); font-weight: 600; font-size: 11px; margin-top: 10px;')
        return label

    def _note(self, text, color=None):
        label = QLabel(text)
        label.setWordWrap(True)
        label.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        label.setStyleSheet(f'color: {color};' if color else 'color: palette(placeholder-text);')
        return label

    def _card(self, entry, current, away=False):
        identifier = entry.get('id')
        answer = self.answers.get(identifier) or {}
        access = answer.get('access') or {}
        parts = answer.get('libraries') or (current.get('parts') if current and current.get('id') == identifier else []) or []
        kept = known_libraries().get(identifier) or {}
        public = entry.get('public') or kept.get('public') or []
        shown = current is not None and current.get('id') == identifier
        reached = current['address'] if shown else (public[0] if away else entry['address'])
        through_public = reached in public
        frame = QFrame()
        frame.setFrameShape(QFrame.Shape.StyledPanel)
        layout = QVBoxLayout(frame)
        layout.setSpacing(3)
        top = QHBoxLayout()
        name = QLabel(entry['name'] + ('  ·  shown' if shown else ''))
        name.setStyleSheet('font-weight: 600; font-size: 14px;')
        top.addWidget(name, 1)
        button = QPushButton('Read again' if shown else 'Open')
        button.clicked.connect(lambda: self._open(entry))
        top.addWidget(button)
        layout.addLayout(top)
        layout.addWidget(self._note(_bare(reached)))
        state = access.get('state')
        if state == 'pending':
            layout.addWidget(self._note(access.get('message') or 'Waiting for approval', WAITING_COLOR))
        elif state in ('denied', 'revoked'):
            layout.addWidget(self._note(access.get('message') or f'Access {state}', REFUSED_COLOR))
        if public:
            lan = kept.get('address') or (entry['address'] if entry['address'] not in public else '')
            other = f'On the LAN: {_bare(lan)}' if (through_public or away) and lan else f'Away from home: {_bare(public[0])}'
            layout.addWidget(self._note(other))
            row = QHBoxLayout()
            row.addWidget(QLabel('Roaming'))
            combo = QComboBox()
            for key, label in ROAMING:
                combo.addItem(label.split(':')[0], key)
                combo.setItemData(combo.count() - 1, label, Qt.ItemDataRole.ToolTipRole)
            combo.setCurrentIndex(combo.findData(roaming(identifier)))
            combo.currentIndexChanged.connect(lambda index, combo=combo: self._roaming(entry, combo.itemData(index)))
            row.addWidget(combo)
            row.addStretch(1)
            layout.addLayout(row)
        if len(parts) > 1:
            row = QHBoxLayout()
            chosen = [name for name in chosen_parts(identifier) if any(part['name'] == name for part in parts)]
            every = QCheckBox(f'All ({sum(part["tracks"] for part in parts)})')
            every.setChecked(not chosen)
            every.toggled.connect(lambda on: on and self._parts(entry, []))
            row.addWidget(every)
            for part in parts:
                box = QCheckBox(f'{part["name"]} ({part["tracks"]})')
                box.setChecked(part['name'] in chosen)
                box.toggled.connect(lambda on, part=part, chosen=chosen, parts=parts: self._parts(
                    entry, ([name for name in chosen if name != part['name']] if not on else chosen + [part['name']]), len(parts)))
                row.addWidget(box)
            row.addStretch(1)
            layout.addLayout(row)
        return frame

    # what is done

    def _open(self, entry):
        library = dict(entry)
        if self.window.remote and self.window.remote.get('id') == entry.get('id'):
            library = dict(self.window.remote, address=self.window.remote.get('lan') or self.window.remote['address'])
        self.window._show_library(library)
        QTimer.singleShot(1500, self.refresh)

    def _roaming(self, entry, mode):
        set_roaming(entry.get('id'), mode)
        util.log.info(f'[sharing] {entry["name"]}: roaming {mode}')
        if self.window.remote and self.window.remote.get('id') == entry.get('id'):
            self._open(entry)

    def _parts(self, entry, names, count=None):
        set_parts(entry.get('id'), [] if count is not None and len(names) == count else names)
        util.log.info(f'[sharing] {entry["name"]}: libraries {", ".join(names) or "all"}')
        if self.window.remote and self.window.remote.get('id') == entry.get('id'):
            self._open(entry)
        QTimer.singleShot(0, self.refresh)

    def _connect_typed(self):
        text = self.address.text().strip()
        if not text:
            return
        address = text if text.startswith('http') else f'http://{text}' + ('' if ':' in text.split(']')[-1] else f':{PORT}')
        self.address.clear()
        self.window._show_library({'name': text, 'id': '', 'address': address})
        QTimer.singleShot(1500, self.refresh)
