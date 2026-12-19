#!/bin/sh
# What every AG CuteMusic player on the LAN says it plays, and what the Sonos rooms really play (a room goes on with
# its queue by itself when the player that started it is gone).
#
#   ./players.sh               the players (Bonjour: _agcuteplayer._tcp) and the Sonos rooms
#   ./players.sh HOST...       these players too (name or address)
#   ./players.sh stop          every Sonos room playing: stopped
#   ./players.sh stop ROOM     that one only
#
# Finding the players needs python3-zeroconf (pip install zeroconf); the Sonos rooms need nothing.

exec python3 - "$@" <<'PYTHON'
import html, json, re, socket, sys, time, urllib.error, urllib.parse, urllib.request
from xml.etree import ElementTree

PORT = 47102
URN = 'urn:schemas-upnp-org:service:'



def players(hosts):
    """{address: (port, name)}"""
    found = {}
    for host in hosts:
        try:
            found[socket.gethostbyname(host)] = (PORT, host)
        except OSError as e:
            print(f'{host}: {e}')
    try:
        import zeroconf
    except ImportError:
        if not hosts:
            print('(no python3 zeroconf, so no players looked for: pip install zeroconf, or name them: ./players.sh HOST...)')
        return found

    class Listener(object):
        def add_service(self, zc, kind, name):
            info = zc.get_service_info(kind, name, timeout=2000)
            if info is None:
                return
            told = (info.properties or {}).get(b'name') or b''
            for address in info.parsed_addresses():
                if ':' not in address:
                    found[address] = (info.port, told.decode('utf-8', 'replace') or name.split('.')[0])
                    break

        def update_service(self, zc, kind, name):
            self.add_service(zc, kind, name)

        def remove_service(self, zc, kind, name):
            pass

    zc = zeroconf.Zeroconf()
    zeroconf.ServiceBrowser(zc, '_agcuteplayer._tcp.local.', Listener())
    time.sleep(4)
    zc.close()
    return dict(found)


drivers = {}            # a Sonos room: the player driving it


def show_player(address, port, name):
    try:
        with urllib.request.urlopen(f'http://{address}:{port}/player/state', timeout=4) as response:
            state = json.load(response)
    except (OSError, ValueError) as e:
        print(f'  {name} ({address}): no answer ({e})')
        return
    queue, index = state.get('queue') or [], state.get('index')
    tags = (queue[index] or {}).get('tags') if isinstance(index, int) and 0 <= index < len(queue) else None
    track = state.get('track') if isinstance(state.get('track'), dict) else tags or {}
    output = (state.get('output') or {}).get('output_id') or 'its default output'
    if state.get('state') == 'playing' and state.get('owner') in (None, state.get('device')) and output.startswith('Sonos: '):
        drivers[output[len('Sonos: '):]] = state.get('name') or name
    text = f'  {state.get("name") or name} ({address}): {state.get("state")}'
    if state.get('owner') not in (None, state.get('device')):
        text += ', following another player'
    print(text + (f', "{track.get("title") or "?"}"' if track else '') + f', on {output}')


def soap(address, service, action, path=None, **arguments):
    body = ''.join(f'<{key}>{value}</{key}>' for key, value in arguments.items())
    path = path or f'/MediaRenderer/{service}/Control'
    request = urllib.request.Request(
        f'http://{address}:1400{path}',
        data=('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
              's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
              f'<u:{action} xmlns:u="{URN}{service}:1">{body}</u:{action}></s:Body></s:Envelope>').encode(),
        headers={'Content-Type': 'text/xml; charset="utf-8"', 'SOAPACTION': f'"{URN}{service}:1#{action}"'})
    with urllib.request.urlopen(request, timeout=5) as response:
        root = ElementTree.fromstring(response.read())
    found = root.find(f'.//{{{URN}{service}:1}}{action}Response')
    return {child.tag.rsplit('}', 1)[-1]: child.text or '' for child in (found if found is not None else [])}


