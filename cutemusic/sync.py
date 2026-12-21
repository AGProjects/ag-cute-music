"""Player sync between AG CuteMusic instances on the LAN (doc/player-sync.md).

This part: the device's identity and track refs. A device is known by the id it already has as a library
(sharing.library_id(), kept in the settings) and its name (sharing.library_name()), so the player service and the
library service of one instance carry the same id. A track travels as a ref {library_id, rel, fp}: the library it
comes from, its path as that library tells it, and its tags' fingerprint (the duplicates' song_key plus the
length). Each device resolves a ref on its own (Resolver): by library and path when it has that library, else by
the fingerprint (the same song in another library, the best copy); None when neither works ("not available here").
"""

import os

from cutemusic.library import LOSSLESS, song_key

__all__ = ['device_id', 'device_name', 'fingerprint', 'ref', 'Resolver', 'PlayerSync', 'PlayerDiscovery', 'Mirror',
           'AutoFollow', 'control_allowed', 'PORT']


def device_id():
    from cutemusic.sharing import library_id
    return library_id()


def device_name():
    from cutemusic.sharing import library_name
    return library_name()


def fingerprint(track):
    """[artist, album, disc, track, title, length] (folded as for duplicates), or None when the tags cannot tell."""
    key = song_key(track)
    if key is None:
        return None
    return [key[0], key[1], int(key[2] or 0), int(key[3] or 0), key[4], round(float(track.get('duration') or 0), 1)]


def _relative(track, root):
    """track's path as its library tells it: 'rel' for a remote one, else relative to root ('/'-separated)."""
    if track.get('rel'):
        return track['rel']
    if not root:
        return None
    relative = os.path.relpath(track['path'], root)
    if relative == '.' or relative.startswith('..' + os.sep) or relative == '..':
        return None
    return relative.replace(os.sep, '/')


TAGS = ('title', 'artist', 'albumartist', 'album', 'genres', 'year', 'track', 'disc', 'duration', 'colors')


def ref(track, root=None):
    """The ref of track: a remote one's library (fetch_library tags it), else this device's, its path relative to
    root (the music folder) for a local one; its tags (shown where it is not resolved, a remote track made of them)."""
    where = dict(library_id=track.get('library') or device_id(), rel=_relative(track, root))
    if track.get('podcast') and track.get('stream'):        # an episode: by its feed, streamed by whoever plays it
        from cutemusic.podcasts import episode_ref
        where = episode_ref(track)
    return dict(where, fp=fingerprint(track),
                tags={key: track.get(key) for key in TAGS if track.get(key) not in (None, '', [], 0, 0.0)})


class Resolver(object):
    """The tracks this device can play (its own library, a library on the LAN it has read), to resolve refs."""

    def __init__(self):
        self._by_rel = {}
        self._by_key = {}

    def add(self, tracks, root=None, library_id=None):
        """tracks of one library: library_id (None: each track's 'library', else this device's); root: the folder
        their paths are relative to (local tracks)."""
        own = device_id()
        for track in tracks:
            identifier = library_id or track.get('library') or own
            relative = _relative(track, root)
            if relative:
                self._by_rel.setdefault((identifier, relative), track)
            key = song_key(track)
            if key is not None:
                self._by_key.setdefault(key, []).append(track)

    def resolve(self, ref):
        """The Track a ref names here, or None."""
        if not isinstance(ref, dict):
            return None
        track = self._by_rel.get((ref.get('library_id'), ref.get('rel')))
        if track is not None:
            return track
        fp = ref.get('fp')
        if not isinstance(fp, (list, tuple)) or len(fp) != 6:
            return None
        key, length = (fp[0], fp[1], fp[2], fp[3], fp[4]), fp[5] or 0
        found = [track for track in self._by_key.get(key, ())
                 if not length or not track.get('duration') or abs(track['duration'] - length) <= 2]
        if not found:
            return None
        # a local copy before a remote one (nothing to fetch), lossless before lossy
        return max(found, key=lambda track: (not track.get('remote'), os.path.splitext(track['path'])[1].lower() in LOSSLESS))


    def copies(self, track):
        """The same song as track (its tags, its length) in the libraries here, track itself aside."""
        key, length = song_key(track), track.get('duration') or 0
        if key is None:
            return []
        return [other for other in self._by_key.get(key, ()) if other['path'] != track['path']
                and (not length or not other.get('duration') or abs(other['duration'] - length) <= 2)]


# The player service: this instance's player state on the LAN (patch 2: read-only)
#
# A server of its own on PORT, never tunnelled: only peers on the LAN (private, link-local, loopback) are served.
#   GET /player/state        {seq, device, name, control, owner, output, state, anchor: {pos, at}, duration, index,
#                             shuffle, repeat, volume, muted, queue: [ref...] (in play order), queue_seq}
#   GET /player/events       SSE: 'state' (all but the queue) and 'queue' ({seq, queue_seq, queue, index}) events,
#                            both at once first; a comment every KEEPALIVE s
#   GET /player/levels       ?index=<n> (into the queue's play order) or ?ref=<json>: the precomputed levels (levels.py)
#   GET /player/position     {state, song: [library id, path there], pos}: for those playing along (together.py)
#   GET /player/podcasts     {dev, name, shows: [{feed, title, author, image}]}: the shows subscribed to here, for the
#                            others to pick from (podcastsview.py); 403 unless shared (Share my podcasts on the LAN)
#   GET /player/live         ?from=<frame>: {song: rel, interval: ms, first, rms, peak: base64}: the levels of what plays as they are
#                            measured (or worked out so far), for a follower nobody else has any for
#   GET /player/info         {sections: [[title, [[label, value]]]]}: what plays, for a follower's Info panel (playinginfo.py)
#   GET, POST /player/transcribe   a phone's memo written down here, control allowed (phonetranscribe.py)
#   GET /player/time         {now}: for the followers' clock offset (NTP-style ping/pong)
# Announced as _agcuteplayer._tcp (TXT: dev, name, control, version).

import http.server
import ipaddress
import json
import queue as _queue
import socket
import socketserver
import sys
import threading
import time
import urllib.parse
import urllib.error
import urllib.request

from PyQt6.QtCore import QObject, QTimer

from cutemusic import __version__, util
from cutemusic.util import log

try:
    import zeroconf
except ImportError:
    zeroconf = None

PORT = 47102
SERVICE = '_agcuteplayer._tcp.local.'
KEEPALIVE = 15
SEEK_JUMP = 1.0         # s off the extrapolated position: a seek, a new anchor
COMMAND_LIMIT = 16 * 1024 * 1024        # bytes of a command: a handoff carries a whole queue
WAIT = 5                # s for the window to answer a request


def _shown(track):
    """What a follower shows of the track playing when it cannot resolve it: its tags."""
    if track is None:
        return None
    return {key: track.get(key) for key in ('title', 'artist', 'albumartist', 'album', 'year', 'track', 'disc', 'duration')}


def control_allowed():
    """Whether others on the LAN may control this player (Settings; off by default)."""
    return util.settings().value('sync/control', False, type=bool)


def podcasts_shared():
    """Whether others on the LAN may read which podcasts are subscribed to here (off by default)."""
    return util.settings().value('podcasts/share', False, type=bool)


def _on_lan(address):
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    if getattr(ip, 'ipv4_mapped', None) is not None:
        ip = ip.ipv4_mapped
    return ip.is_private or ip.is_link_local or ip.is_loopback


