# Sonos rooms as outputs

Status: first version (Dec 2026), cutemusic/sonos.py.

Play -> Output device -> Sonos -> a room (also in the amplifier's Other outputs menu). The output is named
"Sonos: <room>" (kept in player/output like any other). This computer stays the player: queue, play bar, lyrics,
history, player sync all as before; the room only renders.

How: UPnP pull. The room is given a URL (AVTransport SetAVTransportURI with DIDL metadata: title, artist, album,
the folder's cover) and fetches the file itself from sonos.FileServer (port 47103, else any free one; only the
Sonos players' addresses served, a random token a file, Range). Play/pause/seek/stop, volume and mute are SOAP
calls, done in the Renderer's own thread; the room is looked at every 0.5 s while playing (2 s otherwise) for its
position and the end of the song (STOPPED after it played: finished, the queue moves on).

- Responsiveness: play/pause/resume/stop go in order; seek, volume and mute are coalesced (only the last value
  asked for is sent: a dragged slider is one SetVolume, not a backlog of them). The room's volume is not taken back
  into the slider for 3 s after one was sent.
- Position: the room reports whole seconds. The position is carried on here and set again only when the reported
  second changes (that second plus half the time since the look before) or when it is off by more than a second;
  while the room has not done what was asked (TRANSITIONING: loading, buffering after Play or a seek) it is held, so
  the play bar, lyrics and meters do not run ahead of what is heard. Looks every 0.2 s while waiting, 0.5 s while
  playing.
- Feedback: "Converting ... for <room>", "Loading on <room>", "Buffering on <room>", "<room> is slow to start" in
  the status line until the room plays (Player.remote_status).
- Rooms: SSDP (ZonePlayer:1), the first player that answers tells the household's topology (GetZoneGroupState).
  A stereo pair is one room. A room grouped with others plays through its group's coordinator (the whole group
  plays, its group volume used). Hosts by hand: settings sonos/hosts or CUTEMUSIC_SONOS_HOSTS (comma separated),
  for a LAN where multicast does not pass.
- Formats: MP3, AAC/M4A, FLAC, Ogg Vorbis, WAV, AIFF up to 48 kHz as they are; anything else (Opus, APE,
  WavPack, DSD) or a higher rate converted first to FLAC 16 bit, 44.1 or 48 kHz, into ~/.ag-cute-music/sonos/
  (the last 20 kept).
- Volume: the room's own (0..100), reported when chosen and when changed in the Sonos app: the slider follows it.
  No 11 (the amplifier's extra), no tone or balance (the room's own EQ applies).
- Meters: the song's precomputed levels (levels.py) at the position the room reports. No spectrum.
- Another app takes the room (the Sonos app, Spotify): paused here, "<room> plays something else now". Play loads
  it there again where it was. The room unreachable: the same, paused.
- Player sync: the rooms are shared, no computer's own. The desktops list them once, in the Sonos submenu: chosen,
  the player playing now plays there (this computer, or the one it follows: op output). The other players'
  submenus leave them out. A player still publishes them among its outputs (/player/state) for the phone, which
  has no Sonos code of its own. Two players sending to one room: the last wins, the other pauses ("plays something
  else now").

Not done:

- Gapless: a short gap between songs (the next one loaded at the end). Could go through the room's own queue
  (AddURIToQueue, x-rincon-queue:) and the queue's track number.
- The mixer: nothing of it reaches a room (mic, karaoke, apps, Blink): only the files.
- Live audio (system capture as a stream): not planned, the files are bit-perfect and need no buffering here.
- The mobile app as a direct Sonos controller.
