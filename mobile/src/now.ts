// What plays, for the views: this phone's player (react-native-track-player), or the player followed on the LAN
// (follow.ts) while following, or a Sonos room the phone is the remote of (sonos.ts: the song is the phone's
// player's active one, the playing state and the position the room's). The same shapes as the player's hooks.

import { useEffect, useState } from 'react';
import {
  useActiveTrack,
  useIsPlaying,
  useProgress,
} from 'react-native-track-player';

import { followedPosition, useFollowed, useFollowedTrack } from './follow';
import type { QueuedTrack } from './player';
import { sonosDuration, sonosPosition, useSonos } from './sonos';

export function useNowTrack(): QueuedTrack | undefined {
  const active = useActiveTrack() as QueuedTrack | undefined;
  const followed = useFollowed();
  const track = useFollowedTrack();
  return followed ? track : active;
}

export function useNowPlaying(): {
  playing: boolean | undefined;
  bufferingDuringPlay?: boolean;
} {
  const local = useIsPlaying();
  const followed = useFollowed();
  const sonos = useSonos();
  return followed
    ? { playing: followed.playing }
    : sonos.room
    ? { playing: sonos.playing }
    : local;
}

// Its position (s), duration and what is buffered, every interval ms
export function useNowProgress(interval = 1000) {
  const local = useProgress(interval);
  const followed = useFollowed();
  const sonos = useSonos();
  const [, setTick] = useState(0);
  const playing = !!followed?.playing || (!followed && sonos.playing);
  const dev =
    followed?.player.dev || (sonos.room ? `sonos:${sonos.room}` : undefined);
  useEffect(() => {
    if (!dev || !playing) {
      return;
    }
    const timer = setInterval(() => setTick(t => t + 1), interval);
    return () => clearInterval(timer);
  }, [dev, playing, interval]);
  if (!followed && sonos.room) {
    const length = sonosDuration() || local.duration;
    return { position: sonosPosition(), duration: length, buffered: length };
  }
  if (!followed) {
    return local;
  }
  const duration = Number(followed.state.duration) || 0;
  return { position: followedPosition(), duration, buffered: duration };
}