class PlayerSync(QObject):
    """The window's player state published (built in the GUI thread, served from the server's threads)."""

    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self.seq = 0
        self.queue_seq = 0
        self._sent_queue_seq = 0        # the last told to the followers
        self._anchor = (0.0, time.time())
        self._queue_key = None
        self._queue_refs = []
        self._paths = []                # the queue's files in play order (/player/levels)
        self._volume_key = None
        self._subscribers = []
        self._lock = threading.Lock()
        self._server = None
        self._announcement = None
        self.port = None
        self._poll = QTimer(self, interval=1000)        # the queue, the volume: looked at only while followed
        self._poll.timeout.connect(self._look)
        player = window.player
        player.state_changed.connect(lambda state: self._changed())
        player.waiting_changed.connect(lambda text: self._changed())
        player.started.connect(lambda uri: QTimer.singleShot(0, self._changed))      # (after the window moved the queue)
        player.position.connect(self._position)

    # state (GUI thread)

    def _position(self, seconds, duration):
        now = time.time()
        pos, at = self._anchor
        expected = pos + (now - at) if self.window.player.state == 'playing' else pos
        self._anchor = (seconds, now)
        if self._subscribers and abs(seconds - expected) > SEEK_JUMP:
            log.info(f'[sync] published: a jump to {seconds:.1f} s (expected {expected:.1f} s)')
            self._changed()

    def _current_anchor(self):
        pos, at = self._anchor
        if self.window.player.state == 'playing':
            now = time.time()
            return dict(pos=round(pos + (now - at), 3), at=now)
        return dict(pos=round(pos, 3), at=time.time())

    def _queue(self):
        """The queue's refs in play order, rebuilt when it changed (queue_seq raised)."""
        queue = self.window.queue
        key = (id(queue.tracks), len(queue.tracks), tuple(queue.order), queue.shuffle, queue.repeat)
        if key != self._queue_key:
            self._queue_key = key
            tracks = [queue.tracks[index] for index in queue.order]
            self._queue_refs = [self.window.track_ref(track) for track in tracks]
            self._paths = [track.path for track in tracks]
            self.queue_seq += 1
            return True
        return False

    def state(self, outputs=False):
        """outputs: the player's outputs too ({outputs: [name...]}; '' the system's default), /player/state only."""
        player, queue = self.window.player, self.window.queue
        self._queue()
        own = device_id()
        current = queue.current
        # owner: the player whose music this is: this one, or the one it follows (its followers follow that one)
        mirror = getattr(self.window, 'mirror', None)
        owner = mirror.entry['dev'] if mirror is not None and mirror.active else own
        return dict(seq=self.seq, device=own, name=device_name(), control=control_allowed(), owner=owner,
                    output=dict(device_id=own, output_id=player.output or ''), state=player.state,
                    anchor=self._current_anchor(),
                    duration=float(getattr(self.window, '_duration', 0) or (current or {}).get('duration') or 0),
                    index=queue.position, shuffle=queue.shuffle, repeat=queue.repeat,
                    volume=round(getattr(player, '_volume', 1.0), 3), muted=bool(player.muted),
                    track=_shown(current), queue_seq=self.queue_seq, queue=self._queue_refs,
                    together=self.window.together.state(), waiting=getattr(player, 'waiting', ''),
                    **(self._outputs() if outputs else {}))

    def _outputs(self):
        """{outputs: [name...], kinds: {name: kind, '': the system default's name}}: what a follower shows."""
        devices = self.window.player.output_devices()
        try:
            if sys.platform == 'darwin':
                from cutemusic import taps
                kinds = taps.output_kinds()
            else:
                kinds = self.window._output_kinds(devices)
        except Exception as e:
            log.warning(f'[sync] output kinds: {e!r}')
            kinds = {}
        from cutemusic import sonos
        rooms = [sonos.output_name(head) for head, members in sonos.groups(sonos.rooms())]    # (Sonos: a group once, last)
        kinds.update((name, 'speaker') for name in rooms)
        return dict(outputs=sorted(devices, key=str.lower) + rooms,
                    kinds={('' if name is None else name): kind for name, kind in kinds.items()})

    def _changed(self):
        """Something changed: seq raised, the followers told (the queue too when it changed)."""
        self.seq += 1
        if not self._subscribers:
            return
        state = self.state()
        # (what followers are told, when it is not just the time going on: the transitions, for the log)
        told = (state['state'], state['index'], state['owner'], state['queue_seq'])
        if told != getattr(self, '_told', None):
            self._told = told
            log.info(f'[sync] published #{state["seq"]}: {state["state"]} at {state["anchor"]["pos"]:.1f} s, '
                     f'track {state["index"] + 1} of {len(state["queue"])}, queue #{state["queue_seq"]}, owner '
                     f'{"this one" if state["owner"] == state["device"] else state["owner"]}, '
                     f'{len(self._subscribers)} following')
        events = [('state', {key: value for key, value in state.items() if key != 'queue'})]
        if self.queue_seq != self._sent_queue_seq:      # (also when /player/state saw the change first)
            self._sent_queue_seq = self.queue_seq
            events.append(('queue', dict(seq=state['seq'], queue_seq=state['queue_seq'], queue=state['queue'],
                                         index=state['index'])))
        self._send(events)

    def _look(self):
        player = self.window.player
        volume = (round(getattr(player, '_volume', 1.0), 3), bool(player.muted), control_allowed())
        queue = self.window.queue
        key = (id(queue.tracks), len(queue.tracks), tuple(queue.order), queue.shuffle, queue.repeat)
        if volume != self._volume_key or key != self._queue_key:
            self._volume_key = volume
            self._changed()

    def tracks(self, refs, source=None):
        """(the Tracks of refs, as this player can play them, the refs it cannot): resolved here (its library, the
        library on the LAN it shows, by tags), else fetched from the library on the LAN they come from (its id,
        found by Bonjour or kept with its address)."""
        from cutemusic.sharing import cache_root, known_libraries
        window = self.window
        addresses = {entry.get('id'): entry.get('address') for entry in window.discovery.libraries.values()}
        known = known_libraries()
        found, missing = [], []
        self._kept = []         # (for each ref: whether it is among the tracks)
        for item in refs if isinstance(refs, list) else []:
            if not isinstance(item, dict):
                self._kept.append(False)
                continue
            track = window.resolve_ref(item)
            if track is None:
                identifier, relative = item.get('library_id'), item.get('rel')
                address = addresses.get(identifier) or (known.get(identifier) or {}).get('address')
                if not address and source and identifier:
                    # only on the player handing over: fetched from its player port (/queue/<library>/file)
                    address = f'{source.rstrip("/")}/queue/{urllib.parse.quote(identifier, safe="")}'
                if identifier and relative and address and not relative.startswith('/') and '..' not in relative.split('/'):
                    track = Track(path='', title='', artist='', albumartist='', album='', genres=[], year=0, track=0, disc=0,
                                  duration=0.0, colors=[])
                    track.update({key: value for key, value in (item.get('tags') or {}).items() if key in TAGS})
                    track.update(rel=relative, remote=address, library=identifier,
                                 path=os.path.join(cache_root(identifier), *relative.split('/')))
            (found if track is not None else missing).append(track if track is not None else item)
            self._kept.append(track is not None)
        return found, missing

    def command(self, command, who):
        """A command from the LAN (control allowed): {ok, error}. output: {output: a name, '' the system's default}."""
        op = command.get('op') if isinstance(command, dict) else None
        if op == 'output':
            name = command.get('output') or None
            from cutemusic import sonos
            if name is not None and name not in self.window.player.output_devices() and sonos.room_of(name) is None:
                return dict(ok=False, error=f'no output {name!r} here')
            log.info(f'[sync] {who}: output {name or "System default"}')
            self.window._set_output(name)
            self._changed()
            return dict(ok=True)
        window, player = self.window, self.window.player
        if op == 'together':                # (its panel: together.py)
            try:
                answer = window.together.command(command, who)
            except (TypeError, ValueError) as e:
                return dict(ok=False, error=f'together: {e}')
            self._changed()
            return answer
        if op == 'volume':
            try:
                value = max(0.0, min(1.0, float(command.get('value'))))
            except (TypeError, ValueError):
                return dict(ok=False, error='volume: no value')
            window.volume.setValue(int(round(value * 100)))
            self._changed()
            return dict(ok=True)
        if op == 'mute':
            window._set_muted(bool(command.get('muted')))
            self._changed()
            return dict(ok=True)
        if op == 'transfer':
            return self.receive(command, who)
        if op == 'handoff':
            if window.mirror.active:
                return dict(ok=False, error=f'{device_name()} follows {window.mirror.entry["name"]}')
            target = next((entry for entry in window.player_discovery.players.values()
                           if entry['dev'] == command.get('target')), None)
            if command.get('target') == device_id():          # (here: nothing to hand over, the output only)
                name = command.get('output') or None
                window._set_output(name)
                return dict(ok=True)
            if target is None:
                return dict(ok=False, error=f'{device_name()} does not see that player')
            self.handoff(target, command.get('output') or '')
            return dict(ok=True)
        if op in ('play_tracks', 'enqueue', 'play_now'):
            if window.mirror.active:
                return dict(ok=False, error=f'{device_name()} follows {window.mirror.entry["name"]}')
            refs = command.get('refs') or []
            # (songs only on the sender, a phone's own: fetched from its player port, as in a handoff)
            tracks, missing = self.tracks(refs, command.get('source') or None)
            log.info(f'[sync] {who}: {op} {len(tracks)} tracks' + (f', {len(missing)} not available here' if missing else ''))
            if not tracks:
                return dict(ok=False, error=f'not available on {device_name()}', missing=len(missing))
            if op == 'play_tracks':
                index = command.get('index') if isinstance(command.get('index'), int) else 0
                # the one asked for, else the next one here (those before it that are here counted)
                start = min(sum(self._kept[:max(0, index)]), len(tracks) - 1)
                window.play_tracks(tracks, start)
            elif op == 'enqueue':
                window._enqueue(tracks, bool(command.get('next_up')))
            else:
                window._play_now(tracks)
            self._changed()
            return dict(ok=True, missing=len(missing))
        if op in ('jump', 'remove', 'reorder'):
            if window.mirror.active:
                return dict(ok=False, error=f'{device_name()} follows {window.mirror.entry["name"]}')
            self._queue()
            if command.get('base_seq') != self.queue_seq:       # edited on the queue as it was: not this one now
                self._changed()
                return dict(ok=False, error='the queue changed meanwhile: try again')
            queue = window.queue
            count = len(queue.order)
            try:
                if op == 'jump':
                    position = int(command.get('position'))
                    if not 0 <= position < count:
                        raise ValueError
                    log.info(f'[sync] {who}: play queue position {position}')
                    window._jump(position)
                elif op == 'remove':
                    positions = sorted({int(p) for p in command.get('positions') or [] if 0 <= int(p) < count})
                    log.info(f'[sync] {who}: remove {len(positions)} from the queue')
                    window._remove_from_queue([queue.order[p] for p in positions])
                else:
                    order = [int(p) for p in command.get('order') or []]
                    if sorted(order) != list(range(count)):
                        raise ValueError
                    log.info(f'[sync] {who}: queue reordered')
                    window._reorder_queue([queue.order[p] for p in order])
            except (TypeError, ValueError):
                return dict(ok=False, error=f'{op}: not a position of the queue')
            window._refresh_queue_view()
            self._changed()
            return dict(ok=True)
        if op in ('toggle', 'play', 'pause', 'next', 'previous', 'seek'):
            if window.mirror.active:        # following another one itself: not the owner
                return dict(ok=False, error=f'{device_name()} follows {window.mirror.entry["name"]}')
            log.info(f'[sync] {who}: {op}' + (f' {command.get("pos")}' if op == 'seek' else ''))
            if op == 'toggle':
                window.toggle()
            elif op == 'play':
                if player.state != 'playing':
                    window.toggle()
            elif op == 'pause':
                player.pause()
            elif op == 'next':
                window.next()
            elif op == 'previous':
                window.previous()
            else:
                try:
                    pos = max(0.0, float(command.get('pos') or 0))
                except (TypeError, ValueError):
                    return dict(ok=False, error='seek: no pos')
                window._seek(pos)
                self._anchor = (pos, time.time())
                self._changed()         # (the position jumps: told now, not at the next tick)
            return dict(ok=True)
        return dict(ok=False, error=f'unknown command {op!r}')

    # The handoff: what plays here moved to another player (to one of its outputs)

    def own_address(self, target):
        """This player's address as the target reaches it: the interface toward it, its port."""
        host = urllib.parse.urlsplit(target).hostname
        try:
            probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            probe.connect((host, 1))
            address = probe.getsockname()[0]
            probe.close()
        except OSError:
            address = socket.gethostbyname(socket.gethostname())
        return f'http://{address}:{self.port}'

    def handoff(self, target, output, playing=None):
        """target ({name, address}) plays this queue from where it is, on output ('' its default); then this one
        pauses and follows it. Sent in a thread; the answer said in the status line."""
        window, queue, player = self.window, self.window.queue, self.window.player
        if queue.current is None:           # nothing here to hand over: its output only
            window._set_remote_output(target, output, handoff=False)
            return
        tracks = [queue.tracks[index] for index in queue.order]
        refs = [window.track_ref(track) for track in tracks]
        playing = player.state == 'playing' if playing is None else playing
        position = float(window._position_seconds or 0)
        started = time.time()
        command = dict(op='transfer', refs=refs, index=queue.position, pos=position, playing=playing, output=output,
                       source=self.own_address(target['address']), from_dev=device_id(), from_name=device_name())
        log.info(f'[sync] handing over to {target["name"]} ({output or "its default output"}): {len(refs)} tracks, '
                 f'at {position:.1f} s of {queue.position + 1}'
                 + (f', streamed from {queue.current["stream"]}' if queue.current.get('stream') else ''))
        window.browser.status.setText(f'Moving the music to {target["name"]}...')

        def send():
            command['pos'] = position + ((time.time() - started) if playing else 0)
            answer = send_command(target['address'], command, timeout=20)
            util.call_in_gui_thread(self._handed, target, answer)
        threading.Thread(target=send, name='handoff', daemon=True).start()

    def _handed(self, target, answer):
        window = self.window
        if not answer.get('ok'):
            text = f'Not moved to {target["name"]}: {answer.get("error")}'
            window.browser.status.setText(text)
            log.info(f'[sync] {text}')
            return
        log.info(f'[sync] handed over to {target["name"]}')
        window.player.pause()
        window.mirror.follow(target)        # (this one a follower now: the music, the queue, the controls there)
        window.browser.status.setText(f'Playing on {target["name"]}')

    def receive(self, command, who):
        """transfer: another player's queue played here from where it was (the songs not here fetched from it)."""
        window = self.window
        refs = command.get('refs') or []
        index = command.get('index') if isinstance(command.get('index'), int) else 0
        source = command.get('source') or ''
        if not refs or not 0 <= index < len(refs):
            return dict(ok=False, error='nothing to play')
        tracks, missing = self.tracks(refs, source)
        if not self._kept[index]:
            title = ((refs[index] or {}).get('tags') or {}).get('title') or 'the song playing'
            return dict(ok=False, error=f'{device_name()} cannot get {title}')
        start = sum(self._kept[:index])
        output = command.get('output') or None
        from cutemusic import sonos
        if output is not None and output not in window.player.output_devices() and sonos.room_of(output) is None:
            return dict(ok=False, error=f'no output {output!r} on {device_name()}')
        log.info(f'[sync] {command.get("from_name") or who} hands over {len(tracks)} tracks'
                 + (f' ({len(missing)} not available)' if missing else '') + f', from {source or "nowhere"}'
                 + (f'; {tracks[start].display_title} streamed from {tracks[start]["stream"]}' if tracks[start].get('stream') else ''))
        if window.mirror.active:
            window.mirror.stop(quiet=True)
        if (output or None) != window.player.output:
            window._set_output(output)
        try:
            position = max(0.0, float(command.get('pos') or 0))
        except (TypeError, ValueError):
            position = 0.0
        window.play_queue_at(tracks, start, position, paused=not command.get('playing'))
        self._changed()
        return dict(ok=True, missing=len(missing))

    def shared_podcasts(self):
        """The shows subscribed to, as the others may read them: not those whose address has a password in it, nor
        what is played or starred."""
        return dict(dev=device_id(), name=device_name(),
                    shows=[{key: show.get(key) or '' for key in ('feed', 'title', 'author', 'image')}
                           for show in self.window.podcasts.shows if '@' not in urllib.parse.urlsplit(show['feed']).netloc])

    def live(self, first):
        """The levels of what plays here from frame first on, as far as they are known now; {}: none yet."""
        track = self.window.queue.current
        levels = self.window.player.live_levels(first) if track is not None and not self.window.mirror.active else None
        if levels is None:
            return {}
        return dict(song=self.window.track_ref(track).get('rel'), interval=round(levels['interval'] * 1000), first=first,
                    **{key: base64.b64encode(levels[key]).decode() for key in ('rms', 'peak')})

    def levels_entry(self, path):
        """Where to find the levels of a song of the queue (levels.find)."""
        for track in self.window.queue.tracks:
            if track.path == path:
                return self.window.levels_entry(track)
        return None

    def queue_file(self, library, relative):
        """A file of this player's queue (a song handed over: /queue/<library>/file), else None."""
        for track in self.window.queue.tracks:
            item = self.window.track_ref(track)
            if item.get('library_id') == library and item.get('rel') == relative and os.path.isfile(track.path):
                return track.path
        return None

    def queue_stream(self, library, relative):
        """The address of an episode of this player's queue that is streamed, not here as a file; else None."""
        for track in self.window.queue.tracks:
            if track.get('stream'):
                item = self.window.track_ref(track)
                if item.get('library_id') == library and item.get('rel') == relative:
                    return track['stream']
        return None

    def _send(self, events):
        with self._lock:
            subscribers = list(self._subscribers)
        for subscriber in subscribers:
            try:
                subscriber.put_nowait(events)
            except _queue.Full:         # not reading: dropped (it connects again)
                self._unsubscribe(subscriber)

    # from the server's threads

    def ask(self, function, *args):
        """function(*args) run in the GUI thread, its result (None when it does not answer in WAIT s)."""
        done, answer = threading.Event(), []

        def run():
            try:
                answer.append(function(*args))
            finally:
                done.set()
        util.call_in_gui_thread(run)
        return answer[0] if done.wait(WAIT) and answer else None

    def subscribe(self):
        subscriber = _queue.Queue(maxsize=100)
        with self._lock:
            self._subscribers.append(subscriber)
        util.call_in_gui_thread(self._followed)
        return subscriber

    def _unsubscribe(self, subscriber):
        with self._lock:
            if subscriber in self._subscribers:
                self._subscribers.remove(subscriber)
        util.call_in_gui_thread(self._followed)

    unsubscribe = _unsubscribe

    def _followed(self):
        if self._subscribers and not self._poll.isActive():
            self._poll.start()
        elif not self._subscribers:
            self._poll.stop()

    def path(self, index):
        paths = self._paths
        return paths[index] if 0 <= index < len(paths) else None

    # the server

    def start(self, port=PORT):
        if self._server is not None:
            return True
        for candidate in (port, 0):         # taken: any free one (it is announced)
            try:
                self._server = _Server(('', candidate), _Handler)
                break
            except OSError as e:
                log.warning(f'[sync] port {candidate}: {e}')
        if self._server is None:
            return False
        self._server.sync = self
        self.port = self._server.server_address[1]
        threading.Thread(target=self._server.serve_forever, name='player sync', daemon=True).start()
        log.info(f'[sync] player service on port {self.port} (LAN only), control from the LAN '
                 f'{"allowed" if control_allowed() else "not allowed"}')
        self._announce()
        return True

    def _service(self, addresses):
        """This player as announced, its control setting as it is now. at: when, so that no two are the same (older
        versions of zeroconf do not tell of a text they had a few seconds ago: on, off and on again)."""
        from cutemusic.sharing import announced_host
        return zeroconf.ServiceInfo(SERVICE, f'{device_name()} ({device_id()}).{SERVICE}', port=self.port, addresses=addresses,
                                    server=announced_host(device_id()),
                                    properties={'dev': device_id(), 'name': device_name(), 'version': __version__,
                                                'control': '1' if control_allowed() else '0', 'at': f'{time.time():.1f}'})

    def _announce(self):
        if zeroconf is None:
            log.info('[sync] no python3-zeroconf: the player not announced')
            return
        from cutemusic.sharing import Announcement
        self._announcement = Announcement('sync', 'player', self._service)
        self._announcement.start()

    def control_changed(self):
        """The control setting changed: the announcement and the followers told."""
        if self._announcement is not None:
            self._announcement.update()
            log.info(f'[sync] control from the LAN {"allowed" if control_allowed() else "not allowed"}')
        self._changed()

    def stop(self):
        if self._announcement is not None:
            self._announcement.stop()
            self._announcement = None
        if self._server is not None:
            with self._lock:
                subscribers, self._subscribers = list(self._subscribers), []
            for subscriber in subscribers:
                try:
                    subscriber.put_nowait(None)         # its stream ended
                except _queue.Full:
                    pass
            self._server.shutdown()
            self._server.server_close()
            self._server = None
            log.info('[sync] player service stopped')


