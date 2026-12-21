# Player sync

Status: plan, nothing implemented yet (Dec 2026).

Goal: AG CuteMusic instances on the LAN share one player state. Every device shows the same now-playing when the
library is available on it, and play/pause works from any of them. The output can be chosen as Device X and one
of its physical outputs.

Model: one owner, the others are remotes (like Spotify Connect). The device whose output is playing owns the
state; the others mirror it and send requests to the owner. That avoids two devices editing the queue at once, and
"output on device X" just means "the owner becomes X". Several devices playing in sync (multi-room) comes later.


## 1. Shared player state

State, versioned with a `seq` the owner increments on every change:

```
{seq, owner: device_id, output: {device_id, output_id},
 state: playing|paused|stopped, anchor: {pos, at},   # position at the owner's time 'at'
 queue: [ref...], order, index, shuffle, repeat,
 volume, muted, library_ids}
```

- `ref = {library_id, rel, fp}`. `library_id` and `rel` are what remote tracks already carry (`fetch_library`);
  `fp` is the tag fingerprint used for duplicates (artist/album/title/duration). Each device resolves a ref by
  `library_id`+`rel` if it has that library, else by `fp`. Unresolvable items show greyed out, "not available
  here". This is the "library available on all of them" condition, checked per track.
- A podcast's episode: `{library_id: 'podcast-feeds', rel: '<show>/<episode>', podcast: {podcast: feed, stream, published,
  image, link}, fp, tags}` (`podcasts.episode_ref`): resolved anywhere, its show subscribed to or not, and streamed from
  `stream` by whoever plays it. For a player that does not know these, `/queue/podcast-feeds/file` answers with a
  redirect there.
- Position: no ticks. The owner sends an anchor and followers extrapolate. A remote measures the clock offset on
  connect with ping/pong (NTP-style, 3 samples, keep the lowest RTT). Play bar, lyrics and VU meter run from local
  time; the VU meter on a remote uses precomputed levels (`cutemusic.levels.levels(path)`, as `/levels` on the
  library port), served by the owner's player port as `/player/levels`, so it works whether or not the owner
  shares a library.
- Shared vs per-device: playback state is shared; the UI view (Amplifier, lyrics, browser position) stays per
  device. An optional "follow view" may come later.

Transport: a `PlayerServer` of its own on a second port, separate from `LibraryServer` (same pattern as
`sharing.py`/`web.py`: `ThreadingMixIn` + `HTTPServer`). Always on in interactive instances, whether or not they
share a library; not on headless. Its port is never tunnelled, so LAN only holds by
construction; it also refuses any peer outside private/link-local ranges. Library sharing, its port and its tunnel
stay as they are.

Port 47102 (`sync.PORT`; taken: any free one, announced). Implemented in `cutemusic/sync.py` (`PlayerSync`).

- `GET /player/state` -- snapshot. The queue is sent as refs in play order (shuffle already applied), `index` the
  position in it; `queue_seq` is raised only when the queue changes.
- `GET /player/podcasts` -- `{dev, name, shows: [{feed, title, author, image}]}`, the podcasts subscribed to on this
  device, for another to pick from; 403 unless shared (`podcasts/share`, apart from the control setting), 404 from older
  versions: both mean "not sharing".
- `GET /player/info` -- `{sections: [[title, [[label, value]...]]...]}`, where the music playing comes from, its format and
  how it is played there, for a follower's Info panel (`playinginfo.py`); file names only, no folders of that computer.
- `GET /player/live?from=<frame>` -- `{song, interval, first, rms, peak}`, the levels of the song playing from that frame
  on, as far as they are known there (60 s at most): measured as it plays, or worked out so far. `song` is its ref's
  `rel`, `interval` in ms, rms and peak base64 as in `/levels`. `{}`: none yet. Asked by a follower every second or so
  while nobody has the song's levels whole; 404 from older versions.
- `GET /player/time` -- `{now}`, for the followers' clock offset.
- `GET /player/events` -- SSE: a `state` event (everything but the queue) on each change, a `queue` event
  (`{seq, queue_seq, queue, index}`) only when the queue changed; both at once on connect; a keepalive comment
  every 15 s. A seek is a position more than 1 s off the extrapolated anchor. The queue and the volume are polled
  (1 s) only while someone follows. Works for React Native, Qt (QNetworkReply
  streaming) and the web page; nothing new in the stack, unlike WebSocket.
- `GET /player/levels?index=<n>` (or `?ref=`) -- the precomputed levels of a queue entry the owner can play,
  same JSON and gzip as `/levels`; 404 when it can't resolve the entry or it isn't audio. The handler shares the
  levels code with `sharing.py`. Read-only, not gated by the control setting.
- `POST /player/command` -- `{op: play|pause|toggle|seek|next|prev|set_queue|insert|move|volume|transfer,
  base_seq, ...}`. The owner applies and broadcasts. A queue edit with a stale `base_seq` is rebased or refused;
  play/pause/seek always win.
- Discovery: its own Bonjour service `_agcuteplayer._tcp` (TXT: `dev=<id>`, `name=`, `control=`), so
  headless library-only servers are never listed as players. A device that both shares and plays appears in both
  services; Libraries/Devices merges them by id (`dev=` here is the instance's library id, already the `id` of
  its `_agcutemusic._tcp` record). The mobile app browses both service types.
  A desktop with several interfaces on one network (Ethernet and Wi-Fi) announces only the address its default route
  uses, under a host name of its own (`<host>-<id>.local`: Avahi answers for `<host>.local` with all of them); looked
  at every 10 s, announced again when it changes. The players and libraries are then looked for again too, on the
  interfaces there are now: those known stay listed, the ones not seen again within 30 s are dropped.
- Access: control is a setting on each device ("Allow control from the LAN", `sync/control`, off by default). When on, any
  instance on the same LAN can control it; when off, it publishes its state but refuses `POST /player/command`
  (403) and is not offered as a remote output. No per-client grant; it is independent of library access in
  `access.py`. Advertised in the TXT record (`control=1`) so others can grey out the controls. Player sync is
  LAN only: commands, state and events are never served over the public tunnel.

Hooks in the code:

- A `SyncSession` QObject between `window.py` and `Player`/`Queue`. `play_tracks`, `queue.add`/`insert`/`move`,
  `toggle`, `seek` and the volume calls go through it: on the owner it calls the local `Player`/`Queue` and
  publishes; on a remote it POSTs.
- Incoming state is applied with a `from_remote` flag (or a `seq` compare) so it isn't re-published. That loop is
  the usual bug.
- On a remote, `Player` is idle (pipeline at NULL, nothing rendered), in line with the rule that only views on
  screen spend CPU.
- One Sonos room, one remote: a player that starts on the room another one drives takes only the remote's part, the
  other leaves the room to it without pausing it (`Mirror.follow`, `Renderer.release`; the phone's `follow`). A phone
  that lost the player it follows asks it once more before taking over, waits again when the app slept meanwhile, and
  follows whoever plays on that room already; started again, it takes its kept room up only when no player plays there.
- A Sonos room plays its queue by itself: quitting (SIGTERM too) waits up to 3 s for it to stop. Started again, a player
  whose room still plays its queue takes it up where it is, unless another player drives it (`Renderer.hold`); else the
  room is not touched before Play. A room out of reach is tried again for 15 min: taken up, or paused or stopped when
  that was asked here meanwhile.
- A Sonos room playing what a CuteMusic gave it, with no player driving it, is followed itself (`rooms.py`, the phone's
  `rooms.ts`) by any player that plays nothing: the room tells its song, position, queue and volume, and is controlled
  directly; nobody owns it. Other songs, its queue edited or another output: taken over first. Recognised by the
  address (a CuteMusic's file, a library's, an episode of a show subscribed to) or the mark `#cutemusic=<name>` after the
  cover's address (who gave it). Anything else there (Spotify) is left alone, and replaced only once asked.
