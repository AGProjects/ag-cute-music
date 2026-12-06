"""AG CuteMusic from a shell, for a computer without a display (the NAS): what is shared and who uses it.

  ag-cute-music                             the window (with files or folders: those played)
  ag-cute-music --status                    this computer, the music folder, the libraries it shares (the headless
                                            service, the window's), the port each listens on and its addresses,
                                            the tracks, the last scan, the clients; the web page (--show-config:
                                            the same)
  ag-cute-music --clients                   the computers and phones known to the libraries shared here: their
                                            number, access, name, device, address; since the service started: first
                                            and last seen, requests, songs, bytes sent, the song fetched last
  ag-cute-music --approval [on|off]         who may use them: off (the default): anyone on the LAN but those
                                            denied or revoked; on: only those approved (turned on: the clients seen
                                            so far approved); without on|off: as it is
  ag-cute-music --requests                  the clients waiting for approval (approval on)
  ag-cute-music --approve N | --deny N      a client's request answered (N: its number, --requests, --clients)
  ag-cute-music --revoke N                  client N refused from now on, approval on or off (--approve N: back)
  ag-cute-music --headless [--music FOLDER] [--name NAME] [--port PORT] [--rescan MINUTES]
                                            the service: the music folder shared on the LAN with no window
                                            (cutemusic.headless; port 47100 by default, another free one when
                                            taken; rescanned every 60 minutes, 0: only at start)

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
import urllib.request


__all__ = ['main', 'wants_cli', 'OPTIONS']


OPTIONS = ('--status', '--show-config', '--clients', '--json', '--approval', '--requests', '--approve', '--deny', '--revoke')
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


def _local(port, endpoint, timeout=5):
    """GET http://127.0.0.1:port/endpoint (no proxy): its JSON, None when it does not answer it."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f'http://127.0.0.1:{port}{endpoint}', timeout=timeout) as answer:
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
        clients = _local(share['port'], '/clients') if share['listening'] else None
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
        web=dict(on=util.settings().value('web/on', False, type=bool), port=web_port, listening=_listening(web_port)),
        window_sharing=util.settings().value('sharing/on', False, type=bool),
        access=_access_summary())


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
    web = config['web']
    print()
    print(f'Web page (File -> Web libraries...): {"on" if web["on"] else "off"}, port {web["port"]}, '
          + (f'listening: {_urls(config["addresses"], web["port"])}' if web['listening'] else 'not listening (the window serves it)'))
    return 0 if config['shares'] else 3


def _print_share(share, addresses):
    print(f'  pid          {share["pid"]}, since {_ago(share.get("started"))}, version {share.get("version")}')
    print(f'  folder       {share.get("root")}')
    print(f'  listening    port {share["port"]}' + (f': {_urls(addresses, share["port"])}' if share['listening'] else ': NOT ANSWERING'))
    scanned = share.get('scanned')
    line = f'{share.get("tracks", 0):,}'
    if share.get('scanning'):
        line += ', being read now'
    elif share.get('headless'):
        line += f', read {_ago(scanned)}' if scanned else ', not read yet'
    rescan = share.get('rescan')
    if rescan is not None:
        line += f', again every {rescan:g} min' if rescan > 0 else ', only at start'
    print(f'  tracks       {line}')
    if share.get('clients') is None:
        print('  clients      unknown (not answering /clients: restart it on this version)')
    else:
        print(f'  clients      {share["clients"]} seen, {share["active"]} in the last {ACTIVE // 60} min (--clients)')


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
        live = _local(share['port'], '/clients') if share['listening'] else None
        for item in live or []:
            client = clients.setdefault(item['key'], dict(key=item['key'], number=None, state='local', name='', device='', address='',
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


def _access(client, approval):
    state = client['state']
    if state == 'local':
        return 'this computer'
    if state == 'seen':
        return 'allowed' if not approval else 'not approved'
    return state


def _clients_table(clients, approval):
    rows = []
    for client in clients:
        last = (_ago(client['last']) + (' *' if time.time() - client['last'] < ACTIVE else '')) if client['last'] else ''
        song = os.path.splitext(os.path.basename(client['file']))[0] if client.get('file') else ''
        rows.append((str(client['number']) if client.get('number') else '-', _access(client, approval), client['name'] or '',
                     client['device'] or _device(client['agent']), client['address'] or '', _ago(client['first']), last,
                     f'{client["requests"]:,}' if client['seen_by'] else '', f'{client["files"]:,}' if client['seen_by'] else '',
                     _size(client['bytes']) if client['seen_by'] else '', song))
    headers = ('#', 'Access', 'Name', 'Device', 'Address', 'First seen', 'Last seen', 'Requests', 'Songs', 'Sent', 'Last song')
    used = [column for column in range(len(headers)) if column < 2 or any(row[column] for row in rows)]
    widths = {column: max(len(headers[column]), *(len(row[column]) for row in rows)) for column in used}
    right = {0, 7, 8, 9}

    def line(cells):
        return '  ' + '  '.join(cells[column].rjust(widths[column]) if column in right else cells[column].ljust(widths[column])
                                for column in used).rstrip()
    print(line(headers))
    print(line(['-' * widths.get(column, 0) for column in range(len(headers))]))
    for row in rows:
        print(line(row))
    print(f'\n  * active: seen in the last {ACTIVE // 60} min. Last seen and the counts: since the service started.')
    print('  --approve N   --deny N   --revoke N')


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


def _answer(options):
    """--approval, --approve, --deny, --revoke; 1 when one failed."""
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
    return failed


def main(arguments=None):
    arguments = sys.argv[1:] if arguments is None else arguments
    parser = argparse.ArgumentParser(prog='ag-cute-music', description=__doc__.split('\n', 1)[0],
                                     epilog=__doc__.split('\n', 1)[1], formatter_class=argparse.RawDescriptionHelpFormatter,
                                     usage='ag-cute-music [FILE...] | --status | --clients | --requests | --approval [on|off] | '
                                           '--approve N | --deny N | --revoke N | --headless [...]  [--json]')
    parser.add_argument('--status', '--show-config', dest='status', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--clients', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--json', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--approval', nargs='?', const='show', choices=('on', 'off', 'show'), help=argparse.SUPPRESS)
    parser.add_argument('--requests', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--approve', metavar='N', help=argparse.SUPPRESS)
    parser.add_argument('--deny', metavar='N', help=argparse.SUPPRESS)
    parser.add_argument('--revoke', metavar='N', help=argparse.SUPPRESS)
    options = parser.parse_args(arguments)
    if any(value is not None for value in (options.approval, options.approve, options.deny, options.revoke)):
        failed = _answer(options)
        if options.requests:
            _requests(options.json)
        if options.clients:
            _clients(options.json)
        return failed
    if options.requests:
        return _requests(options.json)
    if options.clients:
        return _clients(options.json)
    if options.status or options.json:
        return _status(options.json)
    parser.print_help()
    return 0