class _Handler(http.server.BaseHTTPRequestHandler):
    server_version = f'AGCuteMusic/{__version__}'
    protocol_version = 'HTTP/1.1'

    def log_message(self, format, *args):
        pass

    def _json(self, data, status=200):
        body = json.dumps(data).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        sync = self.server.sync
        if not _on_lan(self.client_address[0]):
            self.send_error(403, 'LAN only')
            return
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query)
        try:
            if url.path == '/player/position':      # for those playing along (together.py): at once, in one write
                from cutemusic.together import leader_position
                body = json.dumps(leader_position(sync.window)).encode('utf-8')
                self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self._headers_buffer.append(b'\r\n' + body)
                self.flush_headers()
            elif url.path == '/player/live':
                try:
                    first = max(0, int((query.get('from') or ['0'])[0]))
                except ValueError:
                    first = 0
                self._json(sync.ask(sync.live, first) or {})
            elif url.path == '/player/info' and hasattr(sync, 'info'):      # (a Sonos room: rooms.py)
                self._json(dict(sections=sync.info()))
            elif url.path == '/player/info':
                from cutemusic.playinginfo import facts, played
                known = sync.ask(facts, sync.window)
                if known is None:
                    self.send_error(503)
                else:
                    self._json(dict(sections=[] if known['following'] else played(known)))
            elif url.path == '/player/podcasts':
                shared = sync.ask(sync.shared_podcasts) if podcasts_shared() else None
                if not podcasts_shared():
                    self._json(dict(error='podcasts not shared'), 403)
                elif shared is None:
                    self.send_error(503)
                else:
                    self._json(shared)
            elif url.path == '/player/transcribe':
                self._transcription((query.get('id') or [''])[0])
            elif url.path == '/player/time':
                self._json(dict(now=time.time()))
            elif url.path == '/player/state':
                state = sync.ask(sync.state, True)
                if state is None:
                    self.send_error(503)
                else:
                    self._json(state)
            elif url.path == '/player/events':
                self._events(sync)
            elif url.path == '/player/levels':
                self._levels(sync, query)
            elif url.path.startswith('/queue/') and url.path.endswith(('/file', '/extras', '/levels')):
                # a song of this queue, for a player it was handed over to (fetched as from a library), or its levels
                library = urllib.parse.unquote(url.path[len('/queue/'):].rsplit('/', 1)[0])
                if url.path.endswith('/extras'):
                    self._json([])
                    return
                path = sync.ask(sync.queue_file, library, (query.get('path') or [''])[0])
                stream = (sync.ask(sync.queue_stream, library, (query.get('path') or [''])[0])
                          if path is None and url.path.endswith('/file') else None)
                if stream:          # an episode streamed here: where from (a player that does not know episodes: a phone)
                    self.send_response(302)
                    self.send_header('Location', stream)
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                elif path is None:
                    self.send_error(404)
                elif url.path.endswith('/levels'):
                    self._send_levels(self._file_levels(path))
                else:
                    self._file(path)
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        sync = self.server.sync
        if not _on_lan(self.client_address[0]):
            self.send_error(403, 'LAN only')
            return
        url = urllib.parse.urlsplit(self.path)
        if url.path == '/player/transcribe':
            self._transcribe((urllib.parse.parse_qs(url.query).get('name') or [''])[0])
            return
        if url.path != '/player/command':
            self.send_error(404)
            return
        try:
            length = int(self.headers.get('Content-Length') or 0)
            command = json.loads(self.rfile.read(min(length, COMMAND_LIMIT)) or b'{}')
        except ValueError:
            self.send_error(400)
            return
        if not control_allowed() and not getattr(sync, 'own', False):
            self._json(dict(ok=False, error='control from the LAN not allowed'), 403)
            return
        answer = sync.ask(sync.command, command, self.client_address[0])
        self._json(answer or dict(ok=False, error='no answer'), 200 if answer and answer.get('ok') else 400)

    # A phone's memo written down here (phonetranscribe.py)
    def _transcribe(self, name):
        from cutemusic import phonetranscribe
        self.close_connection = True        # (refused with its audio not read: nothing else on this connection)
        if not control_allowed():
            self._json(dict(ok=False, error='control from the LAN not allowed'), 403)
            return
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            length = 0
        identifier, why = phonetranscribe.add(self.rfile, length, name)
        self._json(dict(ok=False, error=why) if why else dict(ok=True, id=identifier), 400 if why else 200)

    def _transcription(self, identifier):
        from cutemusic import phonetranscribe
        if not control_allowed():
            self._json(dict(ok=False, error='control from the LAN not allowed'), 403)
        elif not identifier:
            self._json(dict(ok=True))
        else:
            job = phonetranscribe.job(identifier)
            self._json(dict(job, ok=True) if job else dict(ok=False, error='not known here'), 200 if job else 404)

    def _file(self, path):
        from cutemusic.sharing import CHUNK, TYPES
        size = os.path.getsize(path)
        start, end = 0, size - 1
        ranged = self.headers.get('Range', '')
        if ranged.startswith('bytes='):
            first, _, last = ranged[6:].split(',')[0].partition('-')
            try:
                if first:
                    start, end = int(first), int(last) if last else size - 1
                elif last:
                    start = max(0, size - int(last))
            except ValueError:
                pass
            end = min(end, size - 1)
            if start > end:
                self.send_error(416)
                return
            self.send_response(206)
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        else:
            self.send_response(200)
        self.send_header('Content-Type', TYPES.get(os.path.splitext(path)[1].lower(), 'application/octet-stream'))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(end - start + 1))
        self.end_headers()
        with open(path, 'rb') as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                data = f.read(min(CHUNK, left))
                if not data:
                    break
                self.wfile.write(data)
                left -= len(data)

    def _levels(self, sync, query):
        path, remote, relative = None, None, None
        if query.get('index'):
            # a song of the queue, for a follower: looked for around too (levels.find)
            from cutemusic.levels import find
            try:
                path = sync.path(int(query['index'][0]))
            except ValueError:
                pass
            entry = sync.ask(sync.levels_entry, path) if path else None
            self._send_levels(find(entry) if entry else None)
            return
        # (by ref: another player looking around; only what is here or in its library, nobody else asked: no loops)
        if query.get('ref'):
            try:
                wanted = json.loads(query['ref'][0])
            except ValueError:
                wanted = None
            track = sync.ask(sync.window.resolve_ref, wanted) if wanted else None
            path = track.path if track is not None else None
            if track is not None:
                remote, relative = track.get('remote'), track.get('rel')
        data = self._file_levels(path)
        if data is None and remote and relative:
            # a song of a library on the LAN not fetched here (played on a Sonos room: the room fetches it itself):
            # its levels from that library
            from cutemusic.sharing import _get
            try:
                with _get(remote, '/levels', _timeout=30, path=relative) as response:
                    data = response.read()
            except OSError as e:
                log.info(f'[sync] levels of {relative} from {remote}: {e}')
        self._send_levels(data)

    @staticmethod
    def _file_levels(path):
        """The precomputed levels of a song's file here, as JSON; None when there are none."""
        from cutemusic.library import AUDIO_EXTENSIONS
        from cutemusic.levels import levels
        if not path or os.path.splitext(path)[1].lower() not in AUDIO_EXTENSIONS or not os.path.isfile(path):
            return None
        return levels(path)

    def _send_levels(self, data):
        if data is None:
            self.send_error(404)
            return
        gzipped = 'gzip' in (self.headers.get('Accept-Encoding') or '')
        if gzipped:
            import gzip
            data = gzip.compress(data, compresslevel=6)
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        if gzipped:
            self.send_header('Content-Encoding', 'gzip')
            self.send_header('Vary', 'Accept-Encoding')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _events(self, sync):
        state = sync.ask(sync.state)
        if state is None:
            self.send_error(503)
            return
        subscriber = sync.subscribe()
        who = self.client_address[0]
        log.info(f'[sync] {who} follows the player')
        util.call_in_gui_thread(lambda: sync.window.auto_follow.heard_of(who))
        self.close_connection = True
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Cache-Control', 'no-cache')
            self.send_header('Connection', 'close')
            self.end_headers()
            self._event('state', {key: value for key, value in state.items() if key != 'queue'})
            self._event('queue', dict(seq=state['seq'], queue_seq=state['queue_seq'], queue=state['queue'], index=state['index']))
            sync._sent_queue_seq = max(sync._sent_queue_seq, state['queue_seq'])
            while True:
                try:
                    events = subscriber.get(timeout=KEEPALIVE)
                except _queue.Empty:
                    self.wfile.write(b': keepalive\n\n')
                    self.wfile.flush()
                    continue
                if events is None:
                    break
                for kind, data in events:
                    self._event(kind, data)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            sync.unsubscribe(subscriber)
            log.info(f'[sync] {who} no longer follows the player')

    def _event(self, kind, data):
        self.wfile.write(f'event: {kind}\ndata: {json.dumps(data, separators=(",", ":"))}\n\n'.encode('utf-8'))
        self.wfile.flush()


