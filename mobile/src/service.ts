// The playback service: the lock screen, the notification, headphones and the car.

import { playFailed } from './waiting';
import { NativeModules } from 'react-native';
import TrackPlayer, { Event, State } from 'react-native-track-player';
import { exists } from '@dr.pogodin/react-native-fs';

import {
  QueuedTrack,
  libraryOf,
  next,
  playingNow,
  previous,
  resume,
  seek,
} from './player';
import { PODCASTS } from './episodes';
import { goOn, notePosition } from './podcasts';
import { sonosPause, sonosResume, sonosRoom } from './sonos';
import { deviceName } from './protocol';
import { fileInfo, formatFileInfo } from './protocol';

export default async function PlaybackService() {
  // a podcast's episode: on from where it was left when it starts, where it is kept as it plays
  let episode: { rel: string; index?: number; since: number } | null = null;
  TrackPlayer.addEventListener(Event.PlaybackActiveTrackChanged, event => {
    const track = event.track as QueuedTrack | undefined;
    episode =
      track?.library === PODCASTS
        ? { rel: track.rel, index: event.index, since: Date.now() }
        : null;
    if (episode && !sonosRoom()) {
      goOn(episode.rel).catch(e =>
        console.warn(`[podcasts] not gone on: ${e?.message || e}`),
      );
    }
  });
  TrackPlayer.addEventListener(Event.PlaybackProgressUpdated, event => {
    // (its first seconds: the player may still tell the place of the one before)
    if (
      episode &&
      event.track === episode.index &&
      Date.now() - episode.since > 3000 &&
      !sonosRoom()
    ) {
      notePosition(episode.rel, event.position, event.duration);
    }
  });
  // (a Sonos room plays: the lock screen's buttons are its remote, sonos.ts)
  TrackPlayer.addEventListener(Event.RemotePlay, () =>
    sonosRoom() ? sonosResume() : resume(),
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
  // (the song that failed, its URL, and for a file whether it is still there: a renamed or deleted one, an app
  // updated: its folder moved)
  TrackPlayer.addEventListener(Event.PlaybackError, async event => {
    console.warn(`[player] error ${JSON.stringify(event)}`);
    playFailed(`Cannot play: ${event.message || event.code || 'an error'}`);
    const now = await playingNow();
    const url = ((await TrackPlayer.getActiveTrack()) as any)?.url;
    let file = '';
    if (typeof url === 'string' && url.startsWith('file://')) {
      const path = decodeURIComponent(url.slice('file://'.length));
      file = (await exists(path).catch(() => false))
        ? ', the file is there'
        : ', the file is NOT there';
    }
    console.warn(`[player] failed: ${now}${file}`);
  });
  // (with the song and where it plays: which one is loading, buffering, playing...)
  TrackPlayer.addEventListener(Event.PlaybackState, async event => {
    console.log(
      `[player] state ${event.state}${
        'error' in event && event.error ? ` ${event.error.message}` : ''
      }: ${await playingNow(false)}`,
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
