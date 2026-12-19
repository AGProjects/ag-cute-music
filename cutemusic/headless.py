"""bin/ag-cute-music --headless: music folders shared on the LAN (sharing.py), with no window and no display: for a NAS
or a server. Its settings: /etc/ag-cute-music/server.ini (serverconfig.py: listen, port, name, rescan, and the
libraries, name = folder, as many as wanted: the clients choose all of them or some). Each folder is read (and read
again every rescan minutes, only what changed; one after the other), shared on the port and announced (Bonjour) for
the AG CuteMusic instances on the LAN to browse, play and copy from.

  bin/ag-cute-music --headless [--config FILE] [--music FOLDER] [--name NAME] [--listen ADDRESS] [--port PORT]
                               [--rescan MINUTES]

  --config   another settings file than /etc/ag-cute-music/server.ini
  --music    one folder alone, instead of server.ini's libraries (none there: the application's, else ~/Music)
  --name     the name it is listed by (default: server.ini's, else the host's name)
  --listen   the address listened on (default: server.ini's, else all)
  --port     default: server.ini's, else 47100 (another free one when taken)
  --rescan   minutes between two reads of the folders (default: server.ini's, else 60; 0: only at start)

As a systemd user service: systemd/ag-cute-music-share.service. While it runs: ag-cute-music --status (its port,
libraries, tracks, scans), ag-cute-music --clients (who uses it), --approval on|off, --approve N, --deny N,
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
    from cutemusic.serverconfig import ConfigError, load
    from cutemusic.sharing import LibraryServer, PORT
    try:
        config = load(_option('--config'))
    except ConfigError as e:
        util.log.error(f'[headless] {e}')
        return 2
    if config['file']:
        util.log.info(f'[headless] settings: {config["file"]}')
    if _option('--music'):
        folder = os.path.abspath(os.path.expanduser(_option('--music')))
        wanted = [(os.path.basename(folder.rstrip(os.sep)) or 'Music', folder)]
    elif config['libraries']:
        wanted = config['libraries']
    else:
        folder = os.path.abspath(os.path.expanduser(music_folder()))
        wanted = [(os.path.basename(folder.rstrip(os.sep)) or 'Music', folder)]
    libraries = []
    for name, folder in wanted:
        if os.path.isdir(folder):
            libraries.append((name, folder))
        else:
            util.log.warning(f'[headless] library {name}: {folder} is not a folder: left out')
    if not libraries:
        util.log.error('[headless] no library to share (server.ini [libraries], or --music FOLDER)')
        return 1
    try:
        port = int(_option('--port') or config['port'] or PORT)
        rescan = float(_option('--rescan') if _option('--rescan') is not None else
                       config['rescan'] if config['rescan'] is not None else 60)
    except ValueError:
        util.log.error('[headless] --port and --rescan take numbers')
        return 2
    listen = _option('--listen', config['listen'])
    server = LibraryServer()
    if _option('--name') or config['name']:
        server.name = _option('--name') or config['name']
    scanners = {}
    for name, folder in libraries:
        scanner = scanners[name] = Scanner()
        server.set_library(scanner.cached(folder), folder, name)
    server.set_libraries(libraries)
    order = []      # the libraries left to read, in turn (one scan at a time: the disks read one by one)

    def scanned(name, folder, tracks):
        """A library read (its scanner tells it twice: its tags read, then the lengths GStreamer found): shared; the
        next one read once this one's tags are (the second time: only shared again)."""
        server.set_library(tracks, folder, name)
        util.log.info(f'[headless] {name}: {len(tracks)} tracks shared ({folder})')
        if order and order[0][0] == name:
            order.pop(0)
            next_scan()

    shown = dict(at=0.0)

    def progressed(name, text):
        """What a scan is doing, in the status file (ag-cute-music --progress), at most every 2 s."""
        if time.monotonic() - shown['at'] < 2:
            return
        shown['at'] = time.monotonic()
        server.note(progress=dict(library=name, text=text, at=time.time()))

    working = dict(on=False)

    def work_levels():
        """After a round: the VU levels of every song without them worked out ahead (levels.py work_out: on every
        core, in worker processes at nice 10), so a song's first play on a phone has them at once (else it waits while
        they are made)."""
        from cutemusic import levels as vu
        if working['on']:
            return
        if not vu.available():
            util.log.warning('[headless] VU levels: not worked out ahead, GStreamer\'s level and spectrum are missing here')
            return
        working['on'] = True
        paths = [track.path for _, tracks in server.libraries.values() for track in tracks]
        util.log.info(f'[headless] VU levels: looking at {len(paths)} songs')
        server.note(levels=dict(done=0, total=len(paths), song='(looking for those without)', workers=1, began=time.time()))

        workers = config['levels_workers'] or os.cpu_count() or 1

        def run():
            todo = [path for path in paths if not vu.ready(path)]
            ready = len(paths) - len(todo)
            util.call_in_gui_thread(server.note, levels_ready=ready, levels_total=len(paths),
                                    levels=dict(done=0, total=len(todo), song='(the first one)', workers=workers,
                                                nice=config['levels_nice'], began=time.time()) if todo else None)
            if todo:
                util.log.info(f'[headless] VU levels: {len(todo)} of {len(paths)} songs to work out')
            told = [0.0]
            began = time.time()

            def progress(done, total, path):
                if time.monotonic() - told[0] > 2 or done == total:
                    told[0] = time.monotonic()
                    util.call_in_gui_thread(server.note, levels=dict(done=done, total=total, song=os.path.basename(path),
                                                                     workers=workers, nice=config['levels_nice'], began=began),
                                            levels_ready=ready + done, levels_total=len(paths))
            # on every core (server.ini levels_workers), in processes of their own (levels_nice)
            made = vu.work_out(todo, workers, progress, config['levels_nice'])
            util.call_in_gui_thread(server.note, levels_ready=ready + made, levels_total=len(paths))
            minutes = max(1e-6, (time.time() - began) / 60)
            util.log.info(f'[headless] VU levels: {made} of {len(todo)} in {minutes:.1f} min ({len(todo) / minutes:.1f} songs a minute)')
            util.call_in_gui_thread(levels_done, len(todo))
        threading.Thread(target=run, name='levels', daemon=True).start()

    def levels_done(count):
        working['on'] = False
        server.note(levels=None, levels_made=time.time())
        if count:
            util.log.info(f'[headless] VU levels: {count} songs worked out')

    def next_scan():
        if not order:
            server.note(scanning=False, scanned=time.time(), progress=None)
            work_levels()
            return
        name, folder = order[0]
        server.note(scanning=name, progress=dict(library=name, text=f'Listing {folder}', at=time.time()),
                    started_scan=server._state.get('started_scan') or time.time())
        scanners[name].scan(folder)

    def scan(names=None):
        """A round: the libraries (names: those; none, all) read in turn. -> {ok, libraries, message}."""
        chosen = [(name, folder) for name, folder in libraries if not names or name in names]
        if order:           # still reading the previous round
            return dict(ok=False, libraries=[name for name, _ in order],
                        message=f'already reading {order[0][0]} (ag-cute-music --progress)')
        server.note(started_scan=time.time())
        order.extend(chosen)
        util.log.info(f'[headless] reading {", ".join(name for name, _ in chosen)}')
        next_scan()
        return dict(ok=True, libraries=[name for name, _ in chosen], message='')
    server.on_scan = lambda names: scan(names or None)

    for name, folder in libraries:
        scanners[name].finished.connect(lambda tracks, name=name, folder=folder: scanned(name, folder, tracks))
        # the tracks read so far shared as they come (a first read of a big library: the clients see it fill)
        scanners[name].updated.connect(lambda tracks, name=name, folder=folder: server.set_library(tracks, folder, name))
        scanners[name].progress.connect(lambda text, name=name: progressed(name, text))
    server.note(headless=True, rescan=rescan, scanning=False, scanned=None, config=config['file'])
    if not server.start(port, listen):
        util.log.error('[headless] cannot listen: see above')
        return 1
    util.log.info(f'[headless] pid {os.getpid()}: ' + ', '.join(f'{name} ({folder}, {len(server.libraries[name][1])} tracks known)'
                                                                 for name, folder in libraries)
                  + ', rescanned ' + (f'every {rescan:g} minutes' if rescan > 0 else 'only now'))
    scan()
    if rescan > 0:
        timer = QTimer(application)
        timer.timeout.connect(lambda: scan())
        timer.start(int(rescan * 60 * 1000))

    # a Sonos room left playing by a player that crashed or went off the LAN: stopped (rooms.RoomGuard)
    from cutemusic.rooms import RoomGuard
    from cutemusic.sync import PlayerDiscovery
    players = PlayerDiscovery(application)
    players.everyone = True
    players.start()
    guard = RoomGuard(players, application)     # noqa: F841 (kept)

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