class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        import sys
        error = sys.exc_info()[1]
        if isinstance(error, (ConnectionError, TimeoutError)):
            return
        log.warning(f'[sync] request from {client_address[0]}: {error!r}')



# Following another instance (patch 3: a mirror, read-only)

import base64
import gzip

from PyQt6.QtCore import pyqtSignal

from cutemusic.library import Track

RETRY = 3               # s between attempts to reach a player
RETRY_MOST = 30         # s at most: the wait doubles while it does not answer (a phone asleep, gone)
SILENT = 35             # s without anything from it (a keepalive comes every KEEPALIVE s): gone, shown paused
TICK = 40               # ms: the meters while it plays


def _told_last(zc, info):
    """The properties a service was announced with last. Announced again, zeroconf keeps the text before it for a second
    more, and may answer with that one (a setting turned on, then off: still on): the one with the longest to live."""
    try:
        texts = [record for record in zc.cache.get_all_by_details(info.name, 16, 1) if getattr(record, 'text', None)]     # (TXT, IN)
        if len(texts) > 1:
            last = max(texts, key=lambda record: record.created + record.ttl * 1000)
            return zeroconf.ServiceInfo(info.type, info.name, properties=last.text).properties or {}
    except Exception as e:          # (a version of zeroconf with another cache)
        log.info(f'[sync] announcements of {info.name}: {e!r}')
    return info.properties or {}


