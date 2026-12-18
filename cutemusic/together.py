"""Playing together: this computer playing what the player it follows plays, at the same moment (multi-room,
doc/player-sync.md part 3). One leads: the player that has the queue, its playback untouched by those playing along.
The others follow it (sync.Mirror: its queue, its controls) and play each song themselves, from the same file (their
library's, the LAN's, else fetched from it), on a clock steered after the leader's position:

- The leader tells where it is (GET /player/position: the pipeline's position and its monotonic clock at that moment,
  from the server's thread, nothing of the window asked).
- _Where: the leader's position on this computer's clock, from many such answers: the difference of the two clocks,
  from those with the shortest round trips of the last minute, and its position on its own clock.
- _Voice: one song in a pipeline of its own, its clock a Gst.SystemClock calibrated so that its time is the leader's
  position (+ OFFSET): GStreamer then plays each sample when the leader does. A difference is eased in by the clock's
  rate (SLEW at most, not heard), a large one (a seek) starts the song again there. The output's
  clock is not observed by GStreamer (off by 100 ms after a start through PipeWire, chased: the sound garbled): its
  calibration is set here, from player.PlayedLine.
- The next song is ready before its start and begins by itself where this one ends: no gap at the songs' changes.
- delay: ms this output is told to play later (below 0: earlier), per output (a Bluetooth headset, an amplifier with
  its own processing), remembered. The leader's: the others as much the other way, its own playback never touched.
- The file is the leader's very file (its library and path there, or a copy of the same name here), never another
  encoding of the song: its samples would be elsewhere in time.

Sonos rooms are a group of their own (sonos.py): a leader playing on one leads nobody here.
"""

import http.client
import json
import os
import statistics
import threading
import time
import urllib.parse
from collections import deque
from types import SimpleNamespace

from PyQt6.QtCore import QObject, QTimer, QUrl, Qt, pyqtSignal
from PyQt6.QtWidgets import QCheckBox, QComboBox, QDialog, QGridLayout, QLabel, QSlider, QSpinBox, QVBoxLayout

from cutemusic import util
from cutemusic.player import PlayedLine
from cutemusic.util import log

try:
    import gi
    gi.require_version('Gst', '1.0')
    from gi.repository import GObject, Gst
    Gst.init([])
except (ImportError, ValueError):
    Gst = None


__all__ = ['Together', 'TogetherPanel', 'leader_position', 'available', 'MAX_DELAY']


OFFSET = 10 ** 6        # s: the voices' clocks run this far ahead of the position (never below 0)
MAX_DELAY = 500         # ms, either way
LEAD = 0.35             # s a song is prepared ahead of where it starts (its seek)
SLEW = 0.004            # the clock's rate at most this off (0.4 %: 4 ms a second, not heard)
HURRY = 0.010, 0.01     # s: more than this off, at most 1 % (a delay being set, a start that was a little off)
EASE = 2.5              # s a difference is eased in over, the slew allowing
FINE = 0.003, 10.0      # s: a smaller one than this, over that many s (the looks' own noise not followed)
APART = 0.1             # s: more than this off, the song is started again where it should be
IN_SYNC = 0.015         # s: told as in sync
POLL = 0.25             # s between two looks at the leader's position
BURST = 8               # looks at once after a start, a seek, another song
WINDOW = 60.0           # s of looks kept
DRIFT = 0.0002          # s a second: what two computers' clocks may drift apart
AHEAD = 25.0            # s before a song's end the next one is made ready, STARTED its clock set going
STARTED = 4.0
LOST = 10.0             # s without the leader: silent (until then the music goes on)


def available():
    return Gst is not None


def leader_position(window):
    """This player's position for those playing along, from the server's thread: {state, song: [library id, path there],
    pos (s), mono: this computer's monotonic time at it, by: ms its output is told to be later}; sonos: it plays on a
    room. state: the player's, 'starting' while it plays but its position is not known yet."""
    player, track = window.player, window.queue.current
    state = player.state
    answer = dict(state=state, song=None, pos=0.0, mono=time.monotonic(), by=window.together.led_by)
    if track is not None:
        answer['song'] = window.together.song_of(track)
    if player.remote_output:
        return dict(answer, sonos=True)
    if state == 'playing' and player.available:     # (paused: told as it is, no position looked for)
        heard = player.played_now() if not player.starting else None
        if heard is None:
            return dict(answer, state='starting')
        answer.update(pos=heard[0], mono=heard[1])
    return answer