- A room nobody controls does not play on. The app quitting stops the room it drives, and the one it only follows
  unless another player controls it (`RoomWatch.quit`). A computer that crashed, was suspended or went off the LAN: the
  headless service (`rooms.RoomGuard`) stops the room after three looks, 15 s apart, with no player controlling it. Only
  rooms it saw controlled by a computer; a phone asleep does not answer, so a room last controlled by a phone goes on.
- Owner gone (no events for ~10 s): followers keep the last snapshot as paused. Pressing play on any of them makes
  it the owner, picking up from the anchor and resolving the tracks itself.
- Mixer/Recorder/Blink see only the local pipeline. While playback is elsewhere the Local Library strip shows
  "Playing on X" and adds nothing to the mix or to calls.


## 2. Output = device + physical output

Every player publishes its outputs in `/player/state` (or `/player/outputs`):

```
{device_id, device_name, kind: mac|linux|android|ios|headless,
 outputs: [{id, name, class: builtin|usb|hdmi|bt|spdif|other, current}]}
```

- `id` must be stable, not the display name (names collide and differ between providers, e.g. pipewire vs pulse
  in `output_devices()`). Use the GStreamer device properties: CoreAudio device UID on the Mac,
  `node.name`/`device.name` on PipeWire/Pulse, `AudioDeviceInfo` id+type on Android, the vendored USB driver as
  its own output on the phone.
