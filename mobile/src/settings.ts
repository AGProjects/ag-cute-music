// What is kept between runs: the library last used, the addresses typed, the browser's view, the theme.

import AsyncStorage from '@react-native-async-storage/async-storage';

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

function set(key: string, value: unknown) {
  AsyncStorage.setItem(key, JSON.stringify(value)).catch(() => {});
}

export const settings = {
  get,
  set,
  lastLibrary: () => get<Saved | null>('library/last', null),
  setLastLibrary: (library: Saved) => set('library/last', library),
  typed: () => get<Saved[]>('library/typed', []),
  setTyped: (libraries: Saved[]) => set('library/typed', libraries),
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
