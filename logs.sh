#!/bin/sh
# Follow the logs of the other AG CuteMusic instances on the LAN into ~/.ag-cute-music/logs/<id>/console.log, so
# they can be tailed (and read) here; <id> is the instance's id (the player's dev=, the library's id), with a link
# ~/.ag-cute-music/logs/<name> -> <id> and its name and address in <id>/info.
#
#   ./logs.sh                  the instances found on the LAN (Bonjour: _agcuteplayer._tcp, _agcutemusic._tcp),
#                              looked for again every minute; this computer's own left out
#   ./logs.sh HOST...          these hosts only (name or address), no discovery (their logs under logs/<HOST>/)
#   tail -f ~/.ag-cute-music/logs/*/console.log
#
# Each one is followed over ssh (a key, no password; the user from ~/.ssh/config), its ~/.ag-cute-music/console.log
# (the log, tracebacks, Qt: the headless service's too), the last 200 lines first, then as they come; ssh again
# 5 s after the connection drops. Discovery needs python3-zeroconf (pip install zeroconf). Ctrl-C stops them all.

exec python3 - "$@" <<'PYTHON'
import os, re, signal, socket, subprocess, sys, threading, time

CONFIG = os.path.expanduser('~/.ag-cute-music')
LOGS = os.path.join(CONFIG, 'logs')
SERVICES = ['_agcuteplayer._tcp.local.', '_agcutemusic._tcp.local.']
REMOTE = 'tail -n {back} -F ~/.ag-cute-music/console.log'
followed = {}           # id: thread
stopping = threading.Event()


def own_id():
    try:
        text = open(os.path.join(CONFIG, 'ui.conf')).read()
        match = re.search(r'^\[sharing\][^\[]*?^id=(\S+)', text, re.M | re.S)
        return match.group(1) if match else None
    except OSError:
        return None


def say(text):
    print(time.strftime('%H:%M:%S'), text, flush=True)


def follow(identifier, name, host):
    folder = os.path.join(LOGS, identifier)
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, 'info'), 'w') as f:
        f.write(f'name {name}\nhost {host}\n')
    link = os.path.join(LOGS, re.sub(r'[^\w.-]', '_', name))
    if name != identifier and not os.path.exists(link):
        try:
            os.symlink(identifier, link)
        except OSError:
            pass
    log = os.path.join(folder, 'console.log')
    say(f'following {name} ({identifier}) on {host} into {log}')
    back = 200
    while not stopping.is_set():
        with open(log, 'ab') as out:
            process = subprocess.Popen(['ssh', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
                                        host, REMOTE.format(back=back)], stdin=subprocess.DEVNULL, stdout=out, stderr=out)
            while process.poll() is None and not stopping.is_set():
                time.sleep(0.5)
            if process.poll() is None:
                process.terminate()
            back = 0
            if not stopping.is_set():
                out.write(f'{time.strftime("%Y-%m-%d %H:%M:%S")} [logs.sh] connection to {host} lost: again in 5 s\n'.encode())
        stopping.wait(5)


def start(identifier, name, host):
    if identifier in followed:
        return
    thread = followed[identifier] = threading.Thread(target=follow, args=(identifier, name, host), daemon=True)
    thread.start()


def discover():
    try:
        import zeroconf
    except ImportError:
        sys.exit('no python3 zeroconf: pip install zeroconf, or name the hosts (./logs.sh HOST...)')
    own = own_id()

    class Listener(object):
        def add_service(self, zc, kind, name):
            info = zc.get_service_info(kind, name, timeout=3000)
            if info is None or not info.parsed_addresses():
                return
            properties = {key.decode(): (value or b'').decode() for key, value in (info.properties or {}).items()}
            identifier = properties.get('dev') or properties.get('id')
            if not identifier or identifier == own or properties.get('version') == 'mobile':
                return          # (a phone: no ssh there, its logs from release-logs.sh)
            start(identifier, properties.get('name') or name.split('.')[0], info.parsed_addresses()[0])

        def update_service(self, zc, kind, name):
            self.add_service(zc, kind, name)

        def remove_service(self, zc, kind, name):
            pass        # (followed on: ssh tries again till it is back)

    zc = zeroconf.Zeroconf()
    zeroconf.ServiceBrowser(zc, SERVICES, Listener())
    say('looking for AG CuteMusic instances on the LAN (Ctrl-C stops)')
    return zc


signal.signal(signal.SIGTERM, lambda *args: stopping.set())
zc = None
if sys.argv[1:]:
    for host in sys.argv[1:]:
        start(host, host, host)
else:
    zc = discover()
try:
    while not stopping.is_set():
        stopping.wait(1)
except KeyboardInterrupt:
    pass
stopping.set()
if zc is not None:
    zc.close()
time.sleep(1)
PYTHON
