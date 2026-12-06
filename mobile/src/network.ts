// Whether this phone is on a LAN (Wi-Fi or Ethernet): on mobile data alone there is none, so no Bonjour scan
// (discovery.ts) and no try at a library's LAN address (App.tsx reach): straight to its public one.

import NetInfo, { NetInfoState } from '@react-native-community/netinfo';
import { useEffect, useState } from 'react';

let current: boolean | null = null; // null: not known yet (taken as on a LAN)

const onLan = (state: NetInfoState) =>
  !!state.isConnected && (state.type === 'wifi' || state.type === 'ethernet');

NetInfo.addEventListener(state => {
  current = onLan(state);
});

// As known now: false only when known to be off any LAN
export const lanNow = (): boolean => current !== false;

// Asked afresh (reach: before choosing the addresses to try)
export async function lanFresh(): Promise<boolean> {
  try {
    current = onLan(await NetInfo.fetch());
  } catch {
    // as it was
  }
  return lanNow();
}

export function useLan(): boolean {
  const [lan, setLan] = useState(lanNow());
  useEffect(
    () =>
      NetInfo.addEventListener(state => {
        current = onLan(state);
        setLan(current);
      }),
    [],
  );
  return lan;
}
