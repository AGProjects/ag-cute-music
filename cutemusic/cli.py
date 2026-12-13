"""AG CuteMusic from a shell, for a computer without a display (the NAS): what is shared and who uses it.

  ag-cute-music                             the window (with files or folders: those played)
  ag-cute-music --status                    this computer, the music folder, the libraries it shares (the headless
                                            service, the window's), the port each listens on and its addresses,
                                            the tracks, the last scan, the clients; the web page (--show-config:
                                            the same)
  ag-cute-music --scan [LIBRARY...]         the service's libraries read again now (all; or those named: only
                                            what changed is read), then followed as --progress
  ag-cute-music --progress                  what the service is reading now (its libraries in turn: listing the files,
                                            reading their tags, then their lengths; then the VU levels of the songs
                                            without them, for the phones), every 2 s until it is done
                                            (Ctrl+C: stop looking)
  ag-cute-music --clients                   the computers and phones known to the libraries shared here: their
                                            number, access, name, device, address; since the service started: first
                                            and last seen, requests, songs, bytes sent, the song fetched last
  ag-cute-music --approval [on|off]         who may use them: off (the default): anyone on the LAN but those
                                            denied or revoked; on: only those approved (turned on: the clients seen
                                            so far approved); without on|off: as it is
  ag-cute-music --requests                  the clients waiting for approval (approval on)
  ag-cute-music --approve N | --deny N      a client's request answered (N: its number, --requests, --clients)
  ag-cute-music --revoke N                  client N refused from now on, approval on or off (--approve N: back)
  ag-cute-music --write N | --read-only N   client N may change the songs (their tags, their names: the apps'
                                            Edit tags and Rename), or only read them (the default)
  ag-cute-music --forget N|all              client N's entry removed (stale: an old app at a phone's address), or
                                            all of them (pairing again from scratch, numbered from 1); back, each is
                                            a new client (approval on: waiting for --approve)
  ag-cute-music --public-url URL            the address the library is reached at from the Internet (a port forwarded
                                            on the router: http(s)://host[:port]); told to the clients on the LAN,
                                            which try it when away from home; --public-url none: none
  ag-cute-music --tunnel [PORT]             a public port registered with ag-cute-tunnels (installed, this computer one of its
                                            clients, its service up: ag-cute-tunnels --enable) tunnelled to the
                                            service's port (PORT, else the running service's, else 47100), https at
                                            the tunnels' server; its address remembered and told to the clients
  ag-cute-music --no-tunnel                 the tunnel given up (at the tunnels server too)
                                            (either turned on: approval too, --approval: anyone on the Internet
                                            could reach the library otherwise)
  ag-cute-music --headless [--config FILE] [--music FOLDER] [--name NAME] [--listen ADDRESS] [--port PORT]
                           [--rescan MINUTES]
                                            the service: music folders shared on the LAN with no window
                                            (cutemusic.headless); its settings and libraries (name = folder, the
                                            clients choosing all or some) in /etc/ag-cute-music/server.ini, the
                                            options winning over it (--music FOLDER: that one folder alone)

Access is checked by the running service at each request: no restart needed. This computer is never refused.
--json: --status, --clients and --requests as JSON. Exit status of --status: 0 when a library is shared here, 3 when none.
"""

import argparse
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
import urllib.parse
import urllib.request


__all__ = ['main', 'wants_cli', 'OPTIONS']


OPTIONS = ('--status', '--show-config', '--scan', '--progress', '--clients', '--json', '--approval', '--requests', '--approve', '--deny', '--revoke',
           '--write', '--read-only',
           '--forget', '--public-url', '--tunnel', '--no-tunnel', '--public-tunnel', '--no-public-tunnel')
UNIT = 'ag-cute-music-share'        # systemd/ag-cute-music-share.service
WEB_PORT = 47101        # cutemusic.web.PORT
ACTIVE = 120        # a client seen in the last 2 minutes: active


def wants_cli(arguments):
    """The arguments are for the shell, not the window: one of OPTIONS (or the start of one), -h, --help."""
    for argument in arguments:
        name = argument.split('=', 1)[0]
        if name in ('-h', '--help') or name in OPTIONS or \
                (name.startswith('--') and len(name) > 4 and any(option.startswith(name) for option in OPTIONS)):
            return True
    return False