class _Where(object):
    """The leader's position: position = this computer's monotonic time + offset. Two parts: the two computers' clocks
    (their difference does not change, a seek or another song or not: from the looks with the shortest round trips of
    the last minute, so a network busy for a while -- a song being fetched -- does not move it), and the leader's
    position on its own clock (told exactly, the network not in it)."""

    def __init__(self):
        self._looks = deque()               # (when here, the leader's clock - this one's, round trip)
        self._places = deque(maxlen=5)      # (its position - its clock)
        self._odd = self._strange = 0

    def clear(self):
        """Another song, a pause: its position anew (the clocks stay)."""
        self._places.clear()
        self._odd = 0

    def add(self, sent, back, pos, mono):
        """A look: asked at sent, answered at back, the position at the leader's time mono. False: not believed yet."""
        here, trip = (sent + back) / 2, back - sent
        known = self.clocks
        if known is not None and abs(mono - here - known[0]) > (trip + known[1]) / 2 + 0.02:
            self._strange += 1              # not possible: a clock jumped (a computer slept)
            if self._strange < 3:
                return False
            self._looks.clear()
        self._strange = 0
        self._looks.append((here, mono - here, trip))
        while here - self._looks[0][0] > WINDOW:
            self._looks.popleft()
        place = pos - mono
        if self._places and abs(place - statistics.median(self._places)) > APART:
            self._odd += 1                  # a seek, gone back to the start: when the next look tells the same
            if self._odd < 2:
                return False
            self._places.clear()
        self._odd = 0
        self._places.append(place)
        return True

    @property
    def sure(self):
        return len(self._looks) >= BURST

    @property
    def clocks(self):
        """(the leader's clock - this one's, the shortest round trip), None before any look."""
        if not self._looks:
            return None
        now = self._looks[-1][0]
        # (the clocks drift apart a little: an old look counts as a slower one)
        looks = [(trip + (now - here) * DRIFT, offset, trip) for here, offset, trip in self._looks]
        best = min(looks)[0]
        return (statistics.median(offset for score, offset, trip in looks if score <= best * 1.2 + 0.0005),
                min(trip for score, offset, trip in looks))

    @property
    def offset(self):
        if not self._looks or not self._places:
            return None
        return self.clocks[0] + statistics.median(self._places)

    @property
    def network(self):
        """The round trip counted on (s), for the log."""
        return self.clocks[1] if self._looks else 0.0


