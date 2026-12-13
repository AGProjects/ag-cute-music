"""Who may use the library shared on the LAN (sharing.py): ~/.ag-cute-music/sharing/access.json, read by the
server at each request (when it changed), changed by it (a client seen first) and by the command line (cli.py:
--approval, --approve, --deny, --revoke).

A client is known by the id it sends (the desktop: header X-AGCuteMusic-Client-Id, its installation's id; the
phone: ?client=<id> on every URL, its players fetching without our headers), else by its address. Each gets a number
when first seen, and a state:
    seen        seen while approval was off: may use it while approval stays off
    pending     asked while approval is on: refused until --approve N
    approved    may use it
    denied      refused (--deny N on a request)
    revoked     refused (--revoke N), approval on or off
Approval off (the default, as before): every client but the denied and revoked ones. Approval on: only the approved
ones. Turning it on approves the clients seen so far (the computers and phones that used it already). This computer
(127.0.0.1) is never refused; /info answers everyone (the clients tell why they are refused).

Rights, as AG CutePhotos' (cutephotos/pair.py): a client reads only (browse, play, fetch) until given write rights
(--write N, --read-only N): then it may also change the files (sharing.py POST /tags, /rename). This computer always
may; a client refused may not, whatever its rights.
"""

import json
import os
import time

try:
    import fcntl
except ImportError:         # Windows: no lock (only the server writes there, in practice)
    fcntl = None


__all__ = ['PATH', 'load', 'change', 'allowed', 'can_write', 'set_write', 'seen', 'AccessError', 'STATES']


PATH = os.path.join(os.path.expanduser('~/.ag-cute-music'), 'sharing', 'access.json')       # util.CONFIG_DIR/sharing
STATES = ('seen', 'pending', 'approved', 'denied', 'revoked')

_cache = dict(stamp=None, data=None)


class AccessError(Exception):
    pass


def _empty():
    return dict(approval=False, next=1, clients={})


def _read():
    try:
        with open(PATH) as f:
            data = json.load(f)
    except (OSError, ValueError):
        return _empty()
    data.setdefault('approval', False)
    data.setdefault('next', 1)
    data.setdefault('clients', {})
    return data


def load():
    """The access file as it is now (cached while it does not change)."""
    try:
        stamp = os.stat(PATH).st_mtime_ns
    except OSError:
        stamp = None
    if stamp is None or stamp != _cache['stamp']:
        _cache.update(stamp=stamp, data=_read())
    return _cache['data']


def change(function):
    """function(data) under the file's lock, then data written (atomically); what function returned."""
    os.makedirs(os.path.dirname(PATH), mode=0o700, exist_ok=True)
    with open(PATH + '.lock', 'a') as lock:
        if fcntl is not None:
            fcntl.flock(lock, fcntl.LOCK_EX)
        data = _read()
        result = function(data)
        partial = PATH + '.part'
        with open(partial, 'w') as f:
            json.dump(data, f, indent=1)
        os.replace(partial, PATH)
        _cache.update(stamp=None)
        return result


def allowed(data, client):
    """client (an entry of data['clients'], or None: not known yet) may use the library."""
    state = client and client.get('state')
    if state in ('denied', 'revoked'):
        return False
    if data.get('approval'):
        return state == 'approved'
    return True


def can_write(data, client):
    """client (an entry, or None) may change the files: allowed, and given write rights."""
    return bool(client) and allowed(data, client) and bool(client.get('write'))


def set_write(number, write):
    """Client number's rights: write (tags, rename) or read only; its entry."""
    def update(data):
        key, client = by_number(data, number)
        client.update(write=bool(write), changed=time.time())
        return dict(client)
    return change(update)


def seen(key, name='', device='', address=''):
    """A client first seen, or its name, device or address changed: recorded; its entry."""
    def update(data):
        client = data['clients'].get(key)
        now = time.time()
        if client is None:
            client = data['clients'][key] = dict(number=data['next'], first=now, name='', device='', address='', changed=now,
                                                 state='pending' if data.get('approval') else 'seen')
            data['next'] += 1
        client.update({what: value for what, value in (('name', name), ('device', device), ('address', address)) if value})
        return dict(client)
    return change(update)


def by_number(data, number):
    """(key, entry) of client number (as --clients shows it)."""
    for key, client in data['clients'].items():
        if str(client.get('number')) == str(number):
            return key, client
    raise AccessError(f'no client {number} (ag-cute-music --clients lists them)')


def set_state(number, state, allowed_from=None):
    """Client number put in state (from one of allowed_from, when given); its entry."""
    def update(data):
        key, client = by_number(data, number)
        if allowed_from and client['state'] not in allowed_from:
            raise AccessError(f'client {number} is {client["state"]}')
        client.update(state=state, changed=time.time())
        return dict(client)
    return change(update)


def forget(number):
    """Client number forgotten (a stale entry), or 'all' of them (pairing again from scratch: the numbers from 1):
    a new number, and the state approval gives a new client, when it comes back. The entries forgotten."""
    def update(data):
        if str(number) == 'all':
            gone = list(data['clients'].values())
            data.update(clients={}, next=1)
            return gone
        key, client = by_number(data, number)
        del data['clients'][key]
        return [dict(client)]
    return change(update)


def set_approval(on):
    """Approval on or off; on: the clients seen so far approved. The ones approved that way."""
    def update(data):
        data['approval'] = bool(on)
        approved = []
        if on:
            for client in data['clients'].values():
                if client['state'] == 'seen':
                    client.update(state='approved', changed=time.time())
                    approved.append(dict(client))
        return approved
    return change(update)
