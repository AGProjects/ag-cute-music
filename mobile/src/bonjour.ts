// The Bonjour searches (discovery.ts: libraries, follow.ts: players, sonos.ts: rooms), told in the log: on which
// network each looks, what it finds, and that it found nothing; one that fails to start is started again.
//   [follow] Bonjour: searching _agcuteplayer._tcp on wifi 192.168.1.57/24 5180 MHz
//   [follow] no players found on the LAN: _agcuteplayer._tcp searched for 10 s on wifi 192.168.1.57/24 5180 MHz
// (again each minute while there are none: the log may be opened long after the app)

import { AppState, Platform } from 'react-native';
import Zeroconf, { Service } from 'react-native-zeroconf';

import { lanRefused, netNow, offLan } from './network';

const LOOKED = 10000; // ms after which what was found is told
const NOBODY = 60000; // ms between two times told that there is no player
const AGAIN = 10000; // ms before a search that failed is started again

type Search = {
  tag: string;
  type: string;
  what: string; // what it looks for: players, libraries, Sonos rooms
  own?: () => string; // in the name of this phone's own service, seen by itself when multicast works
  since: number;
  started: boolean;
  error: string;
  names: Set<string>;
  start: () => void;
};
const searches = new Set<Search>();

// iOS: the local network refused to this app; looked at again when it comes back (allowed in the settings meanwhile)
const POLICY_DENIED = -65570;
let denied = false;
AppState.addEventListener('change', state => {
  if (state === 'active' && denied) {
    searches.forEach(s => s.start());
  }
});

// a service as Bonjour gave it, for the log
export const described = (service: Service) => {
  const txt: Record<string, any> = service.txt || {};
  return `"${service.name}" host ${service.host || '-'} ipv4 [${(
    service.ipv4 || []
  ).join(', ')}] ipv6 [${(service.ipv6 || []).join(', ')}] port ${
    service.port || '-'
  } txt ${JSON.stringify(txt)}`;
};

const others = (s: Search) => {
  const own = s.own?.();
  return [...s.names].filter(name => !own || !name.includes(own));
};

function tell(s: Search) {
  const found = others(s);
  const what = found.length
    ? `${s.what} found on the LAN: ${found.join(', ')}`
    : `no ${s.what} found on the LAN`;
  const self = !s.own
    ? ''
    : s.names.size > found.length
    ? ' (this phone sees its own announcement)'
    : " (not even this phone's own announcement seen)";
  const state = s.error
    ? `, failed: ${s.error}`
    : s.started
    ? ''
    : ', the system has not started it';
  console.log(
    `[${s.tag}] ${what}: _${s.type}._tcp searched for ${Math.round(
      (Date.now() - s.since) / 1000,
    )} s on ${netNow()}${self}${state}`,
  );
}

// Searches for _<type>._tcp; the function returned stops it. The caller listens to 'resolved' and 'remove' itself.
export function search(
  zeroconf: Zeroconf,
  tag: string,
  type: string,
  what: string,
  own?: () => string,
): () => void {
  let looked: ReturnType<typeof setTimeout> | undefined;
  let again: ReturnType<typeof setTimeout> | undefined;
  const s: Search = {
    tag,
    type,
    what,
    own,
    since: 0,
    started: false,
    error: '',
    names: new Set(),
    start: () => {
      clearTimeout(looked);
      clearTimeout(again);
      s.since = Date.now();
      s.started = false;
      s.error = '';
      s.names.clear();
      console.log(`[${tag}] Bonjour: searching _${type}._tcp on ${netNow()}`);
      const look = () => {
        tell(s);
        if (own && !others(s).length) {
          looked = setTimeout(look, NOBODY);
        }
      };
      looked = setTimeout(look, LOOKED);
      zeroconf.scan({ type, protocol: 'tcp', domain: 'local.' } as any);
    },
  };
  zeroconf.on('start', () => {
    s.started = true;
  });
  zeroconf.on('found', (name: string) => {
    s.names.add(name);
    if (denied) {
      denied = false;
      lanRefused(false);
    }
    console.log(`[${tag}] Bonjour: found "${name}", resolving`);
  });
  zeroconf.on('remove', (name: string) => {
    s.names.delete(name);
  });
  zeroconf.on('error', (e: any) => {
    const text = String(e?.message || e);
    console.warn(`[${tag}] Bonjour: _${type}._tcp: ${text}`);
    if (Platform.OS === 'ios' && e?.code === POLICY_DENIED) {
      denied = true;
      lanRefused(true);
    }
    if (!e?.serviceName && !s.started) {
      // the search itself, not one service: started again
      s.error = text;
      clearTimeout(again);
      again = setTimeout(s.start, AGAIN);
    }
  });
  searches.add(s);
  s.start();
  return () => {
    clearTimeout(looked);
    clearTimeout(again);
    searches.delete(s);
    zeroconf.stop();
    zeroconf.removeDeviceListeners();
  };
}

// Where the searches are, in the log (Players..., Devices opened); those with nothing found started again
export function tellSearches() {
  if (!searches.size) {
    console.log(
      `[lan] no players found on the LAN: not searching, ${
        offLan() || 'no search running'
      } (${netNow()})`,
    );
  }
  for (const s of searches) {
    tell(s);
    if (!others(s).length && Date.now() - s.since > LOOKED) {
      s.start();
    }
  }
}
