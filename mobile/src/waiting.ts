// Between a podcast pressed and its sound: what is waited for (its hosts' redirects, the first of it, a Sonos room,
// the player followed), told at once. Player.waiting on the desktop.

import { useEffect, useState } from 'react';
import TrackPlayer, { State } from 'react-native-track-player';

import { useFollowed } from './follow';
import { useNowPlaying, useNowTrack } from './now';
import { sonosRoom, sonosStatus, useSonos } from './sonos';

const GIVE_UP = 30000; // ms: an episode asked for that never started (the error is told by whoever knows it)

type Asked = { id: string; title: string; host: string; at: number };
let asked: Asked | null = null;
let failure = '';
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());

const hostOf = (url: unknown) =>
  String(url || '').match(/^https?:\/\/([^/?#:]+)/)?.[1] || '';

// An episode was pressed (player.ts playTracks)
export function askedFor(id: string, title: string, url?: string) {
  asked = { id, title, host: hostOf(url), at: Date.now() };
  failure = '';
  notify();
}

// It could not be played (service.ts: the player's error)
export function playFailed(message: string) {
  asked = null;
  failure = message;
  notify();
}

export function heard() {
  if (asked) {
    console.log(
      `[player] ${asked.title}: heard ${(
        (Date.now() - asked.at) /
        1000
      ).toFixed(1)} s after the touch`,
    );
  }
  if (asked || failure) {
    asked = null;
    failure = '';
    notify();
  }
}

// For the players following this phone (server.ts)
export async function waitingNow(): Promise<string> {
  if (sonosRoom()) {
    return sonosStatus().replace(/\.+$/, '');
  }
  try {
    const [{ state }, wanted] = await Promise.all([
      TrackPlayer.getPlaybackState(),
      TrackPlayer.getPlayWhenReady(),
    ]);
    return wanted && (state === State.Loading || state === State.Buffering)
      ? 'Loading'
      : '';
  } catch {
    return '';
  }
}

export type Waiting = {
  text: string;
  title?: string; // the episode pressed, not yet the one the player has
  busy: boolean; // (false: it failed)
};

const SHORT = 500; // ms a song may load without a word

export function useWaiting(): Waiting | null {
  const track = useNowTrack();
  const { playing, bufferingDuringPlay } = useNowPlaying();
  const follow = useFollowed();
  const sonos = useSonos();
  const [, setTick] = useState(0);
  const [since, setSince] = useState(0);
  useEffect(() => {
    const listener = () => setTick(t => t + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const told = String(follow?.state.waiting || '');
  const status = !follow && sonos.room ? sonos.status.replace(/\.+$/, '') : '';
  const loading = !follow && !sonos.room && !!bufferingDuringPlay;
  const here =
    !!asked &&
    (follow ? track?.title === asked.title : String(track?.id) === asked.id);
  const sounds =
    (here || (!asked && !!failure)) &&
    !!playing &&
    !told &&
    !status &&
    !loading;
  useEffect(() => {
    if (sounds) {
      heard();
    }
  }, [sounds]);

  let text = '';
  if (told) {
    text = `${follow!.player.name}: ${told}`;
  } else if (status) {
    text = status;
  } else if (asked && !sounds && Date.now() - asked.at < GIVE_UP) {
    text = follow
      ? `Asking ${follow.player.name} to play it`
      : sonos.room
      ? `Loading on ${sonos.room}`
      : asked.host
      ? `Connecting to ${asked.host}`
      : 'Loading';
  } else if (loading) {
    text = 'Loading';
  }
  const waits = !!text;
  useEffect(() => {
    if (!waits) {
      setSince(0);
      return;
    }
    setSince(Date.now());
    const timer = setInterval(() => setTick(t => t + 1), 500);
    return () => clearInterval(timer);
  }, [waits]);

  if (!text) {
    return failure && !playing ? { text: failure, busy: false } : null;
  }
  const passed = since ? Date.now() - since : 0;
  if (!asked && !told && !status && passed < SHORT) {
    return null; // (a song of the LAN: there at once)
  }
  // (a room that cannot: said by sonos.ts without the dots of what goes on)
  const busy = !status || /\.\.\.$/.test(sonos.status) || !!asked;
  return {
    text:
      text +
      (busy ? '…' : '') +
      (busy && passed >= 2000 ? ` ${Math.floor(passed / 1000)} s` : ''),
    title: asked && !here ? asked.title : undefined,
    busy,
  };
}