def rooms():
    """[(address of the group's head, its name, [rooms])]"""
    message = ('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\n'
               'ST: urn:schemas-upnp-org:device:ZonePlayer:1\r\n\r\n').encode()
    one = None
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
        sock.settimeout(1)
        for _ in range(4):
            try:
                sock.sendto(message, ('239.255.255.250', 1900))
                data, (address, _port) = sock.recvfrom(4096)
            except OSError:
                continue
            if b'sonos' in data.lower():
                one = address
                break
    if one is None:
        return []
    state = soap(one, 'ZoneGroupTopology', 'GetZoneGroupState', '/ZoneGroupTopology/Control').get('ZoneGroupState')
    found = []
    for group in ElementTree.fromstring(state).iter('ZoneGroup'):
        members = [m for m in group.findall('ZoneGroupMember')]
        head = next((m for m in members if m.get('UUID') == group.get('Coordinator')), None)
        shown = [m.get('ZoneName') for m in members if m.get('Invisible') != '1' and m.get('IsZoneBridge') != '1']
        if head is not None and shown:
            found.append((urllib.parse.urlsplit(head.get('Location')).hostname, head.get('ZoneName'), sorted(set(shown))))
    return found


def show_room(address, names, known):
    state = soap(address, 'AVTransport', 'GetTransportInfo', InstanceID=0).get('CurrentTransportState')
    info = soap(address, 'AVTransport', 'GetPositionInfo', InstanceID=0)
    data, uri = info.get('TrackMetaData') or '', info.get('TrackURI') or ''
    title = re.search(r'<dc:title>(.*?)</dc:title>', data, re.S)
    by = re.search(r'<dc:creator>(.*?)</dc:creator>', data, re.S)
    print(f'  {" + ".join(names)} ({address}): {(state or "?").lower().replace("_playback", "")}')
    if not uri:
        return state
    print(f'      "{html.unescape(title.group(1)) if title else "?"}"{", " + html.unescape(by.group(1)) if by else ""}'
          f', {info.get("RelTime")} of {info.get("TrackDuration")}')
    print(f'      from {uri}')
    mark = re.search(r'#cutemusic=([^&\s<]*)', urllib.parse.unquote(html.unescape(data)))
    if mark:
        print(f'      started by {urllib.parse.unquote(mark.group(1))}')
    if known is not None and state in ('PLAYING', 'TRANSITIONING'):
        driver = next((drivers[name] for name in names if name in drivers), None)
        print(f'      driven by {driver}' if driver else '      driven by no player: the room goes on by itself')
    # the audio or the cover from a computer or phone here: the player that started it (or a library it plays from)
    hosts = {host for host in re.findall(r'https?://((?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d+)+)',
                                         urllib.parse.unquote(uri + ' ' + html.unescape(data))) if host != address}
    for host in sorted(hosts):
        print(f'      given to it by {known[host][1] + " (" + host + ")" if host in (known or {}) else host}')
    return state


def main(arguments):
    stop = arguments[:1] == ['stop']
    known = None
    if not stop:
        print('Players')
        known = players(arguments)
        for address, (port, name) in sorted(known.items()):
            show_player(address, port, name)
        if not known:
            print('  none found')
    print('Sonos')
    try:
        found = rooms()
    except (OSError, ElementTree.ParseError, TypeError) as e:
        sys.exit(f'  not readable: {e}')
    if not found:
        print('  no room found')
    wanted = ' '.join(arguments[1:]).lower() if stop else ''
    if wanted and not any(wanted in [name.lower() for name in names] for _, _, names in found):
        print(f'  no room "{" ".join(arguments[1:])}": {", ".join(name for _, _, names in found for name in names)}')
    for address, _, names in found:
        if wanted and wanted not in [name.lower() for name in names]:
            continue
        try:
            state = show_room(address, names, known)
            if stop and state in ('PLAYING', 'TRANSITIONING'):
                soap(address, 'AVTransport', 'Stop', InstanceID=0)
                print('      stopped')
        except (OSError, ElementTree.ParseError) as e:
            print(f'  {" + ".join(names)} ({address}): {e}')


main(sys.argv[1:])
PYTHON
