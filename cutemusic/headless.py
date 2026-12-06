"""bin/ag-cute-music --headless: the music folder shared on the LAN (sharing.py), with no window and no display:
for a NAS or a server. The folder is read (and read again every --rescan minutes, only what changed), shared on
--port and announced (Bonjour) for the AG CuteMusic instances on the LAN to browse, play and copy from.

  bin/ag-cute-music --headless [--music <folder>] [--name <name>] [--port <port>] [--rescan <minutes>]

  --music    the music folder (default: the one set in the application, else ~/Music)
  --name     the name it is listed by (default: the host's name)
  --port     default 47100 (another free one when taken)
  --rescan   minutes between two reads of the folder (default 60; 0: only at start)

As a systemd user service: systemd/ag-cute-music-share.service. While it runs: ag-cute-music --status (its port,
folder, tracks, scans), ag-cute-music --clients (who uses it), --approval on|off, --approve N, --deny N,
--revoke N (who may: access.py). Away from home: --public-url URL, --tunnel (public.py), looked at again
every 30 s (the address given) and every 10 minutes (the tunnel, asked of ag-cute-tunnels).
"""

import os
import signal
import sys
import threading
import time

from PyQt6.QtCore import QCoreApplication, QTimer

from cutemusic import APP_NAME, util


def _option(name, default=None):
    arguments = sys.argv[1:]
    if name in arguments:
        index = arguments.index(name)
        if index + 1 < len(arguments):
            return arguments[index + 1]
    for argument in arguments:
        if argument.startswith(name + '='):
            return argument.split('=', 1)[1]
    return default


def main():
    application = QCoreApplication(sys.argv)
    application.setApplicationName(APP_NAME)
    util.init()
    from cutemusic.library import Scanner, music_folder
    from cutemusic.sharing import LibraryServer, PORT
    root = os.path.abspath(os.path.expanduser(_option('--music') or music_folder()))
    if not os.path.isdir(root):
        util.log.error(f'[headless] {root} is not a folder: --music <folder>')
        return 1
    if _option('--name'):
        util.settings().setValue('sharing/name', _option('--name'))
    try:
        port = int(_option('--port', PORT))
        rescan = float(_option('--rescan', 60))
    except ValueError:
        util.log.error('[headless] --port and --rescan take numbers')
        return 2
    server = LibraryServer()
    scanner = Scanner()
    cached = scanner.cached(root)
    server.set_library(cached, root)

    def scanned(tracks):
        server.set_library(tracks, root)
        server.note(scanning=False, scanned=time.time())
        util.log.info(f'[headless] {len(tracks)} tracks shared')

    def scan():
        server.note(scanning=True)
        scanner.scan(root)
    scanner.finished.connect(scanned)
    scanner.progress.connect(lambda text: None)
    server.note(headless=True, rescan=rescan, scanning=False, scanned=None)
    if not server.start(port):
        util.log.error('[headless] cannot listen: see above')
        return 1
    util.log.info(f'[headless] pid {os.getpid()}: {root} ({len(cached)} tracks known), rescanned '
                  + (f'every {rescan:g} minutes' if rescan > 0 else 'only now'))
    scan()
    if rescan > 0:
        timer = QTimer(application)
        timer.timeout.connect(scan)
        timer.start(int(rescan * 60 * 1000))

    def stop(*args):
        util.log.info('[headless] stopping')
        server.stop()
        application.quit()
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    from cutemusic import public
    looked = dict(tunnel=0.0, busy=False)

    def tunnel_checked(state):
        state = public.remember(state)
        server.note(tunnel=state)
        server.set_public(public.public_urls(), public.tunnel_on())
        looked['busy'] = False
        if state and state.get('target') and state['target'] != server.port:
            util.log.warning(f'[headless] the tunnel goes to port {state["target"]}, the service listens on {server.port}: '
                             'ag-cute-music --tunnel again')

    def check_public():
        """The public addresses as set now (the command line changes them); the tunnel asked of ag-cute-tunnels every
        CHECK s, in a thread (it asks its server)."""
        try:
            server.set_public(public.public_urls(), public.tunnel_on())
        except Exception as e:
            util.log.warning(f'[headless] public addresses: {e!r}')
            return
        if not public.tunnel_on():
            if server._state.get('tunnel') is not None:
                server.note(tunnel=None)
            return
        if looked['busy'] or time.time() - looked['tunnel'] < public.CHECK:
            return
        looked.update(tunnel=time.time(), busy=True)

        def ask():
            try:
                state = public.query_tunnel()
            except Exception as e:
                state = dict(error=repr(e))
            util.call_in_gui_thread(tunnel_checked, state)
        threading.Thread(target=ask, name='tunnel status', daemon=True).start()
    check_public()
    public_timer = QTimer(application)
    public_timer.timeout.connect(check_public)
    public_timer.start(30 * 1000)
    ticks = QTimer(application)         # Python runs its signal handlers only between Qt's calls into it
    ticks.timeout.connect(lambda: None)
    ticks.start(500)
    return application.exec()