class PlayerDiscovery(QObject):
    """The players on the LAN (_agcuteplayer._tcp): changed([{name, dev, address, control}]), not this one."""

    changed = pyqtSignal(list)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.players = {}           # service name: entry
        self.everyone = False       # this computer's own too (the headless service: rooms.RoomGuard)
        self._search = None

    def start(self):
        if zeroconf is None or self._search is not None:
            return
        from cutemusic.sharing import Search
        own, discovery = device_id(), self

        def found(zc, kind, name):
            info = zc.get_service_info(kind, name, timeout=2000)
            if info is None:
                return
            properties = {key.decode(): (value or b'').decode() for key, value in _told_last(zc, info).items()}
            addresses = info.parsed_addresses()
            if (properties.get('dev') == own and not discovery.everyone) or not addresses:
                return
            entry = dict(name=properties.get('name') or name.split('.')[0], dev=properties.get('dev', name),
                         address=f'http://{addresses[0]}:{info.port}', control=properties.get('control') == '1',
                         mobile=properties.get('version') == 'mobile')
            util.call_in_gui_thread(discovery._add, name, entry)

        def lost(name):
            util.call_in_gui_thread(discovery._remove, name)

        def only(names):
            util.call_in_gui_thread(discovery._only, names)
        self._search = Search('sync', 'players', SERVICE, found, lost, only)
        self._search.start()

    def _add(self, name, entry):
        if self.players.get(name) != entry:
            if name not in self.players:
                log.info(f'[sync] found the player of {entry["name"]} at {entry["address"]}')
            self.players[name] = entry
            self.changed.emit(list(self.players.values()))

    def _remove(self, name):
        if self.players.pop(name, None) is not None:
            self.changed.emit(list(self.players.values()))

    def _only(self, names):
        for name in [name for name in self.players if name not in names]:
            log.info(f'[sync] {self.players[name]["name"]} not found again')
            self._remove(name)

    def stop(self):
        if self._search is not None:
            self._search.stop()
            self._search = None


def _get(address, path, timeout=5):
    request = urllib.request.Request(address + path, headers={'Accept-Encoding': 'gzip'})
    return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout)


def clock_offset(address, samples=3):
    """The followed player's clock minus ours (s), from the sample with the shortest round trip; None unreachable."""
    best = None
    for _ in range(samples):
        sent = time.time()
        with _get(address, '/player/time') as response:
            now = json.loads(response.read())['now']
        back = time.time()
        if best is None or back - sent < best[0]:
            best = (back - sent, now - (sent + back) / 2)
    return best[1]


def _decode_levels(data):
    """{interval (s), frames, rms, peak (bytes: L R a frame, -dB x 2)} of /player/levels' JSON, or None."""
    try:
        levels = json.loads(data)
        if not levels.get('frames'):
            return None
        return dict(interval=levels['interval'] / 1000.0, frames=levels['frames'],
                    rms=base64.b64decode(levels['rms']), peak=base64.b64decode(levels['peak']))
    except (ValueError, KeyError, TypeError):
        return None


class _Stream(QObject):
    """The followed player's events, read in a thread: state(dict), queue(dict) in the GUI thread, reached(bool)."""

    state = pyqtSignal(dict)
    queue = pyqtSignal(dict)
    reached = pyqtSignal(bool)

    def __init__(self, address, parent=None, name=None):
        super().__init__(parent)
        self.address = address
        self.name = name or address
        self.offset = 0.0
        self._stop = threading.Event()
        self._wake = threading.Event()
        threading.Thread(target=self._run, name='player followed', daemon=True).start()

    def stop(self):
        self._stop.set()
        self._wake.set()

    def again(self):
        """Tried at once (it was heard of), not after the wait."""
        self._wake.set()

    def _run(self):
        wait, gone = RETRY, None        # gone: since when it does not answer (told once, then when it is back)
        while not self._stop.is_set():
            heard = False
            try:
                self.offset = clock_offset(self.address)
                with _get(self.address, '/player/events', timeout=SILENT) as response:
                    util.call_in_gui_thread(self._emit, 'reached', True)
                    kind, data = None, []
                    for raw in response:
                        if self._stop.is_set():
                            return
                        if not heard:
                            heard, wait = True, RETRY
                            if gone is not None:
                                log.info(f'[sync] {self.name} answers again, after {time.monotonic() - gone:.0f} s')
                                gone = None
                        line = raw.decode('utf-8').rstrip('\r\n')
                        if line.startswith('event:'):
                            kind = line[6:].strip()
                        elif line.startswith('data:'):
                            data.append(line[5:].lstrip())
                        elif not line and kind and data:
                            try:
                                message = json.loads('\n'.join(data))
                            except ValueError:
                                message = None
                            if message is not None and kind in ('state', 'queue'):
                                util.call_in_gui_thread(self._emit, kind, message)
                            kind, data = None, []
            except Exception as e:
                if self._stop.is_set():
                    return
                if gone is None:
                    gone = time.monotonic()
                    log.info(f'[sync] {self.name} ({self.address}) ' +
                             (f'silent for {SILENT} s' if heard else f'not answering ({e})') +
                             ': tried again, less and less often')
            util.call_in_gui_thread(self._emit, 'reached', False)
            self._wake.wait(wait)
            self._wake.clear()
            if not heard:
                wait = min(RETRY_MOST, wait * 2)

    def _emit(self, name, value):
        """(in the GUI thread) the signal name emitted, unless stopped: the thread never touches the Qt object,
        which may be gone by then (deleteLater once stopped)."""
        if self._stop.is_set():
            return
        try:
            getattr(self, name).emit(value)
        except RuntimeError:        # (deleted meanwhile)
            pass


