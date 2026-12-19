// The volume, wherever the music plays: the Amp's VOLUME knob and MUTE, the play bar's slider (Transport) and the
// phone's volume keys (while it is a remote) all through here.
//
// - This phone playing: its player's own volume (kept: player/volume), muted as 0; and each of its outputs' own
//   (player/volumes, by the output's name: the speaker, headphones, a Bluetooth one...), set again when the music
//   moves to that output, as the desktop does (window.py _restore_output_volume).
// - Following a player on the LAN (follow.ts): that player's volume and mute, shown from its state; turned, sent to
//   it (the last value, once it rests a little; its echoes ignored meanwhile).
// - A Sonos room played on (sonos.ts): the room's volume (0..100 there), following it when changed there (the
//   Sonos app, Android's volume keys through the media session).
// - Turned by a player following this phone (server.ts): shown.
//
// The volume keys while the phone is a remote (following, or a Sonos room): MainActivity.kt catches them while the
// app is in front (AudioOutput.captureVolumeKeys) and tells them here (VolumeKey); a step of KEY_STEP each.

import { useEffect, useRef, useState } from 'react';
import { DeviceEventEmitter, NativeModules, Platform } from 'react-native';
import TrackPlayer from 'react-native-track-player';

import { command, followed, useFollowed } from './follow';
import { onRemoteVolume } from './server';
import {
  onSonosVolume,
  sonosRoom,
  sonosSetMuted,
  sonosSetVolume,
  sonosVolume,
  useSonos,
} from './sonos';
import { settings } from './settings';
import { gain, roomLevel, roomPosition } from './curve';
import { ui } from './log';
import { onTogether, playsAlong } from './together';

const KEY_STEP = 0.04;

// every view's volume told when one of them (or a key) turns it
const turned = new Set<(volume: number) => void>();
const told = (volume: number) => turned.forEach(listener => listener(volume));

// This phone's outputs' volumes (by name), the output now and whether this phone's player is muted
const VOLUMES = 'player/volumes';
let volumes: Record<string, number> | null = null;
let outputNow: string | null = null;
let localMuted = false;
let watching = false;

async function outputVolumes(): Promise<Record<string, number>> {
  if (!volumes) {
    volumes = await settings.get<Record<string, number>>(VOLUMES, {});
  }
  return volumes;
}

function keepOutputVolume(v: number) {
  if (outputNow) {
    outputVolumes().then(all => {
      all[outputNow!] = v;
      settings.set(VOLUMES, all);
    });
  }
}

// The output looked at every few seconds (no event for it on both systems): moved to another one, that one's
// volume as it was last set there (one never seen: the volume now, kept for it)
function watchOutputs() {
  const native = NativeModules.AudioOutput;
  if (watching || !native?.current) {
    return;
  }
  watching = true;
  const look = async () => {
    if (followed() || sonosRoom()) {
      return; // (their own volumes)
    }
    let name: string | null = null;
    try {
      name = await native.current();
    } catch {}
    if (!name || name === outputNow) {
      return;
    }
    const was = outputNow;
    outputNow = name;
    const all = await outputVolumes();
    const kept = all[name];
    if (kept === undefined) {
      all[name] = await settings.get('player/volume', 0.8);
      settings.set(VOLUMES, all);
      console.log(
        `[volume] ${name}: ${Math.round(all[name] * 100)}% (first seen${
          was ? `, from ${was}` : ''
        })`,
      );
      return;
    }
    ui(
      'volume',
      `${name}: ${Math.round(kept * 100)}%, as last set there${
        was ? ` (from ${was})` : ''
      }`,
    );
    settings.set('player/volume', kept);
    told(kept);
    if (!localMuted) {
      TrackPlayer.setVolume(gain(kept)).catch(() => {});
    }
  };
  look();
  setInterval(look, 2000);
}

// This phone's own volume, whatever it follows (together.ts: playing along, its volume is its own)
export function setOwnVolume(v: number) {
  settings.set('player/volume', v);
  keepOutputVolume(v);
  if (!localMuted) {
    TrackPlayer.setVolume(gain(v)).catch(() => {});
  }
}

let sendTimer: ReturnType<typeof setTimeout> | null = null;
let sentAt = 0;

