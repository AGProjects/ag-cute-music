# Sonos rooms as outputs

Status: first version (Dec 2026), cutemusic/sonos.py.

Play -> Output device -> Sonos -> a room (also in the amplifier's Other outputs menu). The output is named
"Sonos: <room>" (kept in player/output like any other). This computer stays the player: queue, play bar, lyrics,
history, player sync all as before; the room only renders.

How: the room's own queue. Chosen, the room's queue is replaced by this player's, from the song playing on (at
most 300 songs; the first one at once, the rest a few at a time between looks: AddURIToQueue), and the room plays
it (x-rincon-queue:<coordinator>#0, Seek TRACK_NR). It goes on by itself, gapless, whatever this computer does.
This computer is its remote: play/pause/seek/stop, next and previous (a jump in the room's queue when it has the
songs as they are, else its queue made again), the queue's edits (shuffle, enqueue, remove, reorder: the songs
after the one playing replaced there, RemoveTrackRangeFromQueue + AddURIToQueue), volume and mute. The room is
looked at every 0.5 s while playing (2 s otherwise): its position, the song of its queue it plays (Player.started:
the window's queue moves on with it, also when chosen in the Sonos app), the end of its queue (Player.finished).

Where each song comes from: the device that has it. A file here: sonos.FileServer (port 47103, else any free one;
only the Sonos players' addresses served, a random token a file, Range); its cover the folder's image. A song of a
library on the LAN not fetched here: that library's /file?path=&client=<this computer's id> (its access rules
apply as to this computer; the room's address recorded for that client meanwhile), its /cover and /levels; nothing
is fetched here first. A song handed over by another player: that player's /queue/<library>/file.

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
- Formats: MP3, AAC/M4A, FLAC, Ogg Vorbis, WAV, AIFF up to 48 kHz as they are; of the files here, anything else
  (Opus, APE, WavPack, DSD) or a higher rate converted to FLAC 16 bit, 44.1 or 48 kHz when the room asks for it,
  into ~/.ag-cute-music/sonos/ (the last 20 kept). A library's songs go as they are (the room skips what it
  cannot play).
- Volume: the room's own (0..100), reported when chosen and when changed in the Sonos app: the slider follows it.
  No 11 (the amplifier's extra), no tone or balance (the room's own EQ applies).
- Meters: the song's precomputed levels (levels.py) at the position the room reports. No spectrum.
- Another app takes the room (the Sonos app, Spotify: its transport no longer this queue): paused here, "<room>
  plays something else now". Play makes its queue again, where it was. The room unreachable: the same, paused.
- Player sync: the rooms are shared, no computer's own. The desktops list them once, in the Sonos submenu: chosen,
  the player playing now plays there (this computer, or the one it follows: op output). The other players'
  submenus leave them out. A player still publishes them among its outputs (/player/state) for the phone, which
  has no Sonos code of its own. Two players sending to one room: the last wins, the other pauses ("plays something
  else now").

Not done:

- The mixer: nothing of it reaches a room (mic, karaoke, apps, Blink): only the files.
- Live audio (system capture as a stream): not planned, the files are bit-perfect and need no buffering here.
- The mobile app as a direct Sonos controller.