class _Shown(object):
    """A followed queue as the Queue tab reads a Queue: tracks, order (the play order already), position."""

    def __init__(self, tracks, position):
        self.tracks = tracks
        self.order = list(range(len(tracks)))
        self.position = position

    @property
    def current(self):
        return self.tracks[self.position] if 0 <= self.position < len(self.tracks) else None


class Mirror(QObject):
    """This window showing another instance's player: its track, position, play state, lyrics and meters; the local
    pipeline left alone (paused). following(name or '') when it starts and stops."""

    following = pyqtSignal(str)

    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self.entry = None
        self._stream = None
        self._state = {}
        self._queue = []
        self._queue_seq = None
        self._shown = None          # (queue_seq, index) of the track shown
        self._levels = None
        self._live = None           # the followed player's as it measures them: [rel, interval (s), rms, peak]
        self._live_asked = 0.0      # when they were last asked; inf: that player has none to tell (an older version)
        self._levels_for = None
        self._levels_known = {}     # _levels_key: the levels found, the next songs' ahead
        self._levels_lock = threading.Lock()
        self._levels_from = {}      # _levels_key: where they come from (the Info panel)
        self._levels_locks = {}     # _levels_key: looked for once at a time
        self._ahead_again = False
        self._timer = QTimer(self, interval=TICK)
        self._timer.timeout.connect(self._tick)
        self._ticks = 0
        self.outputs = None         # the followed player's outputs ([name...]), its kinds ({None: default's name,
        self.kinds = None           # name: kind}) and the one it plays on (None: its system default)
        self.output = None

    @property
    def active(self):
        return self.entry is not None

    def follow(self, entry, state=None):
        """entry's player followed, this one's paused; state: that player's, when known: driving the Sonos room this one
        plays on, the room is left to it and goes on (pausing here would stop its music too)."""
        self.stop(quiet=True, again=True)
        self.entry = entry
        log.info(f'[sync] following {entry["name"]} at {entry["address"]}')
        window = self.window
        from cutemusic import sonos
        theirs = sonos.room_of(((state or {}).get('output') or {}).get('output_id'))
        if sonos.same_room(sonos.room_of(window.player.output), theirs):
            log.info(f'[sync] {entry["name"]} drives {theirs} too: the room left to it, not paused')
            window.player.release_room()
        elif window.player.state == 'playing':
            window.player.pause()
        self._stream = _Stream(entry['address'], self, entry['name'])
        self._stream.state.connect(self._got_state)
        self._stream.queue.connect(self._got_queue)
        self._stream.reached.connect(self._reached)
        window.now_playing.setText(f'Following {entry["name"]}...')
        window.together.leader_changed()        # (playing along: with this one from now on)
        self.following.emit(entry['name'])

    def stop(self, quiet=False, again=False):
        """again: another one is followed at once."""
        if self.entry is None:
            return
        if not again:
            self.window.together.stop()
        log.info(f'[sync] no longer following {self.entry["name"]}')
        self._stream.stop()
        self._stream.deleteLater()
        self._stream, self.entry = None, None
        self._timer.stop()
        self._state, self._queue, self._queue_seq, self._shown, self._levels, self._levels_for = {}, [], None, None, None, None
        self._live, self._live_asked = None, 0.0
        self._told = None
        self.outputs, self.kinds, self.output = None, None, None
        self._followed = None
        if quiet:
            return
        window = self.window
        window._refresh_queue_view()
        window.show_followed_volume(window.player._volume, window.player.muted)     # this computer's again
        window._output_tooltip()
        window._amp_outputs()
        window.player.levels.emit([], [])
        window._update_track(window.queue.current)          # this computer's own again, where it was left
        window._state_changed(window.player.state)
        self.following.emit('')

    @property
    def state(self):
        """The followed player's: playing, paused, stopped (also before its first state)."""
        return self._state.get('state') or 'stopped'

    # what it tells

    def _reached(self, reached):
        if not reached and self._state.get('state') == 'playing':      # gone: shown paused where it was
            self._state = dict(self._state, state='paused', anchor=dict(pos=self._position(), at=time.time() + self._offset))
            self._apply()
        if not reached:
            self.window.browser.status.setText(f'{self.entry["name"]}: not reachable, trying again')

    @property
    def _offset(self):
        return self._stream.offset if self._stream is not None else 0.0

    @property
    def queue_seq(self):
        return self._queue_seq

    def followed_queue(self):
        """The followed player's queue for the Queue tab: an object as Queue (tracks, order, position), its tracks
        resolved here, else made of their tags and marked unavailable (greyed); None before it is known."""
        if self._queue_seq is None:
            return None
        if self._followed is None or self._followed[0] != self._queue_seq:
            tracks = []
            for item in self._queue:
                track = self.window.resolve_ref(item) if isinstance(item, dict) else None
                if track is None:
                    track = Track(path='', title='', artist='', albumartist='', album='', genres=[], year=0, track=0,
                                  disc=0, duration=0.0, colors=[], unavailable=True)
                    track.update({key: value for key, value in ((item or {}).get('tags') or {}).items() if key in TAGS})
                tracks.append(track)
            self._followed = (self._queue_seq, tracks)
        tracks = self._followed[1]
        index = self._state.get('index', -1)
        return _Shown(tracks, index if isinstance(index, int) and -1 <= index < len(tracks) else -1)

    _followed = None

    def _got_queue(self, message):
        self._queue = message.get('queue') or []
        self._queue_seq = message.get('queue_seq')
        self.window._refresh_queue_view()
        self.window.together.news()
        if self._state:         # the track shown resolved again against this queue
            self._shown = None
            self._apply()

    def _got_state(self, state):
        self._log_state(state)
        owner = state.get('owner')
        if owner and owner != self.entry['dev']:        # it follows another one itself: that one followed instead
            if owner == device_id():                    # (this one: the music is here, nothing to follow)
                log.info(f'[sync] {self.entry["name"]} follows this one: no longer following it')
                self.stop()
                return
            entry = next((e for e in self.window.player_discovery.players.values() if e['dev'] == owner), None)
            if entry is not None:
                log.info(f'[sync] {self.entry["name"]} follows {entry["name"]}: following {entry["name"]}')
                self.follow(entry)
                return
        self._state = state
        self.window.together.news()
        self._apply()

    def _log_state(self, state):
        """A state received from the player followed: logged when it changed (play state, track, owner, queue) or
        when its position is not where it was counted to be here (more than 2 s off: a seek, or a bad anchor)."""
        anchor = state.get('anchor') or {}
        told = (state.get('state'), state.get('index'), state.get('owner'), state.get('queue_seq'))
        counted = self._position() if self._state else None
        position = float(anchor.get('pos') or 0)
        if state.get('state') == 'playing':
            position += time.time() - (float(anchor.get('at') or 0) - self._offset)
        off = counted is not None and self._state.get('state') == 'playing' and abs(position - counted) > 2
        if told != getattr(self, '_told', None) or off:
            self._told = told
            log.info(f'[sync] from {self.entry["name"]} #{state.get("seq")}: {state.get("state")} at {position:.1f} s'
                     + (f' (counted here {counted:.1f} s)' if off else '')
                     + f', track {int(state.get("index", -1)) + 1}, queue #{state.get("queue_seq")}, owner '
                     f'{"itself" if state.get("owner") == self.entry["dev"] else state.get("owner")}, '
                     f'clock offset {self._offset:+.3f} s')

    def _position(self):
        state = self._state
        anchor = state.get('anchor') or {}
        pos = float(anchor.get('pos') or 0)
        if state.get('state') == 'playing':
            pos += time.time() - (float(anchor.get('at') or 0) - self._offset)
        duration = float(state.get('duration') or 0)
        return max(0.0, min(pos, duration) if duration else pos)

    def _apply(self):
        window, state = self.window, self._state
        index = state.get('index', -1)
        shown = (state.get('queue_seq'), index)
        if shown != self._shown and self._queue_seq is not None:       # (its queue comes right after the first state)
            self._shown = shown
            self._show_track(index)
            window._refresh_queue_view()
        self._note_played(index)
        window._state_changed(state.get('state') or 'stopped')
        window.show_waiting()
        window.show_followed_volume(float(state.get('volume') or 0), bool(state.get('muted')))
        output = (state.get('output') or {}).get('output_id') or None
        from cutemusic import sonos
        if sonos.room_of(output):
            sonos.rooms()           # (looked for again when stale: the rooms of its group, named in the play bar)
        if output != self.output or self.outputs is None:
            self.output = output
            self._read_outputs()
        self._show_position()
        if state.get('state') == 'playing':
            self._timer.start()
        else:
            self._timer.stop()
            window.player.levels.emit([], [])

    _noted = None       # (the player, the song, its place) last put in the history

    def _note_played(self, index):
        """The song the followed player plays put in this one's history, once as it starts playing."""
        if self._state.get('state') != 'playing' or self._queue_seq is None or self._state.get('queue_seq') != self._queue_seq:
            return
        key = self._levels_key(index)
        if key is None:
            return
        position, noted = self._position(), (self.entry['dev'], key)
        if noted == self._noted and not (position < 5 and self._noted_at > 30):
            self._noted_at = max(self._noted_at, position)
            return              # (the same one going on; not one started again: repeated, gone back to its start)
        self._noted, self._noted_at = noted, position
        try:
            self.window.followed_played(self._queue[index], self.entry, position)
        except Exception as e:
            log.warning(f'[history] {key[2]}: {e!r}')

    _noted_at = 0.0

    def _read_outputs(self):
        """The followed player's outputs read (in a thread), then shown: the output label, the amplifier."""
        address = self.entry['address']

        def read():
            state = remote_state(address)
            util.call_in_gui_thread(self._got_outputs, address, state)
        threading.Thread(target=read, name='outputs followed', daemon=True).start()
        self.window._output_tooltip()

    def _got_outputs(self, address, state):
        if self.entry is None or self.entry['address'] != address or state is None:
            return
        self.outputs = list(state.get('outputs') or [])
        self.kinds = {(None if name == '' else name): kind for name, kind in (state.get('kinds') or {}).items()}
        self.output = (state.get('output') or {}).get('output_id') or None
        self.window._output_tooltip()
        self.window._amp_outputs()

    def _show_track(self, index):
        window, state = self.window, self._state
        ref_ = self._queue[index] if 0 <= index < len(self._queue) else None
        info = state.get('track')
        if ref_ is None and info is None:
            window._update_track(None)
            return
        track = window.resolve_ref(ref_) if ref_ is not None else None
        here = track is not None
        if track is None:       # not here: its tags only (the cover and lyrics as found online)
            track = Track(path=os.path.join(util.CONFIG_DIR, 'remote', '-', 'unavailable'), title='', artist='',
                          albumartist='', album='', genres=[], year=0, track=0, disc=0, duration=0.0, colors=[])
            track.update({key: value for key, value in (info or {}).items() if value is not None})
        if track.get('stream'):
            log.info(f'[sync] {self.entry["name"]}: {track.display_title}, streamed there from {track["stream"]}')
        window._update_track(track, lyrics=False)
        window.next_up.setText('')
        name = self.entry['name']
        by = f', started by {self.entry["by"]}' if self.entry.get('by') else ''         # (a Sonos room: rooms.py)
        window.browser.status.setText(f'Following {name}{by}' + ('' if here else f': {track.display_title} is not available here'))
        self._levels_for = wanted = (state.get('queue_seq'), index)
        key = self._levels_key(index)
        self._live, self._live_asked = None, 0.0
        self._levels = self._levels_known.get(key)      # (found ahead: there from its first second)
        self._ahead_again = False
        job = None if self._levels is not None else self._levels_job(index, track, here, ref_)
        ahead = self._jobs_ahead(index)

        def fetch():
            if job is not None:
                levels = self._find_levels(*job)
                if levels is None and wanted == self._levels_for:
                    log.info(f'[levels] {job[1]}: none worked out: live from {name}, if it tells them')
                util.call_in_gui_thread(self._got_levels, wanted, levels)
            self._find_ahead(ahead, wanted)
        threading.Thread(target=fetch, name='levels followed', daemon=True).start()

    # The levels of the followed queue's songs, the next ones' found while one plays

    AHEAD = 2               # songs
    AHEAD_AGAIN = 45        # s before the end of a song: those ahead not found yet looked for once more
    LEVELS_KEPT = 12        # songs

    def _levels_key(self, index):
        """A song of the followed queue, whatever its place in it (the queue edited: the same)."""
        item = self._queue[index] if 0 <= index < len(self._queue) else None
        if not isinstance(item, dict):
            return None
        return (item.get('library_id'), item.get('rel'), (item.get('tags') or {}).get('title'))

    def _levels_job(self, index, track, here, ref_):
        """What _find_levels takes, made in the GUI thread."""
        entry = (self.window.levels_entry(track) if here else
                 self.window.levels_entry_of(ref_) if isinstance(ref_, dict) else None)
        if self.entry.get('room') and entry is not None and here and track.get('stream') and not os.path.exists(track.path):
            entry['stream'] = track['stream']           # (a Sonos room going on by itself: nobody else to ask)
        return self._levels_key(index), track.display_title, entry, self.entry['name'], self.entry['address'], index

    def _jobs_ahead(self, index):
        """The jobs of the songs after index not known yet (the first ones again, when the queue repeats)."""
        count, jobs = len(self._queue), []
        for step in range(1, self.AHEAD + 1):
            following = index + step
            if following >= count and self._state.get('repeat') and count:
                following %= count
            item = self._queue[following] if 0 <= following < count and following != index else None
            if not isinstance(item, dict) or self._levels_key(following) in self._levels_known:
                continue
            track = self.window.resolve_ref(item)
            here = track is not None
            if track is None:
                tags = item.get('tags') or {}
                track = Track(path='', title=tags.get('title') or item.get('rel') or '', artist='', albumartist='', album='',
                              genres=[], year=0, track=0, disc=0, duration=0.0, colors=[])
            jobs.append(self._levels_job(following, track, here, item))
        return jobs

    def _find_ahead(self, jobs, wanted):
        """In a thread: the jobs one after the other, until another song plays (that one looks ahead itself)."""
        for job in jobs:
            if wanted != self._levels_for:
                return
            self._find_levels(*job, ahead=True)

    def _find_levels(self, key, title, entry, name, address, index, ahead=False):
        """In a thread: a followed song's levels, kept; None: nobody has them. Looked for once at a time (the song
        starting while it is looked for ahead waits for that)."""
        from cutemusic.levels import find, origin
        with self._levels_lock:
            lock = self._levels_locks.setdefault(key, threading.Lock())
        with lock:
            levels = self._levels_known.get(key)
            if levels is not None:
                return levels
            # here or in a library on the LAN first: at once, where a phone may take half a minute to work them out
            data = find(entry, ahead=ahead, near=True) if entry is not None else None
            levels = _decode_levels(data) if data else None
            where = origin(entry.get('path') or '') if levels is not None else None
            # the player followed, by the song's place in its queue (the same one still there)
            if levels is None and self.entry is not None and self.entry['address'] == address and self._levels_key(index) == key:
                said, started = title + (' (next)' if ahead else ''), time.time()
                try:
                    with _get(address, f'/player/levels?index={index}', timeout=60) as response:
                        data = response.read()
                        if response.headers.get('Content-Encoding') == 'gzip':
                            data = gzip.decompress(data)
                    levels = _decode_levels(data)
                    where = f'From {name}, which plays it'
                    log.info(f'[levels] {said}: {"from" if levels else "not readable, from"} {name}, '
                             f'{time.time() - started:.1f} s')
                except Exception as e:
                    log.info(f'[levels] {said}: none from {name} ({address}): {e}')
            if levels is None and entry is not None:
                partly = wanted = None
                if not ahead and entry.get('stream'):       # (a Sonos room plays it: worked out here from the episode)
                    def wanted():
                        return self.entry is not None and self.entry['address'] == address and self._levels_key(self._state.get('index', -1)) == key

                    def partly(so_far):
                        if wanted():
                            self._levels = so_far
                data = find(entry, ahead=ahead, partly=partly, wanted=wanted)
                levels = _decode_levels(data) if data else None
                where = origin(entry.get('path') or '')
            if levels is not None and key is not None:
                with self._levels_lock:
                    self._levels_known[key], self._levels_from[key] = levels, where
                    while len(self._levels_known) > self.LEVELS_KEPT:
                        oldest = next(iter(self._levels_known))
                        del self._levels_known[oldest]
                        self._levels_from.pop(oldest, None)
                        self._levels_locks.pop(oldest, None)
            return levels

    LIVE = 0.7              # s between two looks at them

    def _live_levels(self):
        """Nobody has the levels of the song playing: those the followed player measures as it plays it, asked for the
        next moments again and again; as _decode_levels', None while there are none."""
        ref_ = self._queue[self._state.get('index', -1)] if 0 <= self._state.get('index', -1) < len(self._queue) else {}
        now = time.monotonic()
        if now - self._live_asked > self.LIVE:
            self._live_asked = now
            interval = self._live[1] if self._live else 0.05
            wanted, address = max(0, int(self._position() / interval) - 10), self.entry['address']

            def ask():
                try:
                    with _get(address, f'/player/live?from={wanted}', timeout=5) as response:
                        answer = json.loads(response.read())
                except urllib.error.HTTPError as e:
                    answer = None if e.code == 404 else {}
                except Exception:
                    answer = {}
                util.call_in_gui_thread(self._got_live, ref_.get('rel'), answer)
            threading.Thread(target=ask, name='levels live', daemon=True).start()
        return None if self._live is None else dict(interval=self._live[1], frames=len(self._live[2]) // 2, rms=self._live[2],
                                                    peak=self._live[3])

    def _got_live(self, rel, answer):
        if answer is None:
            self._live_asked = float('inf')         # (not again for this song)
            return
        index = self._state.get('index', -1)
        playing = self._queue[index].get('rel') if 0 <= index < len(self._queue) else None
        if not answer.get('rms') or answer.get('song') != rel or rel != playing:
            return
        try:
            first, rms, peak = int(answer['first']), base64.b64decode(answer['rms']), base64.b64decode(answer['peak'])
            interval = float(answer['interval']) / 1000
        except (KeyError, TypeError, ValueError):
            return
        if not 0 <= first < 10 ** 7 or interval <= 0:
            return
        if self._live is None or self._live[0] != rel:
            self._live = [rel, interval, bytearray(), bytearray()]
            log.info(f'[levels] {rel}: live from {self.entry["name"]}')
        for kept, came in ((self._live[2], rms), (self._live[3], peak)):
            if len(kept) < first * 2:
                kept.extend(b'\x78' * (first * 2 - len(kept)))
            kept[first * 2:first * 2 + len(came)] = came

    def levels_told(self):
        """Where the meters' levels come from, for the Info panel."""
        if self._levels is None and self._live is not None:
            return f'Live from {self.entry["name"]}, as it plays'
        if self._levels is None:
            return 'None: nobody on the LAN has them yet (the meters are dead)'
        key = self._levels_key(self._state.get('index', -1))
        return self._levels_from.get(key) or 'Found on the LAN'

    def _look_ahead_again(self):
        """Near the end of a song: the next ones' levels not found when it started, once more."""
        duration = float(self._state.get('duration') or 0)
        if self._ahead_again or not duration or self._levels_for is None or duration - self._position() > self.AHEAD_AGAIN:
            return
        self._ahead_again = True
        jobs = self._jobs_ahead(self._levels_for[1])
        if jobs:
            threading.Thread(target=self._find_ahead, args=(jobs, self._levels_for), name='levels ahead', daemon=True).start()

    def _got_levels(self, wanted, levels):
        if wanted == self._levels_for:
            self._levels = levels

    def _show_position(self):
        window = self.window
        seconds = self._position()
        duration = float(self._state.get('duration') or 0)
        if duration:
            window._duration = duration
        window._show_position(seconds)

    def _tick(self):
        window = self.window
        self._ticks += 1
        if self._ticks % 6 == 0:            # the play bar, lyrics: a few times a second
            self._show_position()
        if self._ticks % 50 == 0:
            self._look_ahead_again()
            self._note_played(self._state.get('index', -1))
        # (docked: the window hidden, the dock's meter shown)
        if not window.dock.isVisible() and (window.isMinimized() or not window.isVisible()):
            return
        levels = self._levels or self._live_levels()
        if levels is None:
            return
        frame = int(self._position() / levels['interval'])
        if not 0 <= frame < levels['frames']:
            window.player.levels.emit([], [])
            return
        rms, peak = levels['rms'][frame * 2:frame * 2 + 2], levels['peak'][frame * 2:frame * 2 + 2]
        window.player.levels.emit([-value / 2.0 for value in rms], [-value / 2.0 for value in peak])



