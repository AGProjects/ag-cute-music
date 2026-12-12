// The playback service: the lock screen, the notification, headphones and the car.

import { NativeModules } from 'react-native';
import TrackPlayer, { Event, State } from 'react-native-track-player';

import { QueuedTrack, libraryOf, next, previous, seek } from './player';
import { sonosPause, sonosResume, sonosRoom } from './sonos';
import { deviceName } from './protocol';
import { fileInfo, formatFileInfo } from './protocol';

export default async function PlaybackService() {
  // (a Sonos room plays: the lock screen's buttons are its remote, sonos.ts)
  TrackPlayer.addEventListener(Event.RemotePlay, () =>
    sonosRoom() ? sonosResume() : TrackPlayer.play(),
  );
  TrackPlayer.addEventListener(Event.RemotePause, () =>
    sonosRoom() ? sonosPause() : TrackPlayer.pause(),
  );
  TrackPlayer.addEventListener(Event.RemoteStop, () => TrackPlayer.stop());
  TrackPlayer.addEventListener(Event.RemoteNext, () => next());
  TrackPlayer.addEventListener(Event.RemotePrevious, () => previous());
  TrackPlayer.addEventListener(Event.RemoteSeek, event => seek(event.position));
  // (interruptions, ducking: handled by the player itself, autoHandleInterruptions)
  // what the player does, in the log (release-logs.sh: ReactNativeJS)
  TrackPlayer.addEventListener(Event.PlaybackError, event =>
    console.warn(`[player] error ${event.code}: ${event.message}`),
  );
  TrackPlayer.addEventListener(Event.PlaybackState, event => {
    console.log(
      `[player] state ${event.state}${
        'error' in event && event.error ? ` ${event.error.message}` : ''
      }`,
    );
    // where the music really goes (the player's audio track: AudioOutput.kt), once it plays
    if (event.state === State.Playing) {
      setTimeout(logOutput, 500);
    }
  });
  TrackPlayer.addEventListener(
    Event.PlaybackActiveTrackChanged,
    async event => {
      // the song played and where from (its library by name, or this phone's own), whatever view is shown
      const track = event.track as QueuedTrack | undefined;
      const library = libraryOf(track);
      // (this phone and the output it plays on: to tell the network's part when something gets stuck)
      const room = sonosRoom();
      let output = room ? `Sonos ${room}` : '';
      if (!room) {
        try {
          output =
            (await NativeModules.AudioOutput?.current?.()) ||
            'its default output';
        } catch {}
      }
      console.log(
        `[player] ${deviceName()} -> ${output}: now ${event.index}: ${
          track
            ? `${track.title}${
                track.artist ? ` - ${track.artist}` : ''
              }, from ${library?.name || 'this phone'} (${track.url})`
            : '-'
        }${room ? ' (shown: the room plays it)' : ''}`,
      );
      // the file's codec, sample rate etc. (as the line under the VU meter)
      if (track && library) {
        fileInfo(library, track.rel).then(
          info =>
            console.log(
              `[player] file ${track.rel}: ${
                info ? formatFileInfo(info) : 'no info'
              }`,
            ),
          e => console.warn(`[player] file ${track.rel}: ${e?.message || e}`),
        );
      }
    },
  );
}

// "[player] output Phone speaker" (chosen: what the Output menu asked for, when not the same)
export async function logOutput() {
  const native = NativeModules.AudioOutput;
  if (!native?.routed) {
    return;
  }
  try {
    const [routed, chosen] = await Promise.all([
      native.routed(),
      native.current(),
    ]);
    console.log(
      `[player] output ${routed ?? 'not known'}${
        chosen && routed && chosen !== routed ? ` (chosen: ${chosen})` : ''
      }`,
    );
  } catch {}
}
