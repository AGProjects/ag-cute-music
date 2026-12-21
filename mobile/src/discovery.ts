// The libraries AG CuteMusic shares on the LAN, found by Bonjour (_agcutemusic._tcp, cutemusic/sharing.py).

import { useEffect, useState } from 'react';
import Zeroconf, { Service } from 'react-native-zeroconf';

import { described, search } from './bonjour';
import { SERVICE_TYPE, info } from './protocol';

export type Found = {
  key: string;
  id: string;
  name: string;
  address: string;
  version?: string;
};

// The libraries found, by id: their addresses, for what is not a view (server.ts: songs sent by another player)
const addresses = new Map<string, Found>();
export const foundLibrary = (id: string) => addresses.get(id);
export const foundLibraries = () => [...addresses.values()];

// Every address announced, IPv4 first (link-local IPv6 last): a computer has some the phone cannot reach (a
// container's bridge, a VPN), and an older AG CuteMusic announces them all
function candidates(service: Service): string[] {
  if (!service.port) {
    return [];
  }
  const ipv6 = [...(service.ipv6 || [])].sort(
    (a, b) =>
      Number(a.toLowerCase().startsWith('fe80')) -
      Number(b.toLowerCase().startsWith('fe80')),
  );
  return [...(service.ipv4 || []), ...ipv6.map(a => `[${a}]`)].map(
    host => `http://${host}:${service.port}`,
  );
}

// The first address that answers /info, tried in order, each for a moment
async function reachable(service: Service): Promise<string | null> {
  for (const where of candidates(service)) {
    try {
      await info(where, 2000);
      return where;
    } catch (e: any) {
      console.log(`[discovery] ${service.name}: ${where}: ${e?.message || e}`);
    }
  }
  return null;
}

// lan: on a LAN now (network.ts); off it (mobile data alone), no scan and nothing found
export function useDiscovery(lan = true): {
  found: Found[];
  error: string | null;
} {
  const [found, setFound] = useState<Record<string, Found>>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!lan) {
      addresses.clear();
      setFound({});
      setError(null);
      return;
    }
    let zeroconf: Zeroconf;
    try {
      zeroconf = new Zeroconf();
    } catch (e: any) {
      setError(String(e?.message || e));
      return;
    }
    let live = true;
    zeroconf.on('resolved', async service => {
      console.log(`[discovery] Bonjour: resolved ${described(service)}`);
      const where = await reachable(service);
      if (!live) {
        return;
      }
      if (!where) {
        console.warn(
          `[discovery] ${service.name}: found, but not reached at any of its addresses`,
        );
        return;
      }
      console.log(`[discovery] ${service.name}: reached at ${where}`);
      const txt = service.txt || {};
      // announced as "<name> (<id>)": the name alone shown
      const name = txt.name || service.name.replace(/\s*\([0-9a-f]+\)$/i, '');
      const entry: Found = {
        key: service.name,
        id: txt.id || service.name,
        name,
        address: where,
        version: txt.version,
      };
      addresses.set(entry.id, entry);
      setFound(previous => ({ ...previous, [service.name]: entry }));
    });
    zeroconf.on('remove', name => {
      console.log(`[discovery] Bonjour: lost "${name}"`);
      for (const [id, entry] of addresses) {
        if (entry.key === name) {
          addresses.delete(id);
        }
      }
      setFound(previous => {
        const rest = { ...previous };
        delete rest[name];
        return rest;
      });
    });
    zeroconf.on('error', e => setError(String(e?.message || e)));
    const stop = search(zeroconf, 'discovery', SERVICE_TYPE, 'libraries');
    return () => {
      live = false;
      stop();
    };
  }, [lan]);
  return {
    found: Object.values(found).sort((a, b) => a.name.localeCompare(b.name)),
    error,
  };
}