class _Voice(object):
    """One song, played so that its position is the leader's. Used from the worker's thread."""

    def __init__(self, song, path, sink, output, volume, muted):
        self.song, self.path = song, path
        self.started = False
        self._offset = 0.0          # position = monotonic time + this, as its clock is set
        self.line = PlayedLine(output)
        self.pipeline = Gst.ElementFactory.make('playbin', None)
        self.pipeline.set_property('flags', 0x02 | 0x10)
        # the volume in an element of its own: the stream's, the sound server's, is one for all this app's streams
        self._amplify = Gst.ElementFactory.make('audioamplify', None)
        if sink is not None:
            if self._amplify is not None:
                both = Gst.Bin.new('voice')
                both.add(self._amplify)
                both.add(sink)
                self._amplify.link(sink)
                both.add_pad(Gst.GhostPad.new('sink', self._amplify.get_static_pad('sink')))
                sink = both
            self.pipeline.set_property('audio-sink', sink)
        self.clock = GObject.new(Gst.SystemClock, name='together')
        self.pipeline.use_clock(self.clock)
        self.pipeline.set_start_time(Gst.CLOCK_TIME_NONE)       # (the base time is ours)
        self._sink = None
        self._find_sink()
        self.volume(volume, muted)
        self.pipeline.set_property('uri', QUrl.fromLocalFile(path).toString(QUrl.ComponentFormattingOption.FullyEncoded))
        self.pipeline.set_state(Gst.State.PAUSED)

    def _find_sink(self):
        """The sound card's sink (inside an autoaudiosink: once it is there), each buffer put where its
        clock's calibration tells, stretched to it (start, steer)."""
        top = self.pipeline.get_property('audio-sink')
        if self._sink is not None or top is None:
            return
        elements = [top]
        if isinstance(top, Gst.Bin):
            iterator = top.iterate_recurse()
            while True:
                result, element = iterator.next()
                if result != Gst.IteratorResult.OK:
                    break
                elements.append(element)
        for element in elements:
            if element.find_property('slave-method') is not None and element.find_property('alignment-threshold') is not None:
                Gst.util_set_object_arg(element, 'slave-method', 'resample')
                self._sink = element
                return

    def ready(self, wait=0.0):
        result, current, pending = self.pipeline.get_state(int(wait * Gst.SECOND))
        if result == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError('the output or the file cannot be played')
        if result == Gst.StateChangeReturn.ASYNC or current not in (Gst.State.PAUSED, Gst.State.PLAYING):
            return False
        self._find_sink()
        return True

    def duration(self):
        ok, value = self.pipeline.query_duration(Gst.Format.TIME)
        return value / Gst.SECOND if ok and value > 0 else None

    def volume(self, value, muted):
        value = 0.0 if muted else max(0.0, min(1.0, value)) ** 3
        if self._amplify is not None:
            self._amplify.set_property('amplification', value)
            value, muted = 1.0, False
        self.pipeline.set_property('volume', value)
        self.pipeline.set_property('mute', bool(muted))

    def rendered(self):
        """The buffers its output took so far, None when it does not tell."""
        try:
            return self._sink.get_property('stats').get_uint64('rendered')[1]
        except (AttributeError, TypeError):
            return None

    def _set_clock(self, offset, rate=1.0):
        """From now on the clock tells monotonic time + offset + OFFSET, at rate."""
        internal, now = self.clock.get_internal_time(), time.monotonic()
        self.clock.set_calibration(internal, int((now + offset + OFFSET) * Gst.SECOND), int(rate * 1000000), 1000000)
        self._offset, self._rate, self._set_at = offset, rate, now

    def _now(self):
        """The offset as the clock runs now (its rate counted)."""
        return self._offset + (time.monotonic() - self._set_at) * (self._rate - 1.0)

    def start(self, offset):
        """Once only: played from where the leader is in LEAD s; before the song's start (the one before not over): from its
        beginning, when it comes."""
        at = max(0.0, time.monotonic() + offset + LEAD)
        if at > 0:
            self.pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.ACCURATE, int(at * Gst.SECOND))
            self.ready(3.0)
        self._set_clock(offset)
        self.pipeline.set_base_time(int((at + OFFSET) * Gst.SECOND))
        clock = self._sink.provide_clock() if self._sink is not None else None
        if clock is not None:
            clock.set_calibration(0, 0, 1, 1)
        self.pipeline.set_state(Gst.State.PLAYING)
        self.started, self._fresh, self._model, self._tied = True, True, None, None
        self.line.reset()
        if at > 0 or time.monotonic() + offset > -0.5:
            self.tie(1.5)

    def tie(self, wait):
        """The output started (at the song's start, at most wait s from now): GStreamer ties its clock to ours then,
        from then on tied by us alone (its own observations, 10 a second, are what garbles). Its first moments, the
        right ones, looked at (PlayedLine)."""
        clock = self._sink.provide_clock() if self._sink is not None else None
        if clock is None or self._model is not None:
            return
        until = time.monotonic() + wait
        while time.monotonic() < until:
            played, ours, rate, over = clock.get_calibration()
            if ours:
                clock.set_master(None)
                self._model = played / Gst.SECOND - (ours / Gst.SECOND - OFFSET - self._now())
                clock.set_calibration(played, ours, 1, 1)
                break
            time.sleep(0.002)
        began = time.monotonic()
        while self._model is not None and time.monotonic() - began < (PlayedLine.EARLY if self.line.known else 1.5):
            self._look()
            time.sleep(0.02)

    def _look(self):
        clock = self._sink.provide_clock()
        self.line.add(time.monotonic(), clock.get_internal_time() / Gst.SECOND)
        return clock

    _model = None       # the time played - the monotonic time, as the output's clock is tied to ours

    def steer(self, offset):
        """Its difference from the leader (s), eased in."""
        offset_now, off = self._now(), 0.0
        if self._model is not None:
            clock = self._look()
        if self._model is not None and self.line.offset is not None:
            off = self.line.offset - self._model        # what is heard is this much further than our clock tells
        apart = offset - offset_now - off
        if self._fresh and self._model is not None:
            self._fresh = False         # just begun: put right at once (not heard then), eased in only later
            if abs(apart) < APART:
                offset_now, apart = offset - off, 0.0
        most = HURRY[1] if abs(apart) > HURRY[0] else SLEW
        rate = 1.0 + max(-most, min(most, apart / (EASE if abs(apart) > FINE[0] else FINE[1])))
        self._set_clock(offset_now, rate)
        if self._model is not None:
            # the output's clock tied again, where it was (the model moved with the time gone by at drift), going on so
            # that our clock's rate and what is heard meet: GStreamer stretches the samples by it, none skipped
            now = self._set_at
            if self._tied is not None:
                self._model += (now - self._tied[0]) * self._tied[1]
            drift = max(-0.002, min(0.002, off / 20.0))
            self._tied = (now, drift)
            clock.set_calibration(int((now + self._model) * Gst.SECOND), int((now + offset_now + OFFSET) * Gst.SECOND),
                                  int(rate * 1000000), int((1.0 + drift) * 1000000))
        return apart

    _tied, _fresh = None, False

    def over(self):
        """Whether it ended, or failed."""
        message = self.pipeline.get_bus().pop_filtered(Gst.MessageType.EOS | Gst.MessageType.ERROR)
        if message is not None and message.type == Gst.MessageType.ERROR:
            error, debug = message.parse_error()
            raise RuntimeError(error.message)
        return message is not None

    def close(self):
        self.pipeline.set_state(Gst.State.NULL)