def _size(size):
    size = float(size or 0)
    for unit in ('B', 'KB', 'MB', 'GB', 'TB'):
        if size < 1024 or unit == 'TB':
            return f'{size:.0f} {unit}' if unit in ('B', 'KB') else f'{size:.1f} {unit}'
        size /= 1024


def _ago(stamp):
    if not stamp:
        return 'never'
    seconds = int(time.time() - stamp)
    if seconds < 120:
        return f'{seconds} s ago'
    if seconds < 7200:
        return f'{seconds // 60} min ago'
    if seconds < 3 * 86400:
        return f'{seconds // 3600} h ago'
    return time.strftime('%Y-%m-%d %H:%M', time.localtime(stamp))


def _alive(pid):
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _listening(port):
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=1):
            return True
    except OSError:
        return False


def _local(share, endpoint, timeout=5):
    """GET http://127.0.0.1:<its port>/endpoint (no proxy; its secret): its JSON, None when it does not answer it."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request(f'http://127.0.0.1:{share["port"]}{endpoint}',
                                     headers={'X-AGCuteMusic-Local': share.get('secret') or ''})
    try:
        with opener.open(request, timeout=timeout) as answer:
            return json.loads(answer.read())
    except (OSError, ValueError):
        return None


def _shares():
    """The processes sharing a library here (sharing.STATUS_DIR/<pid>.json), the headless ones first; the files of
    those gone (killed: no stop() to take them away) left out."""
    from cutemusic.sharing import STATUS_DIR
    found = []
    try:
        names = os.listdir(STATUS_DIR)
    except OSError:
        names = []
    for name in names:
        if not name.endswith('.json') or not name[:-5].isdigit():      # <pid>.json (not access.json)
            continue
        try:
            with open(os.path.join(STATUS_DIR, name)) as f:
                share = json.load(f)
        except (OSError, ValueError):
            continue
        if not _alive(share.get('pid') or 0):
            try:
                os.unlink(os.path.join(STATUS_DIR, name))
            except OSError:
                pass
            continue
        share['listening'] = _listening(share.get('port') or 0)
        found.append(share)
    return sorted(found, key=lambda share: (not share.get('headless'), share.get('started') or 0))


def _systemd():
    """The user unit's state ('active', 'inactive', 'failed'...) and whether it starts by itself; None: no systemd."""
    if not sys.platform.startswith('linux') or not shutil.which('systemctl'):
        return None

    def ask(what):
        try:
            return subprocess.run(['systemctl', '--user', what, UNIT], capture_output=True, text=True, timeout=5).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            return ''
    enabled = ask('is-enabled')
    if enabled in ('', 'not-found'):
        return None
    return dict(unit=UNIT, state=ask('is-active') or 'unknown', enabled=enabled)


def _config():
    from cutemusic import APP_NAME, __version__, util
    from cutemusic import sharing
    try:
        user = os.getlogin()
    except OSError:
        import getpass
        user = getpass.getuser()
    shares = _shares()
    for share in shares:
        clients = _local(share, '/clients') if share['listening'] else None
        share['clients'] = None if clients is None else len(clients)
        share['active'] = None if clients is None else sum(1 for client in clients if time.time() - client['last'] < ACTIVE)
    web_port = util.settings().value('web/port', WEB_PORT, type=int)       # web.port(), without its widgets
    return dict(
        application=f'{APP_NAME} {__version__}',
        computer=dict(owner=f'{user}@{socket.gethostname().split(".")[0]}', system=f'{platform.system()} {platform.release()}',
                      machine=platform.machine(), python=platform.python_version()),
        config_folder=util.CONFIG_DIR,
        music_folder=util.local_path(util.settings().value('library/folder', '~/Music', type=str)) or os.path.expanduser('~/Music'),
        name=sharing.library_name(), id=sharing.library_id(), addresses=sharing._addresses(),
        zeroconf=sharing.zeroconf is not None, default_port=sharing.PORT,
        shares=shares, systemd=_systemd(),
        web=dict(on=util.settings().value('web/on', False, type=bool), port=web_port, listening=_listening(web_port),
                 tunnel=_web_tunnel()),
        window_sharing=util.settings().value('sharing/on', False, type=bool),
        access=_access_summary(), away=_away(shares))


