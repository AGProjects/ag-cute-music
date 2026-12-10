"""File -> Cute Music Libraries...: the libraries this computer can open, as the phone's Libraries view (mobile/src/
Libraries.tsx): the servers found on the LAN (Bonjour: sharing.Discovery), those known away from home (their public
addresses kept: sharing.known_libraries), the public servers (on the Internet: no LAN address, no roaming) and one
typed by address; the last two kinds removed with Remove. Under each: where it is reached (the address the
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
from cutemusic.sharing import (ROAMING, about, about_errors, chosen_parts, forget_library, known_libraries, on_lan,
                               roaming, set_parts, set_roaming, typed_address)


__all__ = ['LibrariesDialog']


LAN = 'Local LAN'
PUBLIC = 'Public servers'        # reached at a public address: a LAN server of ours away from home (its LAN address
                                 # and roaming shown), or a server on the Internet (none)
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
        self.address.setPlaceholderText('CuteServer URL')
        self.address.returnPressed.connect(self._connect_typed)
        row.addWidget(QLabel('Connect to Cute Server:'))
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
        targets = [(LAN, entry, entry['address']) for entry in found]
        ids = {entry.get('id') for entry in found}
        away, public = [], []
        for identifier, kept in known_libraries().items():
            if identifier not in ids and kept.get('public'):
                lan = kept.get('address') if on_lan(kept.get('address')) else ''
                entry = dict(name=kept.get('name') or identifier, id=identifier, address=lan or kept['public'][0],
                             public=kept['public'], lan=lan)
                (away if lan else public).append((PUBLIC, entry, kept['public'][0]))     # (a LAN one of ours first)
        return targets + away + public

    def showEvent(self, event):
        super().showEvent(event)
        targets = self._targets()
        util.log.info(f'[sharing] Libraries opened: {len(targets)} server(s)' + ''.join(
            f'\n  {kind}: {entry["name"]} ({entry.get("id") or "no id"}) at {address}'
            + (f', public {", ".join(entry["public"])}' if entry.get('public') else '')
            for kind, entry, address in targets))
        self._log_answers = True        # the first answers after opening logged too (_answered)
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
        if getattr(self, '_log_answers', False):
            self._log_answers = False
            for _, entry, address in self._targets():
                answer = answers.get(entry.get('id')) or {}
                state = (answer.get('access') or {}).get('state') or 'no answer'
                parts = ', '.join(f'{part.get("name")} ({part.get("tracks")})' for part in answer.get('libraries') or [])
                if state == 'no answer' and about_errors.get(address):
                    state += f' ({about_errors[address]})'
                util.log.info(f'[sharing]   {entry["name"]} at {address}: {state}' + (f'; {parts}' if parts else ''))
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
        # (the LAN's section only with servers found: no "Looking…")
        for kind, entry, address in targets:
            if kind != section:
                layout.addWidget(self._heading(kind))
                section = kind
            layout.addWidget(self._card(entry, current, away=kind != LAN, kept_only=kind != LAN))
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

    def _card(self, entry, current, away=False, kept_only=False):
        identifier = entry.get('id')
        answer = self.answers.get(identifier) or {}
        access = answer.get('access') or {}
        parts = answer.get('libraries') or (current.get('parts') if current and current.get('id') == identifier else []) or []
        kept = known_libraries().get(identifier) or {}
        public = entry.get('public') or kept.get('public') or []
        shown = current is not None and current.get('id') == identifier
        reached = current['address'] if shown else (public[0] if away else entry['address'])
        through_public = reached in public
        lan = kept.get('address') or (entry['address'] if entry['address'] not in public else '')
        lan = lan if on_lan(lan) else ''        # a public server (on the Internet): no LAN address, no roaming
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
        if kept_only:       # known away from home, or a public server: forgotten here (found on the LAN: not)
            remove = QPushButton('Remove')
            remove.setToolTip('Forget this library: its addresses, roaming and libraries chosen')
            remove.clicked.connect(lambda: self._remove(entry))
            top.addWidget(remove)
        layout.addLayout(top)
        layout.addWidget(self._note(_bare(reached)))
        layout.addWidget(self._summary(identifier, answer, reached))
        state = access.get('state')
        if state == 'pending':
            layout.addWidget(self._note(access.get('message') or 'Waiting for approval', WAITING_COLOR))
        elif state in ('denied', 'revoked'):
            layout.addWidget(self._note(access.get('message') or f'Access {state}', REFUSED_COLOR))
        if public and lan:
            other = f'On the LAN: {_bare(lan)}' if through_public or away else f'Away from home: {_bare(public[0])}'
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

    def _summary(self, identifier, answer, reached):
        """What the server shares, as it told it last: its songs, its libraries (with theirs), its version; not
        answering: why."""
        if identifier not in self.answers:
            return self._note('Asking…')
        if not answer:
            reason = about_errors.get(reached) or next((about_errors[address] for address in about_errors
                                                        if _bare(address) == _bare(reached)), '')
            return self._note('Not answering' + (f': {reason}' if reason else ''), REFUSED_COLOR)
        parts = answer.get('libraries') or []
        total = answer.get('tracks') or sum(part['tracks'] for part in parts)
        text = f'{total:,} songs'
        if len(parts) == 1:
            text += f' in {parts[0]["name"]}'
        elif parts:
            text += ' in ' + ', '.join(f'{part["name"]} ({part["tracks"]:,})' for part in parts)
        if answer.get('version'):
            text += f'  ·  AG CuteMusic {answer["version"]}'
        return self._note(text)

    # what is done

    def _open(self, entry):
        library = dict(entry)
        if self.window.remote and self.window.remote.get('id') == entry.get('id'):
            library = dict(self.window.remote, address=self.window.remote.get('lan') or self.window.remote['address'])
        self.window._show_library(library)
        QTimer.singleShot(1500, self.refresh)

    def _remove(self, entry):
        forget_library(entry.get('id'))
        util.log.info(f'[sharing] {entry["name"]}: removed')
        self.answers.pop(entry.get('id'), None)
        self.refresh()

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
        address = typed_address(text)
        self.address.clear()
        self.window._show_library({'name': text, 'id': '', 'address': address})
        QTimer.singleShot(1500, self.refresh)
