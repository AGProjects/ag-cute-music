# Sharing libraries, access and roaming

One AG CuteMusic shares its music on the LAN; the others (desktop, phone) browse it, play from it and copy from it,
at home over the LAN and away from home through a public address: a port of ag-cute-tunnels, or one given by hand.
Who may use a library is decided on the server (approval); a client learns where else the library is only once it is
let in, and chooses how it reaches it (roaming) and which of its libraries it wants.

Code: `cutemusic/sharing.py` (the server and the client side), `cutemusic/headless.py` (the service),
`cutemusic/serverconfig.py` (server.ini), `cutemusic/access.py` (who may), `cutemusic/public.py` (the public
addresses, ag-cute-tunnels), `cutemusic/cli.py` (the command line), `cutemusic/levels.py` (the VU levels),
`cutemusic/librariesview.py` and `cutemusic/window.py` (the desktop client), `mobile/src/` (the phone:
`protocol.ts`, `Libraries.tsx`, `network.ts`, `player.ts`, `App.tsx`).


## The server

### Who shares

- The window: File -> Share my library on the LAN (settings `sharing/on`): its music folder, one library.
- The headless service: `ag-cute-music --headless`, no window, for a NAS (ag-ubuntu1). A systemd unit runs it
  (`systemd/ag-cute-music-share.service`, a user unit with linger; or a system one); the .deb's postinst restarts the
  ones running on an upgrade.

Both are a `LibraryServer` (sharing.py): HTTP on port 47100 (another free one when taken), announced by Bonjour
(`_agcutemusic._tcp`, python3-zeroconf) with its name, id and version.

### server.ini (serverconfig.py)

`/etc/ag-cute-music/server.ini`, a conffile of the .deb (`debian/server.ini`), read at the service's start:

```ini
[server]
listen =            ; the address listened on (empty or 0.0.0.0: all)
port = 47100
name = ag-ubuntu1   ; empty: the host's name
rescan = 60         ; minutes between two reads of the folders (0: only at start)

[libraries]         ; name = folder, any number
Albums = /srv/media/Music/Player
Legacy = /srv/media/Music/Player.old
```

The command line wins over it: `--listen`, `--port`, `--name`, `--rescan`, `--config FILE`; `--music FOLDER` shares
that one folder and ignores `[libraries]`. Without libraries anywhere: the application's music folder. The unit's
`ExecStart` is then simply `/usr/bin/ag-cute-music --headless`.

### Several libraries

- One library: the paths told are relative to its folder, as ever.
- Several: `<library>/<path>`, each track with its `library`; `/info` and `/library` list `libraries: [{name, tracks}]`
  (to clients let in only; never their folders on the server); `/library?libraries=a,b` gives those only.
- A path whose first part is no library's (told before there were several: a client's queue, its saved songs) is
  looked for in each library's folder (`LibraryServer.resolve`); none can leave its folder.

### Scans

- Each library has its own `Scanner` (library.py) and scan cache; a round reads them one after the other, at start
  and every `rescan` minutes, or now: `ag-cute-music --scan [LIBRARY...]`.
- Only what changed is read again (by size and time). A scan lists the files (`Listing ...: N files found`), reads
  their tags (`Reading ...: i of n files`), then the lengths mutagen did not give (GStreamer); the tracks read are
  shared as they come (`updated`), so a client sees a big library fill.
- A scanner tells `finished` twice (tags, then lengths): the next library is started on the first only.

### VU levels (levels.py)

The phone's player gives no levels: its VU meters play levels worked out on the server (`/levels?path=`, 20 frames a
second: rms and peak a channel, 32 spectrum bands from 30 Hz to 16 kHz), kept in `~/.ag-cute-music/levels/` by path,
size and time. The file is decoded by GStreamer (44.1 kHz stereo floats, an appsink) and worked out with numpy
(`_analyze_numpy`: as GStreamer's level and spectrum would post them, a block of frames at a time: well under a
second of numpy for a 4-minute song, the decoding the rest); without numpy (python3-numpy, recommended by the
package) through those elements' messages, parsed as text, ~15-20 s a song. Cache version 2 (numpy) or 1.
`levels_workers` and `levels_nice` in server.ini: the pass one song at a time by default (several at once were
slower on ag-ubuntu1, its cores busy with the other services). After each round the service works out those of every song without them, one at a time in a thread, so a
first play has them at once (else the song waits while they are made, ~8 s). Served gzipped (the JSON is ~130 KB a
song). The phone also fetches the next song's while one plays.

### Its state

Each process sharing writes `~/.ag-cute-music/sharing/<pid>.json` (0600): port, libraries and their tracks, the scan
(`scanning`, `progress`, `scanned`), the VU levels pass, the public addresses, and `secret`, which the command line
sends to `/clients` and `/scan` (127.0.0.1 and the secret only: a visitor through the tunnel cannot).