def _web_tunnel():
    """The web page's tunnel (tunnel.py), as ag-cute-tunnels has it now; None: off."""
    from cutemusic import public
    return public.tunnel_status('web')


def _away(shares):
    """Away from home: the address given, the tunnel (asked of ag-cute-tunnels now), what the services tell."""
    from cutemusic import public
    settings = public._settings()
    tunnel = None
    if public.tunnel_on():
        tunnel = public.tunnel_status()
    return dict(public_url=settings.value('sharing/public_url', '', type=str), tunnel=tunnel,
                tunnels_installed=public.tunnels_command() is not None, tunnels_client=public._registered(),
                told=sorted({url for share in shares for url in share.get('public') or []}),
                urls=public.public_urls())


def _access_summary():
    from cutemusic import access
    data = access.load()
    states = [client['state'] for client in data['clients'].values()]
    return dict(approval=bool(data['approval']), known=len(states), pending=states.count('pending'),
                refused=states.count('denied') + states.count('revoked'))


def _urls(addresses, port):
    return ', '.join(f'http://{address}:{port}' for address in addresses) or f'http://127.0.0.1:{port} (no LAN address)'


def _status(as_json):
    config = _config()
    if as_json:
        print(json.dumps(config, indent=2))
        return 0 if config['shares'] else 3
    computer = config['computer']
    print(config['application'])
    print(f'  computer     {computer["owner"]}   ({computer["system"]}, {computer["machine"]}, Python {computer["python"]})')
    print(f'  config       {config["config_folder"]}')
    print(f'  music        {config["music_folder"]}   (the window\'s; --headless --music FOLDER: its own)')
    print(f'  shared as    {config["name"]}   (id {config["id"]})')
    print(f'  addresses    {", ".join(config["addresses"]) or "none on the LAN"}')
    print(f'  Bonjour      {"announced (python3-zeroconf)" if config["zeroconf"] else "not announced: no python3-zeroconf (the others connect by address)"}')
    headless = [share for share in config['shares'] if share.get('headless')]
    window = [share for share in config['shares'] if not share.get('headless')]
    systemd = config['systemd']
    unit = f'   (systemd --user {systemd["unit"]}: {systemd["state"]}, {systemd["enabled"]})' if systemd else ''
    print()
    if not headless:
        print(f'Service (ag-cute-music --headless): not running{unit}')
        if not config['shares'] and _listening(config['default_port']):
            print(f'  port {config["default_port"]} answers, but not with a status file: a version before --status? restart it')
    for share in headless:
        print(f'Service (ag-cute-music --headless): running{unit}')
        _print_share(share, config['addresses'])
    print()
    if not window:
        print('Window (File -> Share my library on the LAN): ' + ('not running' if not config['window_sharing'] else 'on, but not running now'))
    for share in window:
        print('Window (File -> Share my library on the LAN): sharing')
        _print_share(share, config['addresses'])
    approval = config['access']
    print()
    print(f'Access: approval {"on (only the clients approved)" if approval["approval"] else "off (anyone on the LAN)"}; '
          f'{approval["known"]} clients known, {approval["pending"]} waiting'
          + (' (--requests)' if approval['pending'] else '') + (f', {approval["refused"]} refused' if approval['refused'] else ''))
    _print_away(config)
    web = config['web']
    print()
    print(f'Web page (File -> Web libraries...): {"on" if web["on"] else "off"}, port {web["port"]}, '
          + (f'listening: {_urls(config["addresses"], web["port"])}' if web['listening'] else 'not listening (the window serves it)'))
    _print_tunnel(web['tunnel'], 'off (Web libraries...: Public address)', web['port'] if web['listening'] else None)
    return 0 if config['shares'] else 3


def _print_away(config):
    away = config['away']
    service_port = next((share['port'] for share in config['shares'] if share.get('headless')), None)
    print()
    print('Away from home (told to the clients on the LAN, tried when they are away):')
    print(f'  public URL   {away["public_url"] or "none (--public-url URL)"}')
    installed = ('ag-cute-tunnels ' + (f'client {away["tunnels_client"]}' if away['tunnels_client'] else 'installed, '
                 'this computer not a client yet')) if away['tunnels_installed'] else 'ag-cute-tunnels not installed'
    _print_tunnel(away['tunnel'], f'off (--tunnel; {installed})', service_port)
    if config['shares']:
        told = away['told']
        print(f'  told         {", ".join(told) if told else "nothing"}' +
              ('' if set(told) == set(away['urls']) else f'  (the service tells {", ".join(away["urls"]) or "nothing"} within 30 s)'))
    if away['urls'] and not config['access']['approval']:
        print('  WARNING      approval is off: anyone reaching the public address can use the library (--approval on)')