class Together(QObject):
    """This computer playing along with the player it follows (window.mirror). changed(): its status. status: '' (off),
    'waiting', 'fetching', 'starting', 'in sync', 'adjusting', 'paused', 'lost', or why not.

    command() is what its panel (here or on another player) asks: {on: bool, leader: {dev, name, address}},
    {volume: 0..1}, {delay: ms}, {output: name}."""

    changed = pyqtSignal()

    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self.on = False
        self.status, self.apart = '', 0.0
        self._files = {}            # song: its file here (the one playing and the next), None while fetched
        self._following = {}        # song: the next one
        self._tracks = {}
        self._asked = set()
        self._address = None
        self._stop = None
        self._wake = threading.Event()
        self._volume, self._muted = 0.0, False
        self._song_of = (None, None)
        self._delay = self.led_by = self.delay
        try:
            lags = json.loads(util.settings().value('together/lags', '{}', type=str))
            PlayedLine.lags.update({name: float(value) for name, value in lags.items() if abs(float(value)) < 0.2})
        except (ValueError, TypeError, AttributeError):
            pass
        self._timer = QTimer(self, interval=300)
        self._timer.timeout.connect(self._look)
        self._lags_kept = dict(PlayedLine.lags)
        self._lags_timer = QTimer(self, interval=30000)         # (learned while playing: written when they changed)
        self._lags_timer.timeout.connect(self._keep_lags)
        self._lags_timer.start()

    def song_of(self, track):
        """[library id, path there] of a track (any thread; the last one kept)."""
        path, song = self._song_of
        if path != track.path:
            item = self.window.track_ref(track)
            song = [item.get('library_id'), item.get('rel')]
            self._song_of = (track.path, song)
        return song

    # settings, kept per output

    def _keep_lags(self):
        lags = dict(PlayedLine.lags)
        if any(abs(value - self._lags_kept.get(name, 0.0)) > 0.003 for name, value in lags.items()):
            self._lags_kept = lags
            util.settings().setValue('together/lags', json.dumps({name: round(value, 4) for name, value in lags.items()}))
            log.info('[together] the outputs start late by ' + ', '.join(
                f'{name or "System default"}: {-value * 1000:.0f} ms' for name, value in lags.items()))

    @property
    def output(self):
        return self.window.player.local_output or ''

    @staticmethod
    def _delays():
        try:
            value = json.loads(util.settings().value('together/delays', '{}', type=str))
        except ValueError:
            value = None
        return value if isinstance(value, dict) else {}

    @property
    def delay(self):
        """ms this output plays later."""
        try:
            return max(-MAX_DELAY, min(MAX_DELAY, int(self._delays().get(self.output, 0))))
        except (TypeError, ValueError):
            return 0

    def set_delay(self, value):
        value = max(-MAX_DELAY, min(MAX_DELAY, int(value)))
        if value != self.delay:
            delays = self._delays()
            delays[self.output] = value
            util.settings().setValue('together/delays', json.dumps(delays))
            log.info(f'[together] {self.output or "System default"}: {value:+d} ms')
        self._delay = self.led_by = value
        self._wake.set()

    @property
    def volume(self):
        """0..1: this computer's own (the volume slider is the leader's while it plays along)."""
        volumes = self.window._output_volumes()
        # (never set on this output: the system default's, else the middle -- not the last one used, maybe a Sonos
        # room's, on a scale of its own: nothing heard)
        value = next((volumes[name] for name in (self.output, '') if isinstance(volumes.get(name), (int, float))), 50)
        return max(0.0, min(1.0, value / 100))

    def set_volume(self, value):
        value = max(0.0, min(1.0, float(value)))
        volumes = self.window._output_volumes()
        volumes[self.output] = round(value * 100)
        util.settings().setValue('player/output_volumes', json.dumps(volumes))
        if not self.window.player.remote_output:
            self.window.player.set_volume(value)        # (its own music's too, when it plays again)
        self._volume = value
        self._wake.set()

    def state(self):
        """Told in /player/state: a player telling it can play along."""
        return dict(on=self.on, status=self.status, off_by=round(self.apart * 1000, 1), delay=self.delay,
                    volume=round(self.volume, 2), can=available())

    def command(self, command, who):
        """{ok, error}. GUI thread."""
        window, mirror = self.window, self.window.mirror
        if 'delay' in command:
            self.set_delay(command['delay'])
        if 'volume' in command:
            self.set_volume(command['volume'])
        if 'output' in command:
            name = command['output'] or None
            if name is not None and name not in window.player.output_devices():
                return dict(ok=False, error=f'no output {name!r} here')
            window._set_own_output(name)
        if 'on' not in command:
            return dict(ok=True)
        log.info(f'[together] {who}: {"on" if command["on"] else "off"}')
        if not command['on']:
            self.stop()
            return dict(ok=True)
        if not available():
            return dict(ok=False, error='GStreamer is not available')
        leader = command.get('leader') or {}
        from cutemusic.sync import device_id
        if not leader.get('dev') or leader['dev'] == device_id():
            return dict(ok=False, error='no player to play along with')
        if not mirror.active or mirror.entry['dev'] != leader['dev']:
            entry = next((entry for entry in window.player_discovery.players.values() if entry['dev'] == leader['dev']), None)
            if entry is None and leader.get('address') and leader.get('name'):
                entry = dict(dev=leader['dev'], name=leader['name'], address=leader['address'], control=True)
            if entry is None:
                return dict(ok=False, error='does not see that player')
            mirror.follow(entry)
        self.start()
        return dict(ok=True)

    # on and off (GUI thread)

    def start(self):
        self._volume, self._delay = self.volume, self.delay
        if not self.on:
            self.on = True
            log.info('[together] on')
            self._timer.start()
        self.leader_changed()

    def stop(self):
        if not self.on:
            return
        self.on = False
        self._timer.stop()
        self._end()
        self._told('')
        log.info('[together] off')

    def _end(self):
        if self._stop is not None:
            self._stop.set()
            self._wake.set()
            self._stop = None
        self._address = None

    def leader_changed(self):
        """Another player followed (or the same one again): played along with from now on."""
        if not self.on:
            return
        self._end()
        mirror = self.window.mirror
        if not mirror.active:
            self._told('waiting')
            return
        self._files, self._following, self._tracks, self._asked = {}, {}, {}, set()
        self._address, self._stop = mirror.entry['address'], threading.Event()
        self._told('waiting')
        self._look()
        threading.Thread(target=self._run, args=(self._stop, self._address, mirror.entry['name']), name='together',
                         daemon=True).start()

    def news(self):
        """The leader told something (paused, another place, another song): its position asked now."""
        if self.on:
            self._look()
            self._wake.set()

    def output_changed(self):
        """Another output chosen here: its delay, its volume; playing along, started again on it."""
        self._delay = self.led_by = self.delay
        if self.on:
            self._volume = self.volume
            self.leader_changed()

    def _told(self, status, apart=0.0):
        self.apart = apart
        if status != self.status:
            self.status = status
            self.changed.emit()

    def _look(self):
        """The files of the song playing and the next one: here, else fetched."""
        mirror = self.window.mirror
        if not self.on or not mirror.active:
            return
        self._muted = bool(mirror._state.get('muted'))
        queue, index = mirror._queue, mirror._state.get('index', -1)
        files, following, before = {}, {}, None
        places = [index, index + 1]
        if mirror._state.get('repeat') and queue and index + 1 >= len(queue):
            places[1] = 0
        for place in places:
            item = queue[place] if 0 <= place < len(queue) else None
            if not isinstance(item, dict) or not item.get('rel') or item.get('podcast'):      # (streamed, its
                # advertisements not the same for each who asks: not in sync)
                continue
            song = (item.get('library_id'), item.get('rel'))
            if before is not None:
                following[before] = song
            before = song
            track = self._tracks.get(song)
            if track is None:
                track = self._tracks[song] = self._same_file(item) or self._at_leader(item)
            if os.path.isfile(track.path):
                files[song] = track.path
                continue
            files[song] = None
            if track.path not in self._asked:
                self._asked.add(track.path)
                log.info(f'[together] fetching {track["rel"]} from {track["remote"]}')
                self.window.downloader.fetch(track, track.path, ('together', (self._address, song)))
        self._files, self._following = files, following

    def _same_file(self, item):
        """The track here (its library's, or the LAN's) that is the leader's file: the same path of the same library,
        or a copy under the same name; None: another one, or none."""
        track = self.window.resolve_ref(item)
        if track is None:
            return None
        own = self.window.track_ref(track)
        same = (own.get('library_id'), own.get('rel')) == (item.get('library_id'), item.get('rel'))
        if not same and os.path.basename(track.path) != os.path.basename(item['rel']):
            return None
        return track if track.get('remote') and track.get('rel') or os.path.isfile(track.path) else None

    def _at_leader(self, item):
        """The track as the leader itself hands it out (it has the file: it plays it)."""
        from cutemusic.library import Track
        from cutemusic.sharing import cache_root
        identifier, relative = str(item.get('library_id')), item['rel']
        parts = [part for part in relative.split('/') if part not in ('', '.', '..')]
        track = Track(path=os.path.join(cache_root(identifier), *parts), title='', rel=relative, library=identifier,
                      remote=f'{self._address.rstrip("/")}/queue/{urllib.parse.quote(identifier, safe="")}')
        return track

    def fetched(self, about, track, ok):
        """The downloader's answer; not from its library: from the leader, tried again after a while."""
        address, song = about
        if address != self._address or ok:
            self.news()
            return
        item = dict(library_id=song[0], rel=song[1])
        again = 0 if '/queue/' not in track['remote'] else 5000
        self._tracks[song] = self._at_leader(item)
        QTimer.singleShot(again, lambda: self._asked.discard(track.path))

    # the worker

    def _run(self, stop, address, name):
        where, host = _Where(), urllib.parse.urlsplit(address)
        connection, current, upcoming = None, None, None        # (the voices: the song playing, the next one)
        ending = []                     # (voice, until): the one before, to its last sample
        song, heard, burst, said = None, time.monotonic(), BURST, None
        starting, moved = None, 0.0
        taken, taken_at, silent = None, 0.0, 0        # (what the output took, when it last did; times started again)
        log.info(f'[together] playing along with {name}')

        def tell(status, apart=0.0):
            nonlocal said
            if status != said and not stop.is_set():
                said = status
                log.info(f'[together] {status}' + (f' ({apart * 1000:+.0f} ms, network {where.network * 1000:.0f} ms)'
                                                   if status in ('in sync', 'adjusting') else ''))
            if not stop.is_set():
                util.call_in_gui_thread(lambda: None if stop.is_set() else self._told(status, apart))

        def wait(seconds):
            self._wake.wait(seconds)        # (news from the leader: asked at once)
            self._wake.clear()

        def silence():
            nonlocal current, upcoming
            for voice in [current, upcoming] + [voice for voice, _ in ending]:
                if voice is not None:
                    voice.close()
            current = upcoming = None
            ending.clear()

        def voice(which, path):
            return _Voice(which, path, self.window.player.make_sink(self.output or None), self.output, self._volume, self._muted)

        try:
            while not stop.is_set():
                # the leader's position
                try:
                    if connection is None:
                        connection = http.client.HTTPConnection(host.hostname, host.port, timeout=2)
                    sent = time.monotonic()
                    connection.request('GET', '/player/position')
                    response = connection.getresponse()
                    data = response.read()
                    back = time.monotonic()
                    if response.status == 404:
                        silence()
                        tell(f'{name} cannot lead yet')
                        stop.wait(5.0)
                        continue
                    look = json.loads(data)
                except (OSError, ValueError, http.client.HTTPException) as e:
                    if isinstance(e, ConnectionRefusedError):
                        heard = 0.0             # (it quit: not a network that comes back)
                    if connection is not None:
                        connection.close()
                    connection = None
                    if time.monotonic() - heard > LOST:
                        silence()
                        tell('lost')
                    stop.wait(0.5)
                    continue
                heard = back
                if look.get('sonos'):
                    silence()
                    where.clear()
                    tell(f'{name} plays on Sonos')
                    stop.wait(1.0)
                    continue
                if 'mono' not in look:
                    silence()
                    tell(f'{name} needs the same version')
                    stop.wait(5.0)
                    continue
                if look.get('state') != 'playing':
                    starting = starting or time.monotonic()
                    # (starting: a seek, another song: what plays goes on meanwhile, not for long)
                    if look.get('state') != 'starting' or time.monotonic() - starting > 2.0:
                        silence()
                        song = None
                        tell('paused')
                    where.clear()
                    burst = 2 if where.sure else BURST
                    wait(0.2)
                    continue
                starting = None
                playing = tuple(look.get('song') or (None, None))
                if playing != song:
                    if current is not None:
                        length, known = current.duration(), where.offset
                        left = length - (time.monotonic() + known) if length and known is not None else None
                        if left is not None and left < 1.5:         # at its end: played out; skipped: cut
                            ending.append((current, time.monotonic() + max(0.0, left) + 0.1 + max(0, self._delay) / 1000))
                        else:
                            current.close()
                        current = None
                    if upcoming is not None and upcoming.song == playing and upcoming.started:
                        current, upcoming = upcoming, None      # (begun by itself)
                    song = playing
                    where.clear()
                    burst = 2 if where.sure else BURST
                believed = where.add(sent, back, float(look['pos']), float(look['mono']))
                for old, until in list(ending):
                    if time.monotonic() > until:
                        old.close()
                        ending.remove((old, until))
                if burst > 0 or not believed:
                    burst = max(0, burst - 1)
                    stop.wait(0.02)
                    continue
                offset = where.offset + (float(look.get('by') or 0) - self._delay) / 1000.0
                # the song
                path = self._files.get(song)
                if current is None:
                    if path is None:
                        tell('fetching')
                        stop.wait(0.2)
                        continue
                    tell('starting')
                    if upcoming is not None and upcoming.song == song:
                        current, upcoming = upcoming, None
                    else:
                        current = voice(song, path)
                    if not current.ready(5.0):
                        raise RuntimeError('the output does not start')
                    current.start(offset)
                    log.info(f'[together] on {self.output or "System default"}, volume {round(self._volume * 100)}'
                             + (', muted' if self._muted else '') + (f', delay {self._delay:+d} ms' if self._delay else ''))
                    taken, taken_at = None, time.monotonic()
                    current.steer(offset)
                    continue
                current.volume(self._volume, self._muted)
                apart = current.steer(offset)
                if abs(apart) > APART:
                    # opened again, not moved: its clock cannot be set back (a GstClock tells its latest time until
                    # that is reached again: a seek back, a pause, and it stayed ahead)
                    log.info(f'[together] {apart * 1000:+.0f} ms apart: started again there')
                    tell('starting')
                    current.close()
                    current = None
                    stop.wait(0.0 if time.monotonic() - moved > 3.0 else 1.0)
                    moved = time.monotonic()
                    continue
                ended, took = current.over(), current.rendered()
                if took is None or took != taken or ended:
                    taken, taken_at = took, time.monotonic()
                if time.monotonic() - taken_at > 3.0 and where.offset + time.monotonic() > 1.0:
                    # the clock right, the output taking nothing: told, and started again (twice, then every 10 s)
                    silent += 1
                    log.warning(f'[together] {self.output or "System default"} takes no sound '
                                f'({current.pipeline.get_state(0)[1].value_nick}): started again')
                    tell('no sound: started again')
                    current.close()
                    current = None
                    stop.wait(0.2 if silent < 3 else 10.0)
                    continue
                status = 'in sync' if abs(apart) < IN_SYNC else 'adjusting'
                tell('muted' if self._muted else 'volume 0' if not self._volume else status, apart)
                # the next one, ready and begun by itself at this one's end
                length = current.duration()
                left = length - (time.monotonic() + where.offset) if length else None
                following = self._following.get(song)
                if upcoming is not None and upcoming.song != following:
                    upcoming.close()            # (the queue changed)
                    upcoming = None
                if following and following != song and left is not None and left < AHEAD:
                    if upcoming is None and self._files.get(following):
                        upcoming = voice(following, self._files[following])
                    if upcoming is not None and upcoming.ready():
                        upcoming.volume(self._volume, self._muted)
                        if not upcoming.started and left < STARTED:
                            upcoming.start(offset - length)
                        elif upcoming.started:
                            upcoming.steer(offset - length)
                        if upcoming.started and left + self._delay / 1000 < 0.5:
                            upcoming.tie(1.0)
                            upcoming.steer(offset - length)
                wait(POLL)
        except Exception as e:
            log.warning(f'[together] {e!r}')
            tell(str(e) or repr(e))
        finally:
            silence()
            if connection is not None:
                connection.close()


