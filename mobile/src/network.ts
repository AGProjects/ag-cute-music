// Whether this phone is on a LAN (Wi-Fi or Ethernet), and may use it: on mobile data alone there is none, so no
// Bonjour scan (discovery.ts) and no try at a library's LAN address (App.tsx reach): straight to its public one.
// Android 17 (API 37) asks the user first (ACCESS_LOCAL_NETWORK, "Nearby devices"): without it nothing on the LAN is
// found nor reached, and nobody finds this phone. Asked for here, looked at again each time the app comes back.
// What is known is logged when it changes: "[lan] wifi 192.168.1.57: on the LAN".

import NetInfo, { NetInfoState } from '@react-native-community/netinfo';
import { useEffect, useState } from 'react';
import {
  AppState,
  DeviceEventEmitter,
  Linking,
  NativeModules,
  Permission,
  PermissionsAndroid,
  Platform,
} from 'react-native';

const LOCAL_NETWORK = 'android.permission.ACCESS_LOCAL_NETWORK' as Permission;
const NOT_SHOWN = 300; // ms: refused sooner than anyone can answer (another permission's question was open)

let current: boolean | null = null; // null: not known yet (taken as on a LAN)
let net = 'network not known yet';
let address = ''; // this phone's on the LAN
let why: string | null = null; // off the LAN: why, as shown to the user
let logged = '';
let turn = 0;
const listeners = new Set<(lan: boolean) => void>();

// On the Wi-Fi, yet the LAN not usable: the user is told (LanNotice.tsx). denied: this app not allowed on it; bypassed:
// Android uses another network (mobile data); vpn: a VPN takes what goes to the LAN too
export type Trouble = 'denied' | 'bypassed' | 'vpn';
let trouble: Trouble | null = null;
const troubleListeners = new Set<(trouble: Trouble | null) => void>();
function setTrouble(now: Trouble | null) {
  if (now !== trouble) {
    trouble = now;
    troubleListeners.forEach(listener => listener(now));
  }
}

// iOS tells only by refusing a search (bonjour.ts)
let refused = false;
const DENIED_IOS =
  'Local Network is not allowed: allow it in this app’s settings';
export function lanRefused(now: boolean) {
  if (now === refused) {
    return;
  }
  refused = now;
  console.log(
    `[lan] local network ${now ? 'refused by iOS' : 'allowed again'}`,
  );
  setTrouble(now && current ? 'denied' : null);
}

const addressIn = (state: NetInfoState): string => {
  const ip = (state.details as any)?.ipAddress;
  return ip && ip !== '0.0.0.0' ? String(ip) : '';
};

// The network for the logs: "wifi 192.168.1.57/24 5180 MHz" (its name too where the system tells it: Android wants
// the location permission for that, not asked for)
const describe = (type: string, state: NetInfoState): string => {
  const d: any = state.details || {};
  const ip = addressIn(state);
  const bits = String(d.subnet || '')
    .split('.')
    .reduce(
      (n, part) => n + Number(part).toString(2).replace(/0/g, '').length,
      0,
    );
  return [
    type,
    d.ssid && !/unknown/.test(d.ssid) ? `"${d.ssid}"` : '',
    ip + (ip && bits ? `/${bits}` : ''),
    d.frequency > 0 ? `${d.frequency} MHz` : '',
  ]
    .filter(Boolean)
    .join(' ');
};

// Android: the Wi-Fi when it is not the network in use (behind a VPN, or mobile data preferred to it)
async function wifiBehind(): Promise<NetInfoState | null> {
  if (Platform.OS !== 'android') {
    return null;
  }
  try {
    const state = await NetInfo.fetch('wifi');
    return addressIn(state) ? state : null;
  } catch {
    return null;
  }
}

// Android: a VPN taking this app's connections to the LAN (ip: this phone's on it), by the route one of them would
// have (LanRoute.kt; nothing is sent). A VPN that lets the LAN by, or this app, is none
async function vpnTakesLan(ip: string): Promise<boolean> {
  const parts = ip.split('.');
  if (!NativeModules.LanRoute || parts.length !== 4) {
    return false;
  }
  parts[3] = String((Number(parts[3]) % 254) + 1); // another address on the LAN, there or not
  try {
    const route = await NativeModules.LanRoute.to(parts.join('.'));
    return !!route.vpn && route.from !== ip;
  } catch (e: any) {
    console.warn(`[lan] route to the LAN: ${e?.message || e}`);
    return false;
  }
}

let asks = 0; // (3 at most a run: only one not shown is asked again)
let asking: Promise<boolean> | null = null;

// Android 17: whether the user lets this app on the local network, asked once
async function allowed(): Promise<boolean> {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 37) {
    return true;
  }
  if (await PermissionsAndroid.check(LOCAL_NETWORK).catch(() => false)) {
    return true;
  }
  if (asking) {
    return asking;
  }
  if (asks >= 3) {
    return false;
  }
  asks += 1;
  const at = Date.now();
  console.log('[lan] asking for the local network permission');
  asking = PermissionsAndroid.request(LOCAL_NETWORK)
    .then(
      answer => {
        console.log(`[lan] local network permission: ${answer}`);
        return answer;
      },
      e => {
        console.warn(`[lan] local network permission: ${e?.message || e}`);
        return 'not asked';
      },
    )
    .then(answer => {
      asking = null;
      if (answer === PermissionsAndroid.RESULTS.GRANTED) {
        return true;
      }
      if (Date.now() - at < NOT_SHOWN) {
        setTimeout(lanFresh, 2000);
      } else {
        asks = 3; // (answered: not asked again in this run)
      }
      return false;
    });
  return asking;
}