def _print_tunnel(tunnel, off, port):
    """A tunnel of ag-cute-tunnels (public.py): its state, address, whether its client runs here, its target (port:
    what it should be)."""
    if tunnel is None:
        print(f'  tunnel       {off}')
        return
    status = tunnel.get('status') or 'unknown'
    line = {'accepted': 'accepted', 'pending': 'waiting for the operator of the tunnels server to accept it',
            'rejected': 'rejected by the operator of the tunnels server',
            'missing': 'gone from the tunnels server (ask again: --tunnel, or the dialog)'}.get(status, status)
    print(f'  tunnel       {line}' + (f', via ag-cute-tunnels client {tunnel["client"]}' if tunnel.get('client') else ''))
    if tunnel.get('url'):
        print(f'  address      {tunnel["url"]}' + ('' if tunnel.get('tls_ended') or tunnel.get('tls') == 'terminate' else ' (no TLS)'))
    if tunnel.get('online') is not None and not tunnel.get('error'):
        print('  connected    ' + ('yes: the tunnel is up' + (f', {tunnel["visitors"]} visitors now' if tunnel.get('visitors') else '')
                                  if tunnel['online'] else 'NO: ag-cute-tunnels does not run here (ag-cute-tunnels --enable; '
                                  'ag-cute-tunnels --status)'))
    if tunnel.get('target'):
        mismatch = port is not None and tunnel['target'] != port
        print(f'  target       127.0.0.1:{tunnel["target"]}' + (f'  NOT THE PORT LISTENING ({port}): ask again' if mismatch else ''))
    if tunnel.get('error'):
        print(f'  checked      {_ago(tunnel.get("checked"))}; now: {tunnel["error"]}')


def _print_share(share, addresses):
    print(f'  pid          {share["pid"]}, since {_ago(share.get("started"))}, version {share.get("version")}')
    if share.get('config'):
        print(f'  settings     {share["config"]}')
    libraries = share.get('libraries') or [dict(name='', root=share.get('root'), tracks=share.get('tracks', 0))]
    width = max(len(library['name']) for library in libraries)
    for number, library in enumerate(libraries):
        progress = share.get('progress') or {}
        reading = (f'  (being read now: {progress.get("text")})' if progress.get('library') == library['name'] and progress.get('text')
                   else '  (being read now)') if share.get('scanning') == library['name'] else ''
        print(f'  {"libraries" if number == 0 else "":<12} ' + (f'{library["name"]:<{width}}  ' if library['name'] else '')
              + f'{library["root"]}  {library["tracks"]:,} tracks{reading}')
    print(f'  listening    port {share["port"]}' + (f': {_urls(addresses, share["port"])}' if share['listening'] else ': NOT ANSWERING'))
    scanned = share.get('scanned')
    line = f'{share.get("tracks", 0):,}' + (f' in {len(libraries)} libraries' if len(libraries) > 1 else '')
    if share.get('scanning'):
        line += ', being read now'
    elif share.get('headless'):
        line += f', read {_ago(scanned)}' if scanned else ', not read yet'
    rescan = share.get('rescan')
    if rescan is not None:
        line += f', again every {rescan:g} min' if rescan > 0 else ', only at start'
    print(f'  tracks       {line}')
    vu = share.get('levels')
    count = f'{share.get("levels_ready", 0):,} of {share["levels_total"]:,} ready' if share.get('levels_total') is not None else 'not counted yet'
    if vu:
        print(f'  VU levels    {count}, {vu["done"]:,} of {vu["total"]:,} of the rest being worked out (ag-cute-music --progress)')
    else:
        print(f'  VU levels    {count}' + (f', last pass {_ago(share["levels_made"])}' if share.get('levels_made') else ''))
    if share.get('clients') is None:
        print('  clients      unknown (not answering /clients: restart it on this version)')
    else:
        print(f'  clients      {share["clients"]} seen, {share["active"]} in the last {ACTIVE // 60} min (--clients)')


