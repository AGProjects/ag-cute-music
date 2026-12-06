"""The library shared here reachable when its clients are away from home: its public addresses, told to the clients
on the LAN (/info and /library: "public", a list; only to the clients allowed, access.py: never to one waiting for
approval, nor in the Bonjour announcement), which keep them and try them when the library is not where they left it.

Two ways, both kept in ui.conf (sharing/...) and changed from the command line (cli.py):
- sharing/public_url: an address given by hand (--public-url URL; a port forwarded on the router, say);
- sharing/tunnel: a public port of ag-cute-tunnels (--tunnel), when it is installed and this computer is one of
  its clients (registered, its --run service up): application "music" tunnelled to the service's port, its TLS
  ended at the tunnels' server (https://<its host>:<port>). The address learned is kept (sharing/tunnel_url) and
  checked again by the service every CHECK s (a request accepted later by the operator, a port changed).

The web page (web.py: File -> Web libraries...) gets a tunnel of its own the same way, device "web" of the same
application (settings web/tunnel...), while it is on in that dialog: KINDS.

Away from home the clients come through the tunnel from 127.0.0.1: with the tunnel on, this computer is no longer
trusted as itself (sharing.py), and approval is turned on with it (access.py).
"""

import json
import os
import shutil
import socket
import subprocess
import time

from cutemusic import util


__all__ = ['public_urls', 'tunnels_command', 'register', 'release', 'query_tunnel', 'remember', 'tunnel_status', 'tunnel_url',
           'APPLICATION', 'KINDS', 'CHECK']


APPLICATION = 'music'       # the tunnel's application (ag-cute-tunnels --application)
KINDS = {       # the tunnels: their device (ag-cute-tunnels --device), description
    'library': dict(device='', description='AG CuteMusic library'),
    'web': dict(device='web', description='AG CuteMusic web page'),
}
CHECK = 600         # s between two looks at the tunnel, by the service
TIMEOUT = 30
CLIENT_CONFIG = os.path.join(os.environ.get('XDG_CONFIG_HOME') or os.path.expanduser('~/.config'), 'ag-cute-tunnels', 'client.json')


def _settings():
    settings = util.settings()
    settings.sync()         # changed by another process (the command line, the service)
    return settings


def public_urls():
    """The public addresses told to the clients: the one given by hand first, then the tunnel's."""
    settings = _settings()
    urls = [settings.value('sharing/public_url', '', type=str).strip(), tunnel_url('library')]
    found = []
    for url in urls:
        if url and url not in found:
            found.append(url.rstrip('/'))
    return found


def tunnel_on(kind='library'):
    return _settings().value('sharing/tunnel' if kind == 'library' else 'web/tunnel/on', False, type=bool)


def _key(kind, what):
    """The setting of a tunnel: library: sharing/tunnel_<what>; web: web/tunnel/<what>."""
    return f'sharing/tunnel_{what}' if kind == 'library' else f'web/tunnel/{what}'


def normalized(url):
    """A public address as given (host, host:port, http(s)://host[:port]) -> http(s)://host:port; '' when not one."""
    from urllib.parse import urlsplit
    url = url.strip().rstrip('/')
    if not url:
        return ''
    parts = urlsplit(url if '://' in url else 'http://' + url)
    try:
        port = parts.port
    except ValueError:
        return ''
    if parts.scheme not in ('http', 'https') or not parts.hostname or parts.path or parts.query:
        return ''
    host = f'[{parts.hostname}]' if ':' in parts.hostname else parts.hostname
    return f'{parts.scheme}://{host}:{port or (443 if parts.scheme == "https" else 47100)}'


def tunnels_command():
    """ag-cute-tunnels: installed (/usr/bin), else a checkout beside this one (~/work/ag-cute-tunnels); None."""
    found = shutil.which('ag-cute-tunnels')
    if found:
        return [found]
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
    script = os.path.join(root, 'ag-cute-tunnels', 'bin', 'ag-cute-tunnels')
    return [script] if os.path.isfile(script) else None


def _registered():
    """This computer's name as a client of ag-cute-tunnels (its configuration), None when it is not one."""
    try:
        with open(CLIENT_CONFIG) as f:
            config = json.load(f)
    except (OSError, ValueError):
        return None
    return config.get('name') if config.get('client') else None


