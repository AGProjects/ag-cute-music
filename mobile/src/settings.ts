// What is kept between runs: the library last used, the addresses typed, the browser's view, the theme.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';

export type Saved = {
  id?: string;
  name: string;
  address: string;
  folder?: string;
  public?: string[]; // its addresses away from home (the library tells them: cutemusic/public.py)
}; // address 'local': the phone's own

export type Roaming = 'off' | 'auto' | 'always';
export const ROAMING: [Roaming, string][] = [
  ['off', 'Off'],
  ['auto', 'Auto'],
  ['always', 'Always'],
];

// The LAN libraries seen with public addresses, by id: listed and reached through them away from home
export type Known = Record<
  string,
  { name: string; address: string; public: string[] }
>;

async function get<T>(key: string, fallback: T): Promise<T> {
  try {
    const value = await AsyncStorage.getItem(key);
    return value === null ? fallback : (JSON.parse(value) as T);
  } catch {
    return fallback;
  }
}

// (done: the promise, for those that read it back at once)
function set(key: string, value: unknown): Promise<void> {
  return AsyncStorage.setItem(key, JSON.stringify(value)).catch(() => {});
}

// The switches of Settings…, read wherever they matter and followed there at once when changed
const switches = new Map<string, boolean>();
const listeners = new Map<string, Set<(on: boolean) => void>>();
function setSwitch(key: string, on: boolean) {
  switches.set(key, on);
  set(key, on);
  listeners.get(key)?.forEach(listener => listener(on));
}
function useSwitch(key: string, fallback: boolean): boolean {
  const [on, setOn] = useState(switches.get(key) ?? fallback);
  useEffect(() => {
    const set_ = listeners.get(key) || new Set();
    listeners.set(key, set_);
    set_.add(setOn);
    if (!switches.has(key)) {
      get(key, fallback).then(value => {
        if (!switches.has(key)) {
          switches.set(key, value);
        }
        listeners.get(key)?.forEach(listener => listener(switches.get(key)!));
      });
    }
    return () => {
      set_.delete(setOn);
    };
  }, [key, fallback]);
  return on;
}

// the digital VU meters (bars, LEDs, spectrum) offered besides the analog needles; off by default, the glowing
// needles only (the dock's meter and the amplifier's, its lever hidden)
export const setDigitalMeters = (on: boolean) =>
  setSwitch('visuals/digital_meters', on);
export const useDigitalMeters = () =>
  useSwitch('visuals/digital_meters', false);
// a line of the lyrics under the cover and the VU meter when both are shown; on by default
export const setLyricsLine = (on: boolean) =>
  setSwitch('visuals/lyrics_line', on);
export const useLyricsLine = () => useSwitch('visuals/lyrics_line', true);
// the amplifier's VOLUME knob as a view of its own under the VU meter when that is shown alone (turned with two
// fingers); off by default
export const setAmpKnob = (on: boolean) => setSwitch('visuals/amp_knob', on);
export const useAmpKnob = () => useSwitch('visuals/amp_knob', false);

// the analog needles' inertia, 0 (light) to 1 (heavy): read at each of their frames (meter.ts), so a change is seen at
// once; kept when the slider is let go
export const NEEDLE_INERTIA = 0.5;
let inertia: number | null = null; // (null: not read yet)
export const inertiaRead = get<number>(
  'visuals/needle_inertia',
  NEEDLE_INERTIA,
).then(value => {
  inertia ??= value;
});
export const needleInertia = () => inertia ?? NEEDLE_INERTIA;
export function setNeedleInertia(value: number, keep = true) {
  inertia = value;
  if (keep) {
    set('visuals/needle_inertia', value);
  }
}

// this device's voice memos (the Recorder's) shown in every library, not only this device's; on by default
export const setAlwaysMemos = (on: boolean) =>
  setSwitch('recorder/always_memos', on);
export const useAlwaysMemos = () => useSwitch('recorder/always_memos', true);

// follow the players on the LAN that allow control (follow.ts: the one that starts playing last); off by default
export const setFollowLan = (on: boolean) => setSwitch('sync/follow', on);
export const useFollowLan = () => useSwitch('sync/follow', false);

// the podcasts subscribed to here readable by the other devices on the LAN (server.ts /player/podcasts); off by default
export const setSharePodcasts = (on: boolean) =>
  setSwitch('podcasts/share', on);
export const useSharePodcasts = () => useSwitch('podcasts/share', false);

// A switch read outside a view, and followed when it changes (follow.ts)
export async function readSwitch(
  key: string,
  fallback: boolean,
): Promise<boolean> {
  if (!switches.has(key)) {
    switches.set(key, await get(key, fallback));
  }
  return switches.get(key)!;
}
export function onSwitch(key: string, listener: (on: boolean) => void) {
  const set_ = listeners.get(key) || new Set();
  listeners.set(key, set_);
  set_.add(listener);
}

export const settings = {
  get,
  set,
  lastLibrary: () => get<Saved | null>('library/last', null),
  setLastLibrary: (library: Saved) => set('library/last', library),
  typed: () => get<Saved[]>('library/typed', []),
  setTyped: (libraries: Saved[]) => set('library/typed', libraries),
  // this device's sources turned off in Libraries (local.ts Source: music, files, folder...): not read, not shown
  disabledSources: () => get<string[]>('library/disabled-sources', []),
  setDisabledSources: (sources: string[]) =>
    set('library/disabled-sources', sources),
  // the servers on the LAN turned off in Libraries (their ids): not asked, not connected to
  disabledServers: () => get<string[]>('library/disabled-servers', []),
  setDisabledServers: (ids: string[]) => set('library/disabled-servers', ids),
  known: () => get<Known>('library/known', {}),
  setKnown: (known: Known) => set('library/known', known),
  // the libraries chosen of a server sharing several, by its id (none kept: all of them)
  parts: () => get<Record<string, string[]>>('library/parts', {}),
  setParts: (parts: Record<string, string[]>) => set('library/parts', parts),
  // how each library is reached, by id: off (its LAN address only), auto (the default: the LAN when it answers,
  // else its public address), always (its public address only, even on the LAN: the tunnel tried from home)
  roaming: async (): Promise<Record<string, Roaming>> => {
    const kept = await get<Record<string, Roaming | boolean>>(
      'library/roaming',
      {},
    );
    // (true, before the three modes: always)
    return Object.fromEntries(
      Object.entries(kept).map(([id, mode]) => [
        id,
        mode === true ? 'always' : mode === false ? 'auto' : mode,
      ]),
    ) as Record<string, Roaming>;
  },
  setRoaming: (roaming: Record<string, Roaming>) =>
    set('library/roaming', roaming),
};