// The volume set (0..1): sent where the music plays
export function setVolumeTo(value: number, mutedNow = false) {
  const v = Math.max(0, Math.min(1, value));
  told(v);
  if (followed()) {
    sentAt = Date.now();
    if (sendTimer) {
      clearTimeout(sendTimer);
    }
    sendTimer = setTimeout(() => {
      sendTimer = null;
      command('volume', { value: v });
    }, 150);
    return;
  }
  if (sonosRoom()) {
    sentAt = Date.now();
    sonosSetVolume(v);
    return;
  }
  settings.set('player/volume', v);
  keepOutputVolume(v);
  if (!mutedNow) {
    TrackPlayer.setVolume(gain(v)).catch(() => {});
  }
}

let shown = 0.8; // the last volume shown (the keys step from it)

export function useVolume(): {
  volume: number;
  muted: boolean;
  turn: (value: number) => void;
  mute: () => void;
} {
  const [volume, setVolume] = useState(shown);
  const [muted, setMuted] = useState(false);
  const follow = useFollowed();
  const sonos = useSonos();
  const onRoom = !!sonos.room && !follow;
  shown = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  useEffect(watchOutputs, []);
  // turned anywhere (another view, a key): shown here too
  useEffect(() => {
    const listener = (v: number) => setVolume(v);
    turned.add(listener);
    return () => {
      turned.delete(listener);
    };
  }, []);
  // this phone's own
  useEffect(() => {
    if (follow || onRoom) {
      return;
    }
    settings.get('player/volume', 0.8).then(v => {
      setVolume(v);
      if (!mutedRef.current) {
        TrackPlayer.setVolume(gain(v)).catch(() => {});
      }
    });
    // (follow, onRoom: only whether they are, below)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!follow, onRoom]);
  // following: the followed player's
  const followedVolume = follow ? Number(follow.state.volume ?? 0.8) : null;
  const followedMuted = follow ? !!follow.state.muted : null;
  useEffect(() => {
    if (followedVolume !== null && Date.now() - sentAt > 1000) {
      setVolume(followedVolume);
    }
  }, [followedVolume]);
  useEffect(() => {
    if (followedMuted !== null) {
      setMuted(followedMuted);
    }
  }, [followedMuted]);
  // a Sonos room: its own
  useEffect(() => {
    if (!onRoom) {
      return;
    }
    const known = sonosVolume();
    if (known !== null) {
      setVolume(roomPosition(known));
    }
    setMuted(false);
    return onSonosVolume(v => {
      if (Date.now() - sentAt > 1000) {
        setVolume(roomPosition(v));
      }
    });
  }, [onRoom]);
  // turned by a player following this phone
  useEffect(
    () =>
      onRemoteVolume((v, m) => {
        setVolume(v);
        setMuted(m);
      }),
    [],
  );
  const turn = (value: number) => {
    const v = Math.max(0, Math.min(1, value));
    setVolume(v);
    setVolumeTo(v, muted);
  };
  const mute = () => {
    ui('mute', muted ? 'off' : 'on');
    if (followed()) {
      command('mute', { muted: !muted });
    } else if (sonosRoom()) {
      sonosSetMuted(!muted);
    } else {
      localMuted = !muted;
      TrackPlayer.setVolume(muted ? gain(volume) : 0).catch(() => {});
    }
    setMuted(!muted);
  };
  return { volume, muted, turn, mute };
}

// The volume keys, while the phone is a remote (App.tsx: useVolumeKeys)
export function useVolumeKeys() {
  const follow = useFollowed();
  const sonos = useSonos();
  const [along, setAlong] = useState(playsAlong());
  useEffect(() => onTogether(() => setAlong(playsAlong())), []);
  // (playing along with the one followed: its sound is here too, the keys its volume, Android's)
  const remote = (!!follow && !along) || (!follow && !!sonos.room);
  useEffect(() => {
    if (Platform.OS !== 'android') {
      return;
    }
    NativeModules.AudioOutput?.captureVolumeKeys?.(remote);
  }, [remote]);
  useEffect(() => {
    if (Platform.OS !== 'android') {
      return;
    }
    const subscription = DeviceEventEmitter.addListener(
      'VolumeKey',
      (data: any) => {
        const step = Number(data?.direction) > 0 ? KEY_STEP : -KEY_STEP;
        const from =
          sonosRoom() && !followed()
            ? roomPosition(sonosVolume() ?? roomLevel(shown))
            : shown;
        const v = Math.max(0, Math.min(1, from + step));
        ui('volume key', `${Math.round(v * 100)}%`);
        setVolumeTo(v);
      },
    );
    return () => subscription.remove();
  }, []);
}
