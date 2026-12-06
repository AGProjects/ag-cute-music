// What is kept between runs: the library last used, the addresses typed, the browser's view, the theme.

import AsyncStorage from '@react-native-async-storage/async-storage';

export type Saved = {
  id?: string;
  name: string;
  address: string;
  folder?: string;
  public?: string[]; // its addresses away from home (the library tells them: cutemusic/public.py)
}; // address 'local': the phone's own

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
  // the libraries reached only through their public address, even on the LAN (to try it from home), by id
  roaming: () => get<Record<string, boolean>>('library/roaming', {}),
  setRoaming: (roaming: Record<string, boolean>) =>
    set('library/roaming', roaming),
};