class AutoFollow(QObject):
    """With control from the LAN allowed here, the players on the LAN that allow it too are one player: the one that
    started playing last is followed (Mirror), its own player paused; playing here makes this one followed by the
    others. Each such player watched through its events (_Stream)."""

    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self._watched = {}          # dev: (_Stream, entry)
        self._states = {}           # dev: its last state
        self._started = {}          # dev: when (our clock) it was seen starting to play
        self._local = 0.0           # when this one started playing here
        window.player_discovery.changed.connect(lambda players: self.update())
        window.player.state_changed.connect(self._local_state)

    def update(self):
        """The players watched: those that allow control, while this one does."""
        wanted = {}
        if control_allowed():
            wanted = {entry['dev']: entry for entry in self.window.player_discovery.players.values() if entry.get('control')}
        for dev in list(self._watched):
            stream, entry = self._watched[dev]
            if dev not in wanted or wanted[dev]['address'] != entry['address']:
                stream.stop()
                stream.deleteLater()
                del self._watched[dev]
                self._states.pop(dev, None)
                if self.window.mirror.active and self.window.mirror.entry['dev'] == dev and dev not in wanted:
                    log.info(f'[sync] {entry["name"]} no longer in the group: not followed')
                    self.window.mirror.stop()
        for dev, entry in wanted.items():
            if dev not in self._watched:
                log.info(f'[sync] {entry["name"]} watched: followed when it plays')
                stream = _Stream(entry['address'], self, entry['name'])
                stream.state.connect(lambda state, dev=dev: self._state(dev, state))
                self._watched[dev] = (stream, entry)

    def heard_of(self, address):
        """The player at this IP address asked something here: it is awake, tried again at once."""
        streams = [stream for stream, _ in self._watched.values()]
        if self.window.mirror.active:
            streams.append(self.window.mirror._stream)
        for stream in streams:
            if urllib.parse.urlsplit(stream.address).hostname == address:
                stream.again()

    def stop(self):
        for stream, _ in self._watched.values():
            stream.stop()
        self._watched = {}

    def along(self, leader):
        """The other players playing along with the one whose id is leader: [(name, state)]."""
        return [(self._watched[dev][1]['name'], state) for dev, state in self._states.items() if dev in self._watched
                and state.get('owner') == leader and (state.get('together') or {}).get('on')]

    def _local_state(self, state):
        if state == 'playing' and not self.window.mirror.active:
            self._local = time.time()

    def _state(self, dev, state):
        before = self._states.get(dev)
        self._states[dev] = state
        if [((s or {}).get('together') or {}).get('on') and s.get('owner') for s in (before, state)] != [None, None]:
            self.window._output_tooltip()       # (playing along, or no longer: the group named there)
        if state.get('state') != 'playing' or state.get('owner', dev) != dev:     # (a follower: not the music)
            return
        mirror, player = self.window.mirror, self.window.player
        if before is None:          # playing when first seen: followed only when idle here
            if player.state == 'playing' or mirror.active:
                return
        elif before.get('state') == 'playing':
            return
        self._started[dev] = time.time()
        if mirror.active and mirror.entry['dev'] == dev:
            return
        if not control_allowed() or dev not in self._watched:
            return
        entry = self._watched[dev][1]
        log.info(f'[sync] {entry["name"]} started playing on '
                 f'{(state.get("output") or {}).get("output_id") or "its own output"}: followed' +
                 (' (this one no longer)' if player.state == 'playing' else ''))
        mirror.follow(entry, state)