- `class` comes from the USB/Other classification the amplifier selector already does
  (`set_outputs(..., others, usb)`), moved into `Player` so it's computed once and published.

Amplifier OUTPUT selector: unchanged for this device, plus "Other devices ▸ ag-xps ▸ [USB DAC, HDMI…]",
"Pixel ▸ …". The fixed USB position stays local.

Choosing a remote output is a handoff:

1. Send `transfer{target_device, output_id, state}` to the target.
2. The target resolves the refs, switches to the chosen output, starts paused at the extrapolated position and
   preloads (or fetches through `Downloader` from the library the old owner used).
3. The target replies "ready"; the old owner pauses and the target plays. A gap of a few hundred ms; a short
   crossfade overlap if it must be seamless.
4. Ownership moves to the target and `seq` continues there. The old device becomes a remote.

If the target can't resolve or fetch a track, it refuses the transfer up front with a reason.

Headless as a player: not planned. ag-ubuntu1, the NAS, has no audio card: the headless service stays a library
(no player port, never an output). It could become one later on a box with a DAC (audio for the systemd service:
a lingering user session for PipeWire, or `alsasink device=hw:X`; `--outputs`, an `output=` default in
`server.ini`).

Alternative: stream audio from the owner to a dumb sink (RTP/AirPlay-like). Only worth it for a target that can't
reach the library. Since every instance can fetch over HTTP, "play it there" is simpler and keeps bit-perfect
playback and sample-rate switching on the target.


## 3. Multi-room

Several devices playing the same music at the same moment. The music plays either on a group of our devices or on
Sonos (its rooms are grouped there), never on both.

Step 1, the computers (done: cutemusic/together.py; Play, or the output menu, "Play together..."):

- One leads: the player that has the queue. Its playback is not touched by those joining or leaving. Those playing
  along follow it (Mirror) and play each song themselves: their clock steered after its position, no network clock
  (GstNetClientClock would have the leader restart its pipeline on it).
- `GET /player/position`: {state, song: [library id, path there], pos (s), mono: the leader's monotonic clock at it, by:
  its output's delay (ms)}, sonos: true on a room. Asked 4 times a second and at once after a `state` event. The two
  computers' clocks are compared as NTP does (the shortest round trips of the last minute count: a network busy with a
  song being fetched does not move it), the position is taken on the leader's own clock.