def _progress_line(share):
    """One service's scan, as a line: the library being read and what it is at, how long since the round began."""
    libraries = share.get('libraries') or []
    vu = share.get('levels')
    if not share.get('scanning') and vu:
        workers = f', {vu["workers"]} at a time (nice {vu.get("nice", 10)})' if vu.get('workers', 1) > 1 else ''
        minutes = (time.time() - vu['began']) / 60 if vu.get('began') else 0
        rate = vu['done'] / minutes if minutes > 0.1 else 0
        speed = f', {rate:.1f} a minute, {_duration((vu["total"] - vu["done"]) / rate * 60)} left' if rate else ''
        return f'VU levels: {vu["done"]:,} of {vu["total"]:,} songs worked out ahead{workers}{speed} ({vu.get("song")})'
    if not share.get('scanning'):
        total = sum(library.get('tracks', 0) for library in libraries)
        return (f'idle: {total:,} tracks in {len(libraries)} librar{"ies" if len(libraries) != 1 else "y"}, read '
                f'{_ago(share.get("scanned"))}; {_vu_count(share)}')
    names = [library['name'] for library in libraries]
    current = share['scanning']
    position = f' ({names.index(current) + 1} of {len(names)})' if current in names and len(names) > 1 else ''
    progress = share.get('progress') or {}
    text = progress.get('text') if progress.get('library') == current else ''
    started = share.get('started_scan')
    elapsed = f', {_duration(time.time() - started)} since the round began' if started else ''
    return f'{current}{position}: {text or "starting"}{elapsed}'


def _vu_count(share):
    """How many songs have their VU levels worked out (as the service last counted them)."""
    if share.get('levels_total') is None:
        return 'VU levels: not counted yet (after the scan)'
    return f'VU levels: {share.get("levels_ready", 0):,} of {share["levels_total"]:,} ready'


def _duration(seconds):
    seconds = int(seconds)
    return f'{seconds} s' if seconds < 120 else f'{seconds // 60} min' if seconds < 7200 else f'{seconds // 3600} h {seconds % 3600 // 60} min'


def _scan(names, as_json):
    """--scan: the headless service asked to read its libraries again (names: those), then followed (--progress)."""
    shares = [share for share in _shares() if share.get('headless')]
    if not shares:
        print('the service is not running (ag-cute-music --status)', file=sys.stderr)
        return 3
    failed = 0
    for share in shares:
        answer = _local(share, '/scan' + (f'?libraries={",".join(urllib.parse.quote(name) for name in names)}' if names else ''))
        if answer is None:
            print(f'the service (pid {share["pid"]}) does not answer /scan: restart it on this version', file=sys.stderr)
            failed = 1
        elif not answer.get('ok'):
            print(answer.get('message') or 'refused', file=sys.stderr)
            failed = 1
        else:
            print(f'reading {", ".join(answer.get("libraries") or [])}')
    if failed:
        return failed
    time.sleep(1)       # its status file written
    return _progress(as_json)


def _progress(as_json):
    """--progress: the headless service's scan, every 2 s until done (not a terminal, or --json: once)."""
    shares = [share for share in _shares() if share.get('headless')]
    if not shares:
        print('the service is not running (ag-cute-music --status)')
        return 3
    if as_json or not sys.stdout.isatty():
        if as_json:
            print(json.dumps([dict(pid=share['pid'], scanning=share.get('scanning'), progress=share.get('progress'),
                                   libraries=share.get('libraries'), scanned=share.get('scanned')) for share in shares], indent=1))
        else:
            for share in shares:
                print(_progress_line(share))
        return 0
    try:
        while True:
            shares = [share for share in _shares() if share.get('headless')]
            if not shares:
                print('\r\033[Kthe service stopped')
                return 3
            line = '; '.join(_progress_line(share) for share in shares)
            print(f'\r\033[K{line[:max(20, shutil.get_terminal_size().columns - 1)]}', end='', flush=True)
            if not any(share.get('scanning') or share.get('levels') for share in shares):
                print()
                return 0
            time.sleep(2)
    except KeyboardInterrupt:
        print()
        return 0