class TogetherPanel(QDialog):
    """Play together...: the computers on the LAN, those playing along ticked, each with its output, volume and delay.
    The one that has the music leads: always ticked. Opened on any of them."""

    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self.setWindowTitle('Play together')
        self._rows = {}             # dev: its widgets
        self._states = {}           # dev: its last /player/state
        self._asking = set()
        self._typed = {}            # dev: when something was last set here (not overwritten by an older answer)
        layout = QVBoxLayout(self)
        self.head = QLabel()
        self.head.setWordWrap(True)
        layout.addWidget(self.head)
        self.grid = QGridLayout()
        self.grid.setHorizontalSpacing(12)
        self.grid.setColumnStretch(2, 1)
        layout.addLayout(self.grid)
        hint = QLabel('Delay: when one is heard before the others, raise its own; when it is heard after them, '
                      'lower it. Kept for each output.')
        hint.setWordWrap(True)
        hint.setEnabled(False)
        layout.addWidget(hint)
        layout.addStretch(1)
        self._timer = QTimer(self, interval=1000)
        self._timer.timeout.connect(self.refresh)
        window.together.changed.connect(self._show)

    def showEvent(self, event):
        super().showEvent(event)
        self.refresh()
        self._timer.start()

    def hideEvent(self, event):
        self._timer.stop()
        super().hideEvent(event)

    def _leader(self):
        """The player that has the music: {dev, name, address}."""
        mirror, sync = self.window.mirror, self.window.player_sync
        if mirror.active:
            return mirror.entry
        from cutemusic.sync import device_id, device_name
        return dict(dev=device_id(), name=device_name(), address=None, control=True, port=sync.port)

    def _players(self):
        """This computer, then the others by name."""
        from cutemusic.sync import device_id, device_name
        others = sorted((entry for entry in self.window.player_discovery.players.values() if entry['dev'] != device_id()),
                        key=lambda entry: entry['name'].lower())
        return [dict(dev=device_id(), name=device_name(), address=None, control=True)] + others

    def refresh(self):
        """Each player's state asked (in threads), then shown."""
        from cutemusic.sync import device_id, remote_state
        for entry in self._players():
            dev, address = entry['dev'], entry['address']
            if dev == device_id():
                self._states[dev] = self.window.player_sync.state(True)
            elif dev not in self._asking:
                self._asking.add(dev)

                def ask(dev=dev, address=address, at=time.monotonic()):
                    state = remote_state(address)
                    util.call_in_gui_thread(self._got, dev, state, at)
                threading.Thread(target=ask, name='together panel', daemon=True).start()
        self._show()

    def _got(self, dev, state, at):
        self._asking.discard(dev)
        if self._typed.get(dev, 0) < at:
            self._states[dev] = state
            self._show()

    def _send(self, entry, **command):
        """Asked of a player: this one, or over the LAN."""
        from cutemusic.sync import device_id, send_command
        self._typed[entry['dev']] = time.monotonic()
        command['op'] = 'together'
        if entry['dev'] == device_id():
            self._said(entry, self.window.together.command(command, 'this computer'))
            return

        def send():
            util.call_in_gui_thread(self._said, entry, send_command(entry['address'], command))
        threading.Thread(target=send, name='together command', daemon=True).start()

    def _said(self, entry, answer):
        self._typed[entry['dev']] = time.monotonic()
        if not answer.get('ok'):
            text = f'{entry["name"]}: {answer.get("error")}'
            log.info(f'[together] {text}')
            self.window.browser.status.setText(text)
        self.refresh()

    def _tick(self, entry, on):
        leader = self._leader()
        address = leader['address']
        if address is None and entry['address']:
            address = self.window.player_sync.own_address(entry['address'])
        self._send(entry, on=on, leader=dict(dev=leader['dev'], name=leader['name'], address=address))

    def _output(self, entry, name):
        if entry['dev'] == self._leader()['dev']:       # (the music's own: as from the Output device menu)
            self._typed[entry['dev']] = time.monotonic()
            self.window._set_output(name or None)
        else:
            self._send(entry, output=name)

    def _row(self, entry):
        place, dev = len(self._rows), entry['dev']
        row = SimpleNamespace(tick=QCheckBox(entry['name']), output=QComboBox(), volume=QSlider(Qt.Orientation.Horizontal),
                              delay=QSpinBox(), status=QLabel(), timers=[])
        row.volume.setRange(0, 100)
        row.volume.setMinimumWidth(120)
        row.volume.setToolTip('Volume')
        row.delay.setRange(-MAX_DELAY, MAX_DELAY)
        row.delay.setSingleStep(5)
        row.delay.setSuffix(' ms')
        row.delay.setToolTip('Delay')
        row.delay.setKeyboardTracking(False)
        row.output.setSizeAdjustPolicy(QComboBox.SizeAdjustPolicy.AdjustToMinimumContentsLengthWithIcon)
        row.output.setMinimumContentsLength(18)
        row.status.setMinimumWidth(150)
        for column, widget in enumerate((row.tick, row.output, row.volume, row.delay, row.status)):
            self.grid.addWidget(widget, place, column)

        def later(send):
            """Once it rests a little: one command for a slider dragged."""
            timer = QTimer(self, singleShot=True, interval=150)
            timer.timeout.connect(send)
            row.timers.append(timer)

            def changed(value):
                self._typed[dev] = time.monotonic() + 1
                timer.start()
            return changed
        row.entry = entry
        row.tick.clicked.connect(lambda on: self._tick(row.entry, on))
        row.output.activated.connect(lambda index: self._output(row.entry, row.output.itemData(index) or ''))
        row.volume.valueChanged.connect(later(lambda: self._volume(row)))
        row.delay.valueChanged.connect(later(lambda: self._send(row.entry, delay=row.delay.value())))
        return row

    def _volume(self, row):
        if row.entry['dev'] == self._leader()['dev']:       # the volume slider's
            self.window.volume.setValue(row.volume.value())
        else:
            self._send(row.entry, volume=row.volume.value() / 100)

    def _show(self):
        from cutemusic import sonos
        if not self.isVisible():
            return
        leader, players = self._leader(), self._players()
        if [entry['dev'] for entry in players] != list(self._rows):
            for row in self._rows.values():
                for widget in (row.tick, row.output, row.volume, row.delay, row.status):
                    self.grid.removeWidget(widget)
                    widget.deleteLater()
            self._rows = {}
            for entry in players:
                self._rows[entry['dev']] = self._row(entry)
        room = None
        for entry in players:
            row, state = self._rows[entry['dev']], self._states.get(entry['dev'])
            row.entry = entry
            leads, along = entry['dev'] == leader['dev'], (state or {}).get('together')
            output = ((state or {}).get('output') or {}).get('output_id') or ''
            if leads and sonos.room_of(output) is not None:
                room = sonos.room_of(output)
            can = bool(along and along.get('can') and entry.get('control'))
            widgets = (row.tick, row.output, row.volume, row.delay)
            for widget in widgets:
                widget.blockSignals(True)
            if entry['dev'] not in self._states:
                status = '...'
            elif state is None:
                status = 'not reachable'
            elif not along:
                status = 'cannot play along yet'
            elif not entry.get('control'):
                status = 'control not allowed'
            elif not along.get('can'):
                status = 'no GStreamer'
            elif leads:
                status = 'has the music'
            elif along.get('on'):
                status = along.get('status') or ''
                if status in ('in sync', 'adjusting'):
                    status += f' ({along.get("off_by", 0):+.0f} ms)'
            else:
                status = ''
            row.status.setText(status)
            row.tick.setChecked(leads or bool(along and along.get('on')))
            row.tick.setEnabled(can and not leads)
            if can and self._typed.get(entry['dev'], 0) < time.monotonic() - 0.3:
                names = [''] + [name for name in state.get('outputs') or [] if sonos.room_of(name) is None]
                if names != [row.output.itemData(index) for index in range(row.output.count())]:
                    row.output.clear()
                    for name in names:
                        row.output.addItem(name or 'System default', name)
                row.output.setCurrentIndex(max(0, row.output.findData(output)))
                if not row.volume.isSliderDown():
                    row.volume.setValue(round((state.get('volume') if leads else along.get('volume') or 0) * 100))
                if not row.delay.hasFocus():
                    row.delay.setValue(int(along.get('delay') or 0))
            for widget in (row.output, row.volume, row.delay):
                widget.setEnabled(can)
            for widget in widgets:
                widget.blockSignals(False)
        for dev, row in self._rows.items():
            if room is not None and dev != leader['dev']:
                row.tick.setEnabled(False)
        self.head.setText(f'The music plays on Sonos ({room}): its rooms are a group of their own, see Output device.'
                          if room is not None else f'Tick the computers that play along with {leader["name"]}.')