// The Wi-Fi just gone still has its address for a moment, one just there is not used at once: told only when it lasts
const SURE = 5000; // ms
let bypassedAt = 0;
let recheck: ReturnType<typeof setTimeout> | null = null;

async function settle(state: NetInfoState) {
  turn += 1;
  const mine = turn;
  let ip = addressIn(state);
  let on =
    !!state.isConnected && (state.type === 'wifi' || state.type === 'ethernet');
  let text = describe(state.type, state);
  let reason: string | null = null;
  let wrong: Trouble | null = on && refused ? 'denied' : null; // (off the Wi-Fi: nothing wrong)
  if (!on) {
    const wifi = await wifiBehind();
    if (wifi && state.type === 'vpn') {
      on = true;
      ip = addressIn(wifi);
      text = describe('vpn over wifi', wifi);
    } else {
      reason = wifi
        ? `Android uses ${state.type}, not the Wi-Fi (${addressIn(wifi)})`
        : 'Not on Wi-Fi';
      wrong = wifi && state.type === 'cellular' ? 'bypassed' : null;
    }
  }
  if (on && !(await allowed())) {
    on = false;
    wrong = 'denied';
    reason =
      'Nearby devices are not allowed: allow them in this app’s settings';
  }
  if (on && (await vpnTakesLan(ip))) {
    on = false;
    wrong = 'vpn';
    reason = 'A VPN on this phone takes the local network too';
  }
  if (mine !== turn) {
    return; // (changed meanwhile: that one tells)
  }
  net = text;
  address = on ? ip : '';
  why = reason;
  if (recheck) {
    clearTimeout(recheck);
    recheck = null;
  }
  if (wrong !== 'bypassed' && wrong !== 'vpn') {
    bypassedAt = 0;
    setTrouble(wrong);
  } else if (bypassedAt && Date.now() - bypassedAt >= SURE) {
    setTrouble(wrong);
  } else {
    bypassedAt = bypassedAt || Date.now();
    setTrouble(null);
    recheck = setTimeout(lanFresh, SURE);
  }
  const line = `[lan] ${text}: ${on ? 'on the LAN' : `off the LAN: ${reason}`}`;
  if (line !== logged) {
    logged = line;
    console.log(line);
  }
  if (on !== current) {
    current = on;
    listeners.forEach(listener => listener(on));
  }
}

NetInfo.addEventListener(state => {
  settle(state);
});
// (a VPN up or down over the same Wi-Fi: no change for NetInfo)
DeviceEventEmitter.addListener('LanRouteChanged', () => {
  lanFresh();
});
// (the permission may have been given in Android's settings; the Wi-Fi changed while the app slept)
AppState.addEventListener('change', state => {
  if (state === 'active') {
    lanFresh();
  }
});

// As known now: false only when known to be off any LAN
export const lanNow = (): boolean => current !== false;

// The network in use, for the logs ("wifi 192.168.1.57"), and why the LAN is not (null: it is)
export const netNow = (): string => net;
export const lanAddress = (): string => address;
export const offLan = (): string | null => why || (refused ? DENIED_IOS : null);

// Asked afresh (reach: before choosing the addresses to try)
export async function lanFresh(): Promise<boolean> {
  try {
    await settle(await NetInfo.fetch());
  } catch {
    // as it was
  }
  return lanNow();
}

// true once known to be on a LAN and allowed on it: a scan started before is refused, and not started again
export function useLan(): boolean {
  const [lan, setLan] = useState(current === true);
  useEffect(() => {
    listeners.add(setLan);
    setLan(current === true); // (known meanwhile)
    return () => {
      listeners.delete(setLan);
    };
  }, []);
  return lan;
}

export function useLanTrouble(): Trouble | null {
  const [now, setNow] = useState(trouble);
  useEffect(() => {
    troubleListeners.add(setNow);
    setNow(trouble); // (known meanwhile)
    return () => {
      troubleListeners.delete(setNow);
    };
  }, []);
  return now;
}

// Allow (or Enable) pressed (LanNotice.tsx): the permission asked for again. True: the system asks no more, only its settings can
// give it (the user told where there first: they open on the app's page, not on the permission)
export async function mendLan(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }
  if (trouble === 'vpn') {
    await Linking.sendIntent('android.settings.VPN_SETTINGS').catch(() =>
      Linking.openSettings(),
    );
    return false;
  }
  if (trouble === 'bypassed') {
    await Linking.sendIntent('android.settings.WIFI_SETTINGS').catch(() =>
      Linking.openSettings(),
    );
    return false;
  }
  const answer = await PermissionsAndroid.request(LOCAL_NETWORK).catch(
    () => PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN,
  );
  console.log(`[lan] local network permission: ${answer}`);
  if (answer === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) {
    return true;
  }
  await lanFresh();
  return false;
}