def _device(agent):
    """What the User-Agent says the client is."""
    agent = agent or ''
    if agent.startswith('AGCuteMusic/'):
        return f'AG CuteMusic {agent.split("/", 1)[1].split()[0]}'
    if 'okhttp' in agent or 'ExoPlayer' in agent or 'Android' in agent:
        return 'Android (AG CuteMusic mobile)'
    if 'CFNetwork' in agent or 'Darwin' in agent or 'AppleCoreMedia' in agent:
        return 'iOS / macOS (AG CuteMusic mobile)'
    if 'GStreamer' in agent:
        return 'GStreamer'
    return agent.split()[0] if agent else ''


def _known():
    """Every client: those in access.json (numbered), with what the running services saw of them since they started
    (summed over the services), and this computer's own requests (not numbered); the most recent first."""
    from cutemusic import access
    data = access.load()
    clients = {key: dict(entry, key=key, requests=0, files=0, bytes=0, refused=0, last=None, file=None, file_at=None, agent='',
                         seen_by=[]) for key, entry in data['clients'].items()}
    for share in _shares():
        live = _local(share, '/clients') if share['listening'] else None
        for item in live or []:
            local = item.get('address') in ('127.0.0.1', '::1', '::ffff:127.0.0.1') and not item['key'].startswith('id:')
            client = clients.setdefault(item['key'], dict(key=item['key'], number=None, state='local' if local else 'unknown', name='', device='', address='',
                                                          first=item['first'], requests=0, files=0, bytes=0, refused=0, last=None,
                                                          file=None, file_at=None, agent='', seen_by=[]))
            for what in ('requests', 'files', 'bytes', 'refused'):
                client[what] += item.get(what) or 0
            client['seen_by'].append(share['port'])
            client['agent'] = item.get('agent') or client['agent']
            client['address'] = item.get('address') or client['address']
            client['name'] = client['name'] or item.get('name') or ''
            client['device'] = client['device'] or item.get('device') or ''
            if (item.get('file_at') or 0) > (client['file_at'] or 0):
                client['file'], client['file_at'] = item['file'], item['file_at']
            client['last'] = max(client['last'] or 0, item['last'])
    return data, sorted(clients.values(), key=lambda client: (-(client['last'] or 0), client.get('number') or 0))


def _clients(as_json):
    data, clients = _known()
    if as_json:
        print(json.dumps(dict(approval=bool(data['approval']), clients=clients), indent=1))
        return 0
    print(f'Approval {"on: only the clients approved" if data["approval"] else "off: anyone on the LAN but those denied or revoked"}'
          f' (--approval {"off" if data["approval"] else "on"})')
    if not _shares():
        print('no library shared here now (ag-cute-music --status): what was seen is lost when a service stops')
    if not clients:
        print('no clients yet')
        return 0
    print()
    _clients_table(clients, data['approval'])
    return 0


def _device_text(client):
    """What the client is, without its name repeated (phones before 2.0.0 told their model in both)."""
    device, name = client.get('device') or _device(client.get('agent')), (client.get('name') or '').strip()
    if name and device:
        parts = [part.strip() for part in device.split(',')]
        kept = [part for part in parts if name.lower() not in part.lower()]
        device = ', '.join(kept or parts)
    return device


def _access(client, approval):
    state = client['state']
    if state == 'local':
        return 'this computer'
    if state == 'unknown':
        return 'not known'      # forgotten, not back since
    if state == 'seen':
        return 'allowed' if not approval else 'not approved'
    return state


def _clients_table(clients, approval):
    rows = []
    for client in clients:
        last = (_ago(client['last']) + (' *' if time.time() - client['last'] < ACTIVE else '')) if client['last'] else ''
        song = os.path.splitext(os.path.basename(client['file']))[0] if client.get('file') else ''
        rows.append((str(client['number']) if client.get('number') else '-', _access(client, approval), client['name'] or '',
                     _rights(client), _device_text(client), client['address'] or '', _ago(client['first']), last,
                     f'{client["requests"]:,}' if client['seen_by'] else '', f'{client["files"]:,}' if client['seen_by'] else '',
                     _size(client['bytes']) if client['seen_by'] else '', song))
    headers = ('#', 'Access', 'Name', 'Rights', 'Device', 'Address', 'First seen', 'Last seen', 'Requests', 'Songs', 'Sent', 'Last song')
    used = [column for column in range(len(headers)) if column < 2 or any(row[column] for row in rows)]
    widths = {column: max(len(headers[column]), *(len(row[column]) for row in rows)) for column in used}
    right = {0, 8, 9, 10}

    def line(cells):
        return '  ' + '  '.join(cells[column].rjust(widths[column]) if column in right else cells[column].ljust(widths[column])
                                for column in used).rstrip()
    print(line(headers))
    print(line(['-' * widths.get(column, 0) for column in range(len(headers))]))
    for row in rows:
        print(line(row))
    print(f'\n  * active: seen in the last {ACTIVE // 60} min. Last seen and the counts: since the service started.')
    print('  --approve N   --deny N   --revoke N   --forget N   --write N   --read-only N')