- A jump (a seek, play after a pause): the song is opened again there. A clock of GStreamer's is never set back.
- Command `together`: {on, leader: {dev, name, address}}, {volume: 0..1}, {delay: ms}, {output: name}. `/player/state`
  tells `together`: {on, status, off_by (ms), delay, volume, can}; a player without it cannot play along.
- The file is the leader's own (the same library and path, or a copy of the same name here), else fetched from it.
- delay: per output, kept (`together/delays`), -500..500 ms, + later. The leader's moves the others the other way.
- Volume per device; the leader's mute mutes all. The music handed to one playing along: that one leads, the others
  go on with it, the one that had it stops.
- Not applied where a computer plays along: tone, balance, vocal cut.
- What an output plays is not what its clock tells: PulseAudio's through PipeWire is right for 0.3 s after a start, 100 ms
  behind at 4 s, settled after 12 s about 20 ms behind (a PipeWire cycle: the sound begins that much later). The same
  at every start, so it is put right (player.py `PlayedLine`), for the leader's position and for those playing along;
  the lag is learned per output (`together/lags`). GStreamer's own slaving chased that clock: the sound garbled. The
  sink stays in its resample mode (each buffer stretched to where its clock's calibration tells), its calibration set
  by us only.
- Its volume is an element of its own (the stream's volume is one for all the app's streams). An output never set: the
  system default's volume, else 50. An output taking no sound for 3 s is told ("no sound") and started again.
- The output label names the group ("AG14Pro + xps"), the outputs in its tooltip; `together` is in the `state` events.
- Measured with two instances on one machine, recorded: PulseAudio within 2 ms, also with the answers held up 60 to
  300 ms for 12 s; PipeWire within about 5 ms, 10 to 20 ms for a moment at a start or a song's change.

Step 2: the phones (Android: its own timing). Step 3: the devices list on phones and desktop, groups remembered, a
volume for all together.


## Order

1. Device id, outputs published, discovery flag.
2. `SyncSession` with SSE and the command endpoint; desktop remote mode.
3. Transfer/handoff and the remote output menu.
4. (Headless as a player: dropped, the NAS has no audio card.)
5. Mobile app as remote and owner.
6. Multi-room (the computers done).

Starting slice -- read-only first (a mirror), proving discovery, track resolution and clock sync without touching
playback:

- Patch 1, device identity and track refs (no network), `cutemusic/sync.py`: `device_id()`/`device_name()` are
  the instance's library id and name (`sharing.library_id()`, `library_name()`), one id per instance;
  `fingerprint(track)` = `song_key` + length; `ref(track, root)` -> `{library_id, rel, fp}`; `Resolver` resolves
  by library+rel, else by fingerprint (length within 2 s, a local copy before a remote one, lossless first).
  `fetch_library` tags remote tracks with `library`; the window keeps `remote_tracks` and has `track_ref()` /
  `resolve_ref()` (its library plus the LAN library last read). Done.
- Patch 2, publish state read-only: the `PlayerServer` on its own port, always on in interactive instances;
  `GET /player/state`, `/player/events`, `/player/levels` and `/player/time` (seq, anchor, queue refs, index,
  play/pause, volume); the `_agcuteplayer._tcp` announcement (`dev=`/`name=`/`control=`); built from
  `Player.state_changed`/`started`/`position` and a poll of the queue while followed, no behaviour change in
  `window.py`. Done.
- Patch 3, mirror view: Play -> Follow lists the players found (`PlayerDiscovery`, `_agcuteplayer._tcp`) and
  "This computer"; Play -> Allow control from the LAN sets `sync/control` (announcement updated). `Mirror` reads
  `/player/events` in a thread (`_Stream`: clock offset from 3 `/player/time` samples, reconnect every 3 s, shown
  paused when unreachable), shows the track (resolved here, else its tags from the state's `track`, said "not
  available here" in the status line), drives the play bar, lyrics and dock (`window._show_position`) and the
  meters from `/player/levels` every 40 ms while playing (nothing while minimized or hidden). The local player is
  paused when following starts; transport keys and seeking only say they are the followed player's; playing a
  track here stops following; "This computer" shows the local track where it was left. The Queue tab still shows
  the local queue (the followed queue: with patch 5). Test the Mac and ag-xps following each other,
  checking needles and lyrics against what is heard. Done.
- Patch 3b, the group and remote outputs:
  - Auto-follow (`AutoFollow`): with "Allow control from the LAN" on, the players that allow it too form one
    player. Each is watched through its events; the one that starts playing last is followed (the local player
    paused); an idle one follows a player already playing when first seen; playing a track here makes the others
    follow this one. A player leaving the group (control off, gone) is no longer followed. Play -> Follow is filled
    as players come and go (an empty submenu is not shown on every desktop).
  - Remote outputs: `/player/state` carries `outputs` (names; '' the system's default) on request, not in events.
    `POST /player/command {op: output, output}` (403 without control allowed; an unknown output refused) switches
    that player's output (`window._set_output`). Play -> Output device and the amplifier's Other outputs menu list
    each other player as a submenu of its outputs, read when it opens, the current one ticked; a player that does
    not allow control is listed greyed. Output ids are still the names (stable ids: part 2).
- Patch 4 (first part, done): while following, play/pause, stop (sent as pause), next, previous and seeking
  (the play bar, Shift+arrows) go to the followed player as `POST /player/command` (`toggle`, `play`, `pause`,
  `next`, `previous`, `seek {pos}`), applied there by its window as its own keys would (refused when it follows
  another one itself, or does not allow control); a refusal is shown in the status line.
  Volume and output while following: the volume slider, the amplifier's knob and MUTE show the followed player's
  volume and mute (from its state) and send `volume {value 0..1}` (the last value, 120 ms after it rests; its
  echoes ignored for 1 s) and `mute {muted}`; the output label, Play -> Output device and the amplifier's OUTPUT
  selector show the followed player's outputs and the one it plays on (`/player/state` carries `outputs` and
  `kinds`, {'': its default's name, name: kind}, read when following starts and when its output changes), and
  choosing one sends `output`. "This computer" shows the local volume, mute and outputs again. Queue edits: still
  to do.
- Patch 4b, one queue: while following, playing from the library (double-click, Play, Play next, Enqueue, a drop
  on the Queue tab, playlists, history) plays on the followed player: the tracks go as refs (now with their tags)
  in `play_tracks {refs, index}`, `enqueue {refs, next_up}`, `play_now {refs}`; every follower adds to the same
  queue and the music stays on that device until another device's output is chosen (the handoff). The player
  resolves each ref (its library, the LAN library it shows, by tags), else fetches it from the LAN library its id
  names (Bonjour, else kept with its address; that library's access rules apply: it may have to approve the
  player). A track only on an unshared follower is not available there: the answer says how many, in the
  follower's status line. Playing here no longer stops following; Play -> Follow -> This computer does.
- Patch 4, commands: the "Allow control from the LAN" setting, `POST /player/command` (toggle, seek, next, prev,
  volume) gated by it, and `SyncSession` in front of `Player`; first point where any device can play/pause.
- Patch 5, the followed queue (done): while following, the Queue tab shows the followed player's queue (in its play
  order, the one playing marked, its tracks resolved here or made of the refs' tags and greyed, "Not available on
  this computer"), refreshed with each `queue` event and track change; "This computer" shows the local queue again.
  Its actions go to that player with the queue's `base_seq` (its `queue_seq`): `jump {position}` (double-click,
  Play), `remove {positions}` (Remove, Delete, Clear upcoming), `reorder {order}` (a drag: the positions in their
  new order); drops from the library are `enqueue` (4b). The player refuses an edit made on an older queue ("the
  queue changed meanwhile: try again"; the new queue sent at once) and positions it does not have. Rebasing a
  stale edit instead of refusing it: later, if needed.
- Mobile, a remote (done; mobile/src/follow.ts, now.ts): the phone finds the players (`_agcuteplayer._tcp`; iOS:
  in NSBonjourServices) and, with Settings… -> Follow the LAN players on (`sync/follow`, off by default), watches
  those that allow control and follows the one that starts playing last, as the desktops do (its own player
  paused; one already playing when first seen followed only when the phone is idle). Players… in the menu: one
  by hand, or This phone. Following, the views (player, dock, amplifier, lyrics, mini bar, meters) show the
  followed song and position (now.ts in place of the track player's hooks; the meters from `/player/levels`),
  the Queue tab its queue (jump, remove, play next as a reorder, clear after; `base_seq`), the amplifier its
  volume and mute and the OUTPUT button its outputs; play/pause, next, previous, seek, Play/Play next/Add to
  queue from the browser and the history go to it (player.ts), the songs as refs (a LAN library's id and path,
  the phone's own by their tags only).
- Mobile, a player (done; mobile/src/server.ts): the phone runs the same player service, its own native HTTP
  server (`PlayerServer`: android/.../PlayerServer.kt; modules/ag-player-server, Network.framework, on iOS):
  port 47102 (else any free one), LAN peers only, announced as `_agcuteplayer._tcp` (TXT dev = the phone's client
  id, name, control). `/player/state`, `/player/events` (SSE: native keeps the stream, JavaScript writes the events
  and a keepalive every 15 s), `/player/levels?index=` (the song's library's /levels, or the phone's own),
  `/player/time`, `POST /player/command` when "Follow the LAN players" is on (it is the phone's control setting
  too): toggle, play, pause, next, previous, seek, volume and mute (the amplifier shows them), play_tracks /
  enqueue / play_now (refs resolved by library id and path among the libraries the phone has read, else by
  fingerprint), jump / remove / reorder (`base_seq`). Output commands: a Sonos room
  (`Sonos: <room>`) is played on, the phone its remote, '' is back to the phone; its own outputs are refused, the
  phone chooses them itself. Changes are published from the track player's events (state, track, queue end, a progress report off
  the anchor: a seek) and a 1 s look at the queue and the volume while followed. Refused while the phone itself
  follows another. The phone's queue items carry their library ids (`library_id` 'phone' with no path for its own
  songs: followers find them by tags only).
- Handoff, desktops (done): choosing another player's output (Play -> Output device, the amplifier's Other outputs
  menu) moves the music there. The player playing sends `transfer {refs, index, pos (now), playing, output, source,
  from_dev, from_name}` to the target; the target finds each song (its own copy, the LAN library its id names, else
  the source: the old player's port, `/queue/<library>/file?path=<rel>`, only the files of its queue, Range
  supported, fetched by the existing Downloader into the library's cache as they come up, the next one ahead), and
  refuses up front when it cannot get the current one or does not have the output. It switches to that output,
  plays the queue from that song at that point (`window.play_queue_at`, paused if it was), answers; the old one
  then pauses and follows it. A follower: the followed player's outputs change its output; another player's ask
  the followed one to hand over to it (`handoff {target, output}`); Output device -> This computer -> an output
  asks it to hand over here. Nothing queued: the other player's output only. The old player must stay on while
  songs only it has are to come (else they are not fetched: "Cannot fetch").
- Handoff, the phone as a source (done): Play on… (the menu, while not following) -> a player -> one of its
  outputs sends `transfer` as a desktop does (its address from NetInfo); a follower's `handoff` is taken too. The
  phone's own songs go as refs {library_id: the phone's id, rel: their path in its music} (no longer 'phone'
  without a path), so the target fetches them from the phone's `/queue/<id>/file?path=` (and a saved song's from
  `/queue/<library>/file`): the native server streams the file itself (`respondFile`: Android a content:// URI or
  a file, iOS a file; with Range), never through JavaScript. Not servable: iOS Music app songs (ipod-library://,
  no file) and songs the phone streams from a LAN library (the target gets those from the library).
- Handoff, the phone as a target (done): `transfer` on the phone (server.ts) resolves the refs (its libraries,
  by tags), else streams the song from the source's `/queue/<library>/file` (Range: seekable); it stops following,
  loads the queue, starts at the song and position (paused if it was), answers. The device sheet's "Play here…",
  following, asks the followed player to hand over to the phone (`handoff {target: the phone}`); a desktop picks
  the phone among the outputs (its "System default").
- Audio shared from other apps (Android, done): AG CuteMusic is a Share target for `audio/*`, `application/ogg` and
  `video/*` (MainActivity's intent filter; SharedAudio.kt; a video, as Telegram posts podcasts: its sound track
  taken out as it is, MediaExtractor into MediaMuxer, into an .m4a, the picture left). Each file is copied at once (the sharing app's grant does not
  last) into the phone's music, Music/AG CuteMusic/Shared/ (MediaStore, Android 10+; a file and the media scanner
  before), so it is a song of This phone, and played at once (src/shared.ts: found in the media index, played with
  playTracks). Following a player, it goes to that player's queue: songs only on the phone sent with `source` (the
  phone's player address) and offered there (`/queue/<phone id>/file`, follow.ts `offer`); the desktop's
  play_tracks / enqueue / play_now fetch them from it as in a handoff.
- A player not answering is tried again after 3 s, then less and less often (30 s at most), at once when it asks
  something here; the log says it once, and when it is back. On Android the events' keepalive comes from the native
  side: JavaScript's timers stop with the app in the background.
- The phone with its screen off (Android): its Wi-Fi and CPU are held while it plays (or drives a Sonos room) with
  control from the LAN on, and 10 minutes after a pause (PlayerServer.kt `keepAwake`); before, its Wi-Fi slept and
  the followers got no levels.
- A library the phone has not read since it started (a queue kept from before; another library shown): its songs
  sent by another player are played all the same, from the address Bonjour or the sender (`libraries: {id: address}`)
  tells, else from the phone's own copy (by tags). Their levels are asked at that address too (levels.ts).
- The phone's meters (levels.ts `find`): the levels looked for where the song comes from, in the other libraries read, then
  all at once at the libraries on the LAN by the song's tags (`/levels?ref=`, sharing.py `find_song`: ag-ubuntu1 is
  always on and has them ahead), the players (`/player/levels?ref=`, phones answer it too) and the one followed, and
  worked out on the phone when none is quick. The desktops ask the libraries the same way (levels.py `find`).
  On Android the levels being worked out are used as they come (MediaLibrary.kt `levelsSoFar`). A desktop following
  looks here and in the song's library first, then asks the player followed.
  The next two songs' levels are found while one plays, following or not, and looked for once more 45 s before its
  end (levels.ts `findAhead`, sync.py `Mirror._find_ahead`), so the meters move from a song's first second.
  A small "i" after the line under the meters (the Amp: after the output's name) shows where they come from; a red
  circle when there are none: where they were looked for and why not, with Try again.
- Chains (done): a player that follows another one publishes `owner` = the one it follows (desktop and phone).
  A follower that sees its player's owner is another one follows that one instead (the music's own player); one
  that sees itself as the owner stops following (a loop broken); a follower's "playing" never starts the
  auto-follow. The phone counts the followed position from when each state arrived (the player sends where it is
  as it sends it), no clock offset; a stream stopped while measuring is not opened; a player's address is kept
  while it still announces it.
- Then part 2: outputs with stable ids, device ▸ output menu in the amplifier, handoff.
