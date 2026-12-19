"""The application's tabs (Library, Podcasts, Queue...): their row as wide as the window, above all the rest, their pages
in the browser's pane under it. (A QTabWidget has its tabs inside its own pane: beside the views' buttons, sharing the
width with them, the tabs' names shortened.)"""

from PyQt6.QtCore import Qt, pyqtSignal
from PyQt6.QtWidgets import QHBoxLayout, QStackedWidget, QTabBar, QWidget


class AppTabs(QStackedWidget):
    """The pages, used as a QTabWidget; row: the tabs, to be laid out by the window, shown and hidden with the pages."""

    tab_changed = pyqtSignal(int)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.row = QWidget(self)
        layout = QHBoxLayout(self.row)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)
        self._bar = QTabBar()
        self._bar.setDocumentMode(True)
        self._bar.setExpanding(False)
        self._bar.setDrawBase(False)
        # a narrow window: the tabs' names shortened (Libr…), never scroll arrows hiding some of them
        self._bar.setUsesScrollButtons(False)
        self._bar.setElideMode(Qt.TextElideMode.ElideRight)
        self._bar.currentChanged.connect(self._changed)
        layout.addWidget(self._bar, 1)

    def _changed(self, index):
        super().setCurrentIndex(index)
        self.tab_changed.emit(index)

    def tabBar(self):
        return self._bar

    def setCornerWidget(self, widget):
        """At the row's right end."""
        self.row.layout().addWidget(widget, 0, Qt.AlignmentFlag.AlignVCenter)

    def addTab(self, page, name):
        return self.insertTab(self.count(), page, name)

    def insertTab(self, index, page, name):
        self.insertWidget(index, page)
        return self._bar.insertTab(index, name)

    def setCurrentIndex(self, index):
        self._bar.setCurrentIndex(index)

    def setCurrentWidget(self, page):
        self._bar.setCurrentIndex(self.indexOf(page))

    def setTabVisible(self, index, visible):
        self._bar.setTabVisible(index, visible)

    def setTabText(self, index, text):
        self._bar.setTabText(index, text)

    def setTabToolTip(self, index, text):
        self._bar.setTabToolTip(index, text)

    def setVisible(self, visible):
        super().setVisible(visible)
        self.row.setVisible(visible)