def _rights(client):
    """read only, can change (write rights: tags, rename), or nothing to say (this computer: always; not known)."""
    if client.get('state') in ('local', 'unknown'):
        return ''
    return 'can change' if client.get('write') else 'read only'


def _requests(as_json):
    from cutemusic import access
    data = access.load()
    waiting = sorted(((key, entry) for key, entry in data['clients'].items() if entry['state'] == 'pending'),
                     key=lambda item: item[1]['first'])
    if as_json:
        print(json.dumps([dict(entry, key=key) for key, entry in waiting], indent=1))
        return 0
    if not data['approval']:
        print('approval is off: no client waits (--approval on)')
    if not waiting:
        print('no requests waiting')
    for key, entry in waiting:
        print(f'  [{entry["number"]}] {entry["name"] or entry["address"]}' + (f' ({entry["device"]})' if entry['device'] else '')
              + f' from {entry["address"]}, {_ago(entry["first"])}   (--approve {entry["number"]} or --deny {entry["number"]})')
    return 0


def _who(entry):
    return f'{entry["number"]} ({entry["name"] or entry["address"]})'


def _approval_for_public():
    from cutemusic import access
    if access.load()['approval']:
        return
    approved = access.set_approval(True)
    print('approval on: with a public address only the clients approved may use the library (--approval off: anyone)')
    for entry in approved:
        print(f'  {_who(entry)}: approved (seen before)')


def _public(options):
    """--public-url, --tunnel, --no-tunnel; 1 when one failed."""
    from cutemusic import public
    failed = 0
    if options.public_url is not None:
        settings = public._settings()
        if options.public_url.lower() in ('', 'none', 'off'):
            settings.remove('sharing/public_url')
            print('no public URL')
        else:
            url = public.normalized(options.public_url)
            if not url:
                print(f'{options.public_url}: not an address (http(s)://host[:port])', file=sys.stderr)
                return 1
            settings.setValue('sharing/public_url', url)
            print(f'public URL: {url}')
            _approval_for_public()
        settings.sync()
    if options.no_public_tunnel:
        try:
            print('tunnel given up' if public.release() else 'tunnel off')
        except RuntimeError as e:
            print(f'tunnel off here; at the tunnels server: {e}', file=sys.stderr)
            failed = 1
    elif options.public_tunnel is not None:
        port = options.public_tunnel or next((share['port'] for share in _shares() if share.get('headless')), None)
        if port is None:
            from cutemusic.sharing import PORT
            port = PORT
        try:
            state = public.register(int(port))
        except (RuntimeError, ValueError) as e:
            print(str(e), file=sys.stderr)
            return 1
        if state.get('status') == 'accepted':
            print(f'tunnel accepted: {state["url"]} -> 127.0.0.1:{port}')
        elif state.get('status') == 'pending':
            print('tunnel requested: waiting for the operator of the tunnels server to accept it (the service learns its '
                  'address when accepted; ag-cute-music --status)')
        else:
            print(f'tunnel {state.get("status")}: {state.get("message") or ""}'.rstrip(': '), file=sys.stderr)
            failed = 1
        if state.get('status') in ('accepted', 'pending'):
            _approval_for_public()
    if options.public_url is not None or options.public_tunnel is not None or options.no_public_tunnel:
        if any(share.get('headless') for share in _shares()):
            print('the service tells its clients within 30 s')
    return failed