## Access (access.py)

`~/.ag-cute-music/sharing/access.json`, read by the server at each request (when it changed), changed by it (a client
seen first) and by the command line.

- A client is known by the id it sends (the desktop: header `X-AGCuteMusic-Client-Id`, its installation's id; the
  phone: `?client=<id>` on every URL, its players and images fetching without our headers; and the headers on
  fetch), else by its address. It also sends `X-AGCuteMusic-Client` (user@computer, the phone's model) and
  `X-AGCuteMusic-Device` (the app and its system), percent-encoded.
- Each client gets a number when first seen, and a state: `seen` (approval off), `pending`, `approved`, `denied`,
  `revoked`.
- Approval off (the default): anyone but the denied and revoked ones. Approval on: only the approved ones. Turning it
  on approves the clients seen so far.
- This computer (127.0.0.1) is never refused, except while the tunnel is on: the tunnel's visitors come from
  127.0.0.1 (ag-cute-tunnels' client connects from here), so loopback is then not trusted.
- A refused client gets 403 `{error: 'access', state, number, message}`; the clients show the message ("Waiting
  for approval on ag-ubuntu1: ag-cute-music --approve 3 there").
- `/info` answers everyone, refused or not, with the asker's own `access: {state, number, message}`: the clients
  show it and ask again every few seconds while they wait; once approved they open the library themselves.

```
ag-cute-music --approval [on|off]       ag-cute-music --requests
ag-cute-music --approve N | --deny N    ag-cute-music --revoke N
ag-cute-music --forget N|all            (all: pairing again from scratch, numbered from 1)
ag-cute-music --clients                 (number, access, name, device, address; since the service started:
                                         first and last seen, requests, songs, bytes, the last song)
```

Changes apply at the next request: no restart.


## Away from home (public.py)

A library's public addresses are told to the clients let in (`/info` and `/library`: `public`, a list), which keep
them and try them when the library is not where they left it. Two ways, settings in `ui.conf` (`sharing/...`):

### A public address given by hand

```
ag-cute-music --public-url https://music.example.org:8443     (a port forwarded on the router)
ag-cute-music --public-url none
```

### A port of ag-cute-tunnels

```
ag-cute-music --tunnel [PORT]       (also --public-tunnel)
ag-cute-music --no-tunnel
```

- Needs `ag-cute-tunnels` installed (`/usr/bin`, or a checkout at `~/work/ag-cute-tunnels`), this computer one of
  its clients (`~/.config/ag-cute-tunnels/client.json`; once: `ag-cute-tunnels --register <name> --application ssh
  --password ...`), and its client running (`ag-cute-tunnels --enable`): it is what carries the visitors.
- `--tunnel` runs `ag-cute-tunnels --register <its client name> --application music --target 127.0.0.1:<port>
  --tls terminate --description "AG CuteMusic library" --json`: the TLS ended at the tunnels server, so the address
  is `https://<its host>:<port>` (e.g. `https://rtunnels.dns-hosting.info:30046`). With the server password saved
  in ag-cute-tunnels' configuration the request is accepted at once; else it waits for the operator (`sudo
  ag-cute-tunnels --list --pending`, `--accept ID` on the tunnels server).
- The target is 127.0.0.1 (not the LAN address): it does not move with DHCP, and the service knows its tunnel's
  visitors by it.
- The service asks `ag-cute-tunnels --status --json` every 10 minutes (in a thread) and keeps what it learns
  (`sharing/tunnel_url`, `sharing/tunnel_state`): a request accepted later, a port changed.
- Setting a public address or the tunnel turns approval on (anyone on the Internet could use the library
  otherwise); `--approval off` takes it back.
- The tunnels server's web page lists, under each tunnel, its visitors by address (connections, now, bytes, first
  and last seen; since that server started).

### The web page's tunnel

The negatives' web page (doc/negatives.md) has one of its own, the same way: application `music`, device `web`;
File -> Web libraries..., "Public address (ag-cute-tunnels)" (`web/tunnel/on`), asked for whenever the page starts
serving (its target follows the page's port), looked at every 10 minutes (every minute while waiting for the
operator), given up when turned off (`cutemusic/tunnel.py`). No shootback left in the application.

### What a client learns, and when

- Before it is let in: only the address it came by (the LAN's, or the tunnel's). `public` and `lan` are empty in
  `/info`, `/library` is refused, and Bonjour never announces a public address.
- Once let in: `public` (the tunnel's, the one given) and `lan` (the LAN addresses): a client on the LAN learns the
  tunnel, one that came through the tunnel learns the LAN.


## The clients

### Roaming (per library, by its id)

- **Off**: its LAN address only.
- **Auto** (the default): its LAN address when it answers, else its public ones.
- **Always**: its public ones only, even on the LAN: the tunnel tried from home.

Refused (access) at one address: none other is tried. The phone off any LAN (mobile data only, `network.ts`:
@react-native-community/netinfo) does not look for libraries (no Bonjour scan) nor try a LAN address: straight to
the public one.

### The phone (mobile/src)

- Cute Music Libraries (the ⋮ menu): Cute Music servers on LAN (Bonjour), Saved on this phone, Away from home (the
  known ones not found), By address. Under a server: where it is reached, its access while waiting or refused, its
  other address ("Away from home: ..." on the LAN, "On the LAN: ..." through the tunnel), `Roaming [Off|Auto|Always]`
  once its public address is known, and its libraries as chips when it shares several.
- Its songs queued at another of its addresses are moved to the one reached (`reroute`): the queue rebuilt as it
  was, the song playing where it was.
- A queue per library (`player/queue:<id>`): switching library saves the one left and puts in the other's, paused;
  the same library at another address keeps its queue.
- Under the VU meter, where the song playing comes from: `ag-ubuntu1 · LAN 192.168.1.17:47100`,
  `ag-ubuntu1 · tunnel rtunnels...:30046`, This phone, Saved on this phone (by the song's own URL).
- Logs (release-logs.sh): `library loaded <name>: N songs (<libraries>) through <address>`, `access`, `roaming`,
  `libraries chosen`, `view` (a grouping chosen: its groups), each tap with its path in the library.

### The desktop (window.py, librariesview.py)

- File -> Cute Music Libraries... (and the source button's menu): the same sections and, under each server, the
  same lines, Roaming and its libraries as checkboxes; Open or Read again. While open, the servers are asked every
  4 s; one approved meanwhile is opened.
- The source button's menu, for the library shown: Roaming and Libraries submenus.
- The status line and the log: `<name>: N songs (<libraries>) through the LAN <address>` or `through its public
  address <address>`. A refused library asked again every 4 s, read once approved.
- Remote songs are fetched into the cache before they play, by their library's address: those queued at another of
  its addresses are fetched through the one it was read at.
- The desktop's queue stays one queue (its own music mostly): browsing another library does not switch it.


## The command line (cli.py)

```
ag-cute-music --status                  this computer, the service (pid, settings file, libraries, port and
                                        addresses, tracks, scan, VU levels, clients), the window's share, access,
                                        away from home (the public URL, the tunnel's state and address, whether
                                        ag-cute-tunnels' client runs here, its target), the web page and its tunnel
ag-cute-music --progress                the scan (each library: listing, tags, lengths), then the VU levels pass
ag-cute-music --scan [LIBRARY...]       read again now, then followed as --progress
ag-cute-music --clients | --requests | --approval | --approve | --deny | --revoke | --forget
ag-cute-music --public-url URL | --tunnel [PORT] | --no-tunnel
ag-cute-music --headless [--config FILE] [--music FOLDER] [--name NAME] [--listen ADDRESS] [--port PORT] [--rescan M]
```

`--json` on --status, --clients, --requests, --progress.


## The service's log

`journalctl --user -u ag-cute-music-share -f` (and `~/.ag-cute-music/cutemusic.log`):

```
[headless] settings: /etc/ag-cute-music/server.ini
[headless] Albums: 4248 tracks shared (/srv/media/Music/Player)
[headless] VU levels: 4248 of 4248 songs to work out
[sharing] motorola razr 60 ultra (client 1) connected through the tunnel, approved (AG CuteMusic mobile, Android 16)
[sharing] motorola razr 60 ultra (client 1) reads the library (4248 tracks) through the tunnel
[sharing] motorola razr 60 ultra (client 1) plays Mis-Shapes through the tunnel
[sharing] mi@lite asks for access: ag-cute-music --approve 2
[sharing] 127.0.0.1 (client 3) refused (pending), through the tunnel
```

A client is logged when it connects (first time since the service started, or another way: LAN, tunnel), at each
library read and each new song; a refused one at most once a minute.


## Testing roaming from home

1. On the phone: Cute Music Libraries -> ag-ubuntu1 -> Roaming **Always**.
2. Under the VU meter: `ag-ubuntu1 · tunnel rtunnels.dns-hosting.info:30046`.
3. On ag-ubuntu1: `... connected through the tunnel ...` in the log; `ag-cute-music --clients` shows the phone at
   127.0.0.1, its entry and approval the same as on the LAN.
4. On the tunnels server's web page: the music tunnel's visitors, the home's public IP among them.
5. Back to **Auto**: the queue moves back to the LAN.
