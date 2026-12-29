AG CuteMusic for phones and tablets
===================================

A React Native music player. It plays the phone's own music (Android: its media index, android/app/.../
MediaLibrary.kt; iOS: the Music app's songs on the device, the app's own folder in Files and a folder picked in
Files, modules/ag-media-library/ios/AGMediaLibrary.m) and, as an option, the music of an AG CuteMusic sharing its library on the LAN
(File -> Share my library on the LAN, or `--headless` on the NAS): found by Bonjour (`_agcutemusic._tcp`) or by
address, streamed over HTTP (cutemusic/sharing.py). Music playback only: no mixer, negatives, web tokens nor Blink.
The source is chosen in Libraries (the play bar's right button); a LAN library used last that is not there (away
from home) falls back to the phone's own music.

- Portrait: the play bar fixed at the bottom, one or two views stacked over it: the cover, the VU meter
  (Needles; Bars, LEDs, Spectrum when enabled), the lyrics, the volume knob, chosen for each place with the Views
  button at the top (src/views.ts). A tap on one of two shows it alone, another brings both back.
- Landscape: the Amplifier view, or the portrait's views side by side with the play bar at their right, switched by
  buttons, not by turning the device (a phone used in landscape only, as the Cosmo Communicator): Library and Song
  under the amplifier, the meter button at the top of the song's view; the one chosen last is kept. Android's back:
  the library. The library: its filters in a column at the left of the list.
- The Amplifier view (amp.py): the VU meters with the ANALOG / LED BAR / SPECTRUM lever, VOLUME (the
  player's volume) and MUTE. No BASS, TREBLE, BALANCE nor OUTPUT: the phone's player has none.
- The browser view (the play bar's left button), to find a song: Year, Artist, Album, Folder as the desktop's
  tree, one level at a time; filter, genres, color markers; a song plays its group from it, a long press: Play,
  Play next, Add to queue. The Queue tab; the library chosen from the pill at its top left.

The VU meter's levels are worked out ahead, since the phone's player gives none: for the phone's own songs on the
phone (MediaCodec + an FFT, MediaLibrary.kt), for a LAN library's by the library (GET /levels, cutemusic/levels.py,
GStreamer), both kept in a cache. A library from an older AG CuteMusic plays, without levels,
covers from the tags or the lyrics in the tags.

Podcasts (src/podcasts.ts, PodcastsView.tsx, episodes.ts): the Podcasts tab, as the desktop's: searched by name, or a
link pasted (Spotify's, Apple Podcasts', a feed's address); subscribed to, starred (on top); streamed, or downloaded (a
long press); on from where each was left. Kept on this phone (.podcasts in the app's documents). Find nearby…
(LanPodcasts.tsx): the shows the other devices share, ticked and subscribed to here, once; this phone's shared with
Share my podcasts nearby (there, and in Settings…). An episode moves between the players of the LAN, and plays on
the one followed, by its feed and its address (podcastRefs.ts): each streams it itself. The meters: on
Android worked out from the stream as it plays, on Wi-Fi only (the episode read twice), or from the download; on iOS
from the download. Tests: npx jest podcasts

Info… (the song's menu: InfoView.tsx, playingInfo.ts): what plays, in detail, as the desktop's Info panel; following
another player, what that one tells of it (GET /player/info).

Building
--------

    npm install
    cd ios && bundle install && bundle exec pod install && cd ..
    npm run ios         # or: npm run android

Dependency changes go in patches/ (patch-package, run by postinstall), never by hand in node_modules.

Formats: iOS plays MP3, AAC/ALAC (m4a), WAV, AIFF and FLAC; Android also Ogg Vorbis and Opus. Others (WMA, APE,
WavPack, DSF, Musepack) are shown dimmed and skipped.