def _answer(options):
    """--approval, --approve, --deny, --revoke, --write, --read-only, --forget; 1 when one failed."""
    from cutemusic import access
    failed = 0
    if options.approval is not None:
        if options.approval == 'show':
            on = access.load()['approval']
            print(f'approval {"on: only the clients approved" if on else "off: anyone on the LAN but those denied or revoked"}')
        else:
            approved = access.set_approval(options.approval == 'on')
            print(f'approval {options.approval}')
            for entry in approved:
                print(f'  {_who(entry)}: approved (seen before)')
    for value, state, allowed_from, done in ((options.approve, 'approved', None, 'can use the library'),
                                             (options.deny, 'denied', ('pending',), 'refused'),
                                             (options.revoke, 'revoked', ('seen', 'approved', 'pending'), 'refused from now on')):
        if value is None:
            continue
        try:
            entry = access.set_state(value, state, allowed_from)
            print(f'{_who(entry)}: {done}')
        except access.AccessError as e:
            print(str(e), file=sys.stderr)
            failed = 1
    for value, write in ((options.write, True), (options.read_only, False)):
        if value is None:
            continue
        try:
            entry = access.set_write(value, write)
            print(f'{_who(entry)}: ' + ('can change the songs (tags, names)' if write else 'read only'))
        except access.AccessError as e:
            print(str(e), file=sys.stderr)
            failed = 1
    if options.forget is not None:
        try:
            gone = access.forget(options.forget)
            for entry in gone:
                print(f'{_who(entry)}: forgotten')
            if str(options.forget) == 'all':
                on = access.load()['approval']
                print(f'{len(gone)} clients forgotten; ' + ('approval is on: each one asks again (--requests, --approve N)'
                                                            if on else 'approval is off: each one is let in again (--approval on)'))
        except access.AccessError as e:
            print(str(e), file=sys.stderr)
            failed = 1
    return failed


def main(arguments=None):
    arguments = sys.argv[1:] if arguments is None else arguments
    parser = argparse.ArgumentParser(prog='ag-cute-music', description=__doc__.split('\n', 1)[0],
                                     epilog=__doc__.split('\n', 1)[1], formatter_class=argparse.RawDescriptionHelpFormatter,
                                     usage='ag-cute-music [FILE...] | --status | --scan [LIBRARY...] | --progress | --clients | --requests | --approval [on|off] | '
                                           '--approve N | --deny N | --revoke N | --headless [...]  [--json]')
    parser.add_argument('--status', '--show-config', dest='status', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--clients', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--progress', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--scan', nargs='*', metavar='LIBRARY', help=argparse.SUPPRESS)
    parser.add_argument('--json', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--approval', nargs='?', const='show', choices=('on', 'off', 'show'), help=argparse.SUPPRESS)
    parser.add_argument('--requests', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--approve', metavar='N', help=argparse.SUPPRESS)
    parser.add_argument('--deny', metavar='N', help=argparse.SUPPRESS)
    parser.add_argument('--revoke', metavar='N', help=argparse.SUPPRESS)
    parser.add_argument('--forget', metavar='N', help=argparse.SUPPRESS)
    parser.add_argument('--write', metavar='N', help=argparse.SUPPRESS)
    parser.add_argument('--read-only', metavar='N', help=argparse.SUPPRESS)
    parser.add_argument('--public-url', metavar='URL', help=argparse.SUPPRESS)
    parser.add_argument('--tunnel', '--public-tunnel', dest='public_tunnel', nargs='?', const=0, type=int, metavar='PORT',
                        help=argparse.SUPPRESS)
    parser.add_argument('--no-tunnel', '--no-public-tunnel', dest='no_public_tunnel', action='store_true', help=argparse.SUPPRESS)
    options = parser.parse_args(arguments)
    if options.public_url is not None or options.public_tunnel is not None or options.no_public_tunnel:
        failed = _public(options)
        if options.status:
            _status(options.json)
        return failed
    if any(value is not None for value in (options.approval, options.approve, options.deny, options.revoke, options.forget,
                                           options.write, options.read_only)):
        failed = _answer(options)
        if options.requests:
            _requests(options.json)
        if options.clients:
            _clients(options.json)
        return failed
    if options.scan is not None:
        return _scan(options.scan, options.json)
    if options.progress:
        return _progress(options.json)
    if options.requests:
        return _requests(options.json)
    if options.clients:
        return _clients(options.json)
    if options.status or options.json:
        return _status(options.json)
    parser.print_help()
    return 0
