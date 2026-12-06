"""The web page (web.py) on a public port: a tunnel of ag-cute-tunnels (public.py, its "web" kind: application
"music", device "web", TLS ended at the tunnels server), as the library's (ag-cute-music --tunnel).

File -> Web libraries..., "Public address (ag-cute-tunnels)": on (settings web/tunnel/on), the port asked for (again)
whenever the page starts serving (its target follows the page's port), then looked at every CHECK s (every PENDING s
while the operator of the tunnels server has not accepted it). Off: given up at the tunnels server. The tunnel carries
visitors only while ag-cute-tunnels' own client runs on this computer (ag-cute-tunnels --enable).
"""

import threading

from PyQt6.QtCore import QObject, QTimer, pyqtSignal

from cutemusic import public, util
from cutemusic.util import log


__all__ = ['Tunnel', 'tunnel_on']


PENDING = 60        # s between two looks while the request waits for the operator


def tunnel_on():
    return public.tunnel_on('web')


class Tunnel(QObject):
    """The page's tunnel. changed(): its state (state: 'off', 'starting', 'pending', 'connected', 'failed'; message;
    url: its public address, once accepted)."""

    changed = pyqtSignal()

    def __init__(self, parent=None):
        super().__init__(parent)
        self.target = None          # the page's port
        self.state, self.message = 'off', ''
        settings = util.settings()
        for key in ('master', 'password', 'public'):       # the shootback tunnel's, before 2.0.0: gone
            settings.remove(f'web/tunnel/{key}')
        self.url = public.tunnel_url('web')
        self._busy = False
        self._timer = QTimer(self, singleShot=True)
        self._timer.timeout.connect(self._look)

    def _set(self, state, message=''):
        if (state, message) != (self.state, self.message):
            self.state, self.message = state, message
            log.info(f'[tunnel] web page: {state}' + (f': {message}' if message else ''))
        self.changed.emit()

    def start(self, port):
        """The page served on port: its tunnel asked for (again), when on."""
        self.target = port
        self._timer.stop()
        if not tunnel_on():
            self._set('off')
            return
        self._set('starting')
        self._in_thread(lambda: public.request_tunnel(port, 'web'), self._requested)

    def stop(self):
        """The page no longer served (the tunnel stays at the tunnels server: its visitors find nothing)."""
        self.target = None
        self._timer.stop()
        self._set('off')

    def set_on(self, on):
        """From the dialog: on, the tunnel asked for (while the page is served); off, given up at the tunnels server."""
        self._timer.stop()
        if on:
            util.settings().setValue('web/tunnel/on', True)
            if self.target is not None:
                self.start(self.target)
            else:
                self._set('off', 'asked for when the page is served')
            return
        public.forget('web')
        self.url = ''
        self._set('off')
        self._in_thread(lambda: public.release_tunnel('web'), lambda result, error: error and log.warning(
            f'[tunnel] web page: not given up at the tunnels server: {error}'))

    def _in_thread(self, work, done):
        """work() in a thread (ag-cute-tunnels asks its server), done(result, error) back in this one."""
        if self._busy:
            return
        self._busy = True

        def run():
            try:
                result, error = work(), None
            except Exception as e:
                result, error = None, str(e)
            util.call_in_gui_thread(self._done, done, result, error)
        threading.Thread(target=run, name='web tunnel', daemon=True).start()

    def _done(self, done, result, error):
        self._busy = False
        done(result, error)

    def _requested(self, answer, error):
        if error:
            self._set('failed', error)
            return
        state = public.registered(answer, self.target, 'web')
        self._show(state)
        if state.get('status') == 'accepted':
            self._look()        # whether ag-cute-tunnels' client is connected

    def _look(self):
        if self.target is None or not tunnel_on():
            return
        self._in_thread(lambda: public.query_tunnel('web'), self._looked)

    def _looked(self, state, error):
        if error:
            state = dict(error=error)
        self._show(public.remember(state, 'web'))

    def _show(self, state):
        self.url = state.get('url') or public.tunnel_url('web')
        status = state.get('status')
        if state.get('error'):
            self._set('failed', state['error'])
        elif status == 'pending':
            self._set('pending', 'waiting for the operator of the tunnels server to accept it')
        elif status == 'accepted' and state.get('online') is None:     # registered: whether its client runs, next
            self._set('starting', f'accepted: {self.url}')
        elif status == 'accepted' and state.get('online') is False:
            self._set('failed', 'ag-cute-tunnels does not run on this computer (ag-cute-tunnels --enable)')
        elif status == 'accepted':
            self._set('connected', self.url)
        elif status == 'missing':
            self._set('failed', state.get('message') or 'gone from the tunnels server')
        else:
            self._set('failed', state.get('message') or f'{status} by the operator of the tunnels server')
        if state.get('target') and self.target and state['target'] != self.target:
            log.warning(f'[tunnel] web page: the tunnel goes to port {state["target"]}, the page is on {self.target}')
        if self.target is not None and tunnel_on():
            self._timer.start(1000 * (PENDING if self.state in ('pending', 'failed') else public.CHECK))