def _run(arguments, timeout=TIMEOUT):
    """ag-cute-tunnels with arguments: (exit code, its JSON answer or None, what it said on stderr)."""
    command = tunnels_command()
    if command is None:
        return 127, None, 'ag-cute-tunnels is not installed'
    try:
        done = subprocess.run(command + arguments + ['--json'], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return 124, None, f'ag-cute-tunnels did not answer in {timeout} s'
    except OSError as e:
        return 126, None, str(e)
    try:
        answer = json.loads(done.stdout) if done.stdout.strip() else None
    except ValueError:
        answer = None
    return done.returncode, answer, (done.stderr.strip().splitlines() or [''])[-1]


def _url(tunnel):
    if not tunnel or tunnel.get('status') != 'accepted' or not tunnel.get('port'):
        return ''
    scheme = 'https' if tunnel.get('tls') == 'terminate' or tunnel.get('tls_ended') else 'http'
    return f'{scheme}://{tunnel.get("host")}:{tunnel["port"]}'


def _remember(state, kind='library'):
    """The tunnel's state as last seen (JSON), and its address when it has one."""
    settings = _settings()
    state = dict(state, checked=time.time())
    settings.setValue(_key(kind, 'state'), json.dumps(state))
    if state.get('url'):
        settings.setValue(_key(kind, 'url'), state['url'])
    settings.sync()
    return state


def last_state(kind='library'):
    try:
        return json.loads(_settings().value(_key(kind, 'state'), '', type=str) or 'null')
    except ValueError:
        return None


def tunnel_url(kind='library'):
    """The tunnel's public address as last learned ('' none, or the tunnel off)."""
    return _settings().value(_key(kind, 'url'), '', type=str) if tunnel_on(kind) else ''


def request_tunnel(port, kind='library'):
    """A public port asked of ag-cute-tunnels for this computer's port (no settings touched: from any thread): its
    answer (RuntimeError: why not). Asked again: the same tunnel, its target changed when the port did."""
    name = _registered()
    if tunnels_command() is None:
        raise RuntimeError('ag-cute-tunnels is not installed (apt install ag-cute-tunnels, or ~/work/ag-cute-tunnels)')
    if name is None:
        raise RuntimeError('this computer is not a client of ag-cute-tunnels yet: ag-cute-tunnels --register '
                           f'{socket.gethostname().split(".")[0]} --application ssh (once; then --enable for its service)')
    device = KINDS[kind]['device']
    code, answer, said = _run(['--register', name, '--application', APPLICATION] + (['--device', device] if device else []) +
                              ['--target', f'127.0.0.1:{port}', '--tls', 'terminate', '--description', KINDS[kind]['description']])
    if answer is None:
        raise RuntimeError(said or f'ag-cute-tunnels failed ({code})')
    return dict(answer, client=name)


def registered(answer, port, kind='library'):
    """request_tunnel()'s answer kept; the tunnel's state."""
    settings = _settings()
    if kind == 'library':
        settings.setValue('sharing/tunnel', answer.get('status') in ('accepted', 'pending'))
    settings.setValue(_key(kind, 'port'), port)
    state = dict(status=answer.get('status'), host=answer.get('host'), port=answer.get('port'), tls='terminate', target=port,
                 online=None, message=answer.get('message') or '', client=answer.get('client'))
    state['url'] = _url(state)
    return _remember(state, kind)


def register(port, kind='library'):
    """--tunnel: request_tunnel() and registered()."""
    return registered(request_tunnel(port, kind), port, kind)


def release_tunnel(kind='library'):
    """The tunnel given up at the server (no settings touched: from any thread); False when there was no client."""
    name = _registered()
    if name is None or tunnels_command() is None:
        return False
    device = KINDS[kind]['device']
    code, _, said = _run(['--deregister', name, '--application', APPLICATION] + (['--device', device] if device else []))
    if code != 0:
        raise RuntimeError(said or f'ag-cute-tunnels failed ({code})')
    return True


def forget(kind='library'):
    """The tunnel off here (its settings)."""
    settings = _settings()
    settings.setValue('sharing/tunnel' if kind == 'library' else 'web/tunnel/on', False)
    settings.remove(_key(kind, 'url'))
    settings.remove(_key(kind, 'state'))
    settings.sync()


def release(kind='library'):
    """--no-tunnel: forget() and release_tunnel()."""
    forget(kind)
    return release_tunnel(kind)


def query_tunnel(kind='library'):
    """The tunnel as ag-cute-tunnels has it now (asked of its server; no settings touched: from any thread): status,
    host, port, url, online (its --run connected), target...; error set when it cannot be asked."""
    code, answer, said = _run(['--status'])
    if answer is None:
        return dict(error=said or f'ag-cute-tunnels failed ({code})')
    device = KINDS[kind]['device']
    tunnel = next((t for t in answer.get('tunnels') or []
                   if t.get('purpose') == APPLICATION and (t.get('device') or '') == device), None)
    if tunnel is None:
        return dict(status='missing', url='', message=f'no "{APPLICATION}{"/" + device if device else ""}" tunnel at the '
                    'tunnels server any more')
    target = (tunnel.get('target') or '').rpartition(':')[2]
    state = dict(status=tunnel.get('status'), host=tunnel.get('host'), port=tunnel.get('port'), tls=tunnel.get('tls') or '',
                 tls_ended=bool(tunnel.get('tls_ended')), online=bool(tunnel.get('online')),
                 target=int(target) if target.isdigit() else None, visitors=tunnel.get('visitors') or 0,
                 last_used=tunnel.get('last_used'), client=_registered())
    state['url'] = _url(state)
    return state


def remember(state, kind='library'):
    """A state from query_tunnel() kept (the last one with error set: the last seen, with that error); the kept one."""
    if state.get('error'):
        return dict(last_state(kind) or {}, error=state['error'])
    return _remember(state, kind)


def tunnel_status(kind='library'):
    """query_tunnel(), remembered; None: no tunnel set."""
    if not tunnel_on(kind):
        return None
    return remember(query_tunnel(kind), kind)