_unreachable = set()        # the players' addresses not answering /player/state the last time they were asked


def reachable(address):
    """Whether the player at address answered the last time (never asked: yes)."""
    return address not in _unreachable


def remote_state(address, timeout=2):
    """A player's /player/state (with its outputs), or None (then not reachable(), till it answers again)."""
    try:
        with _get(address, '/player/state', timeout=timeout) as response:
            data = response.read()
            if response.headers.get('Content-Encoding') == 'gzip':
                data = gzip.decompress(data)
            if address in _unreachable:
                _unreachable.discard(address)
                log.info(f'[sync] {address} answers again')
            return json.loads(data)
    except Exception as e:
        if address not in _unreachable:         # (told once, then when it is back)
            _unreachable.add(address)
            log.info(f'[sync] {address} not answering: {e}')
        return None


def remote_podcasts(address, timeout=4):
    """The shows another device shares, [{feed, title, author, image}]; None when it does not share them (or is of a
    version that cannot); OSError or ValueError when it does not answer as it should."""
    try:
        with _get(address, '/player/podcasts', timeout=timeout) as response:
            data = response.read(4 * 1024 * 1024)
            if response.headers.get('Content-Encoding') == 'gzip':
                data = gzip.decompress(data)
    except urllib.error.HTTPError as e:
        if e.code in (403, 404):
            return None
        raise
    answer = json.loads(data)
    shows = answer.get('shows') if isinstance(answer, dict) else None
    found = {}
    for show in shows if isinstance(shows, list) else []:
        feed = show.get('feed') if isinstance(show, dict) else None
        if isinstance(feed, str) and feed.lower().startswith(('http://', 'https://')):
            found.setdefault(feed, dict(feed=feed, title=str(show.get('title') or feed), author=str(show.get('author') or ''),
                                        image=str(show.get('image') or '')))
    return list(found.values())


def send_command(address, command, timeout=5):
    """{ok, error} of a command posted to a player."""
    request = urllib.request.Request(address + '/player/command', data=json.dumps(command).encode(),
                                     headers={'Content-Type': 'application/json'}, method='POST')
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read())
        except ValueError:
            return dict(ok=False, error=str(e))
    except Exception as e:
        return dict(ok=False, error=str(e))
