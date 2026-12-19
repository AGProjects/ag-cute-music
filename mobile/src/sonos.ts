// Sonos rooms as outputs, the phone their remote (doc/sonos.md; the desktop's is cutemusic/sonos.py).
//
// A room chosen (the Devices sheet's Sonos section) is given this phone's queue from the song playing on: the
// room's own queue replaced by it (AddURIToQueue, a URL a song) and played there (x-rincon-queue:). The room goes
// on by itself, gapless, whatever the phone does: asleep, in the background, away. The phone is its remote: play,
// pause, seek, next and previous (a jump in the room's queue), the queue's edits (the songs after the one playing
// replaced there), volume and mute (the Amp's knob; on Android the volume keys too: AudioOutput.kt remoteVolume).
//
// Each song is fetched by the room from where it is: a library on the LAN (the NAS, a desktop) from that library,
// with this phone's client id (its access as the phone's); the phone's own songs from the phone's player service
// (server.ts, /queue/<id>/file: while the phone is there). The iOS Music app's songs have no file: left out.
//
// While a room plays, the phone's own player (react-native-track-player) holds the queue, paused and silent: its
// queue is what the room is given, and the song the room plays is made its active one, so the views, the history
// and the lock screen show it. now.ts shows the room's playing state and position.
//
// The room is looked at every POLL ms while playing (LOOK_FAST while waiting for it to do what was asked): its
// transport state, the song of its queue it plays, its position (whole seconds: carried on here, set again when
// the second changes), its volume now and then. The room chosen and its queue are kept between runs: the phone
// started again finds the room still playing them and goes on as its remote.

import { useEffect, useState } from 'react';
import {
  Alert,
  DeviceEventEmitter,
  NativeModules,
  Platform,
} from 'react-native';
import Zeroconf, { Service } from 'react-native-zeroconf';
import TrackPlayer, { Event, State } from 'react-native-track-player';

import { settings } from './settings';
import { gain, roomLevel } from './curve';
import { ui } from './log';
import { drivenBy, refOf } from './follow';
import { deviceName } from './protocol';

// Where a log line happens, to tell the network's part when something gets stuck: this phone, the room and the
// player it goes through -- "AG phone -> Sonos Bedroom (192.168.1.170)"
const where = () =>
  `${deviceName()} -> Sonos ${room || '-'}${address ? ` (${address})` : ''}`;
import type { QueuedTrack } from './player';

export const PREFIX = 'Sonos: ';
export const roomOf = (name: string | null | undefined) =>
  name && name.startsWith(PREFIX) && name.length > PREFIX.length
    ? name.slice(PREFIX.length)
    : null;

const POLL = 500;
const LOOK_FAST = 200;
const VOLUME_LOOK = 4; // every so many looks: the room's volume (changed in the Sonos app) and whether it is ours
const ADD = 5; // songs added to the room's queue at a time
const MAX = 300; // songs a room is given at most
const KEPT = 'sonos/session';
const RESTORE = 4000; // ms the players are looked for before the kept room is taken up again

const SERVICES: Record<string, [string, string]> = {
  AVTransport: [
    '/MediaRenderer/AVTransport/Control',
    'urn:schemas-upnp-org:service:AVTransport:1',
  ],
  RenderingControl: [
    '/MediaRenderer/RenderingControl/Control',
    'urn:schemas-upnp-org:service:RenderingControl:1',
  ],
  GroupRenderingControl: [
    '/MediaRenderer/GroupRenderingControl/Control',
    'urn:schemas-upnp-org:service:GroupRenderingControl:1',
  ],
  ContentDirectory: [
    '/MediaServer/ContentDirectory/Control',
    'urn:schemas-upnp-org:service:ContentDirectory:1',
  ],
  ZoneGroupTopology: [
    '/ZoneGroupTopology/Control',
    'urn:schemas-upnp-org:service:ZoneGroupTopology:1',
  ],
};

const UPNP_ERRORS: Record<string, string> = {
  '701': 'transition not available',
  '711': 'illegal seek target',
  '714': 'format not supported',
  '716': 'file not found',
  '800': "not the group's coordinator",
};

class SonosError extends Error {
  unreachable: boolean;
  constructor(message: string, unreachable = false) {
    super(message);
    this.unreachable = unreachable;
  }
}

// SOAP

const escapeXml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const unescapeXml = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

export async function soap(
  address: string,
  service: string,
  action: string,
  args: [string, string | number][] = [],
  timeout = 5000,
): Promise<Record<string, string>> {
  const [path, urn] = SERVICES[service];
  const body = args
    .map(([key, value]) => `<${key}>${escapeXml(String(value))}</${key}>`)
    .join('');
  const envelope =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    `<u:${action} xmlns:u="${urn}">${body}</u:${action}></s:Body></s:Envelope>`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const began = Date.now();
  let text: string;
  let status: number;
  try {
    const response = await fetch(`http://${address}:1400${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${urn}#${action}"`,
      },
      body: envelope,
      signal: controller.signal,
    });
    status = response.status;
    text = await response.text();
  } catch (e: any) {
    throw new SonosError(
      `${action}: ${address} not reachable after ${Date.now() - began} ms (${
        e?.message || e
      })`,
      true,
    );
  } finally {
    clearTimeout(timer);
  }
  if (Date.now() - began > 2000) {
    console.warn(
      `[sonos] ${deviceName()} -> ${address}: ${action} slow, ${
        Date.now() - began
      } ms`,
    );
  }
  if (status >= 300) {
    const code = text.match(/<errorCode>(\d+)<\/errorCode>/)?.[1] || status;
    throw new SonosError(
      `${action}: ${UPNP_ERRORS[String(code)] || 'error'} (${code})`,
    );
  }
  const inner =
    text.match(
      new RegExp(`<u:${action}Response[^>]*>([\\s\\S]*)</u:${action}Response>`),
    )?.[1] || '';
  const result: Record<string, string> = {};
  for (const m of inner.matchAll(/<(\w+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
    result[m[1]] = unescapeXml(m[2]);
  }
  return result;
}

export const seconds = (text: string | undefined) => {
  const parts = (text || '').split(':').map(Number);
  if (parts.some(Number.isNaN)) {
    return 0;
  }
  return parts.reduce((total, part) => total * 60 + part, 0);
};
export const clock = (s: number) => {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(
    2,
    '0',
  )}:${String(t % 60).padStart(2, '0')}`;
};

// The rooms: Bonjour (_sonos._tcp) finds a player, its topology tells all the rooms

export type Room = {
  name: string;
  address: string;
  coordinator: string; // the group's coordinator's address: the one played through
  uuid: string; // the coordinator's id (its queue)
  group: string[];
};

let rooms: Record<string, Room> = {};
const roomListeners = new Set<() => void>();
let zeroconf: Zeroconf | null = null;
let looking: Promise<void> | null = null;

const attributes = (text: string) =>
  Object.fromEntries(
    [...text.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], unescapeXml(m[2])]),
  );

async function topology(address: string): Promise<Record<string, Room>> {
  const state =
    (await soap(address, 'ZoneGroupTopology', 'GetZoneGroupState'))
      .ZoneGroupState || '';
  const found: Record<string, Room> = {};
  for (const group of state.matchAll(
    /<ZoneGroup\b([^>]*)>([\s\S]*?)<\/ZoneGroup>/g,
  )) {
    const coordinator = attributes(group[1]).Coordinator;
    const members = [...group[2].matchAll(/<ZoneGroupMember\b([^>]*?)\/?>/g)]
      .map(m => attributes(m[1]))
      .filter(m => m.Invisible !== '1' && m.IsZoneBridge !== '1')
      .map(m => ({
        name: m.ZoneName || '',
        uuid: m.UUID,
        address: (m.Location || '').match(/^https?:\/\/([^:/]+)/)?.[1] || '',
      }));
    const head = members.find(m => m.uuid === coordinator);
    if (!head) {
      continue;
    }
    const names = members.map(m => m.name).sort();
    for (const m of members) {
      if (m.name && m.address) {
        found[m.name] = {
          name: m.name,
          address: m.address,
          coordinator: head.address,
          uuid: head.uuid,
          group: names,
        };
      }
    }
  }
  return found;
}

function look(address: string) {
  if (looking) {
    return looking;
  }
  looking = topology(address)
    .then(found => {
      const before = Object.keys(rooms).sort().join(', ');
      rooms = found;
      const now = Object.keys(found).sort().join(', ');
      if (now !== before) {
        console.log(`[sonos] rooms: ${now || 'none'}`);
      }
      roomListeners.forEach(listener => listener());
    })
    .catch(e => console.warn(`[sonos] ${address}: ${e?.message || e}`))
    .finally(() => (looking = null));
  return looking;
}

let lastSeen: string | null = null; // a player's address, to look at the rooms again

export const sonosRooms = () => rooms;

// [the room played through, its rooms (it first)] of found: a group once, not each of its rooms with the others; a
// room on its own a group of one (cutemusic/sonos.py groups)
export function roomGroups(found: Record<string, Room>): [string, string[]][] {
  const by = new Map<string, string[]>();
  for (const [name, r] of Object.entries(found)) {
    by.set(r.uuid, [...(by.get(r.uuid) || []), name]);
  }
  return [...by.values()]
    .map(names => {
      const head =
        names.find(n => found[n].address === found[n].coordinator) ||
        [...names].sort()[0];
      return [
        head,
        [
          head,
          ...names.filter(n => n !== head).sort((a, b) => a.localeCompare(b)),
        ],
      ] as [string, string[]];
    })
    .sort((a, b) => a[0].localeCompare(b[0]));
}

// The rooms as last found, looked at again (their groups change) when asked for the list
export async function freshRooms(): Promise<Record<string, Room>> {
  if (lastSeen) {
    await Promise.race([
      look(lastSeen),
      new Promise<void>(resolve => setTimeout(() => resolve(), 1500)),
    ]);
  }
  return rooms;
}

export function useSonosRooms(): Record<string, Room> {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick(t => t + 1);
    roomListeners.add(listener);
    return () => {
      roomListeners.delete(listener);
    };
  }, []);
  return rooms;
}

// An output's name as shown: a Sonos room with all those of its group ("Sonos: Deck + Bedroom + Play Room", the one
// played through first), as last found; any other output's as it is (cutemusic/sonos.py label)
export function outputLabel(output: string): string {
  const room = roomOf(output);
  const members =
    room && roomGroups(rooms).find(([, names]) => names.includes(room))?.[1];
  return members ? PREFIX + members.join(' + ') : output;
}

const LOOK_AGAIN = 30000; // ms: the groups looked at again while one is named

export function useOutputLabel(output: string | null): string | null {
  useSonosRooms();
  const isRoom = !!roomOf(output);
  useEffect(() => {
    if (!isRoom) {
      return;
    }
    freshRooms();
    const timer = setInterval(freshRooms, LOOK_AGAIN);
    return () => clearInterval(timer);
  }, [isRoom, output]);
  return output && outputLabel(output);
}

// member (a room) made to play with coordinator's group (on: in sync, what that group plays), or on its own again
// (off). Done on the room itself, whoever drives the group (this phone, a desktop); the rooms looked at again.
export async function groupRoom(
  member: string,
  coordinator: string,
  on: boolean,
) {
  ui('sonos group', `${member} ${on ? 'with' : 'without'} ${coordinator}`);
  const found = await freshRooms();
  const m = found[member];
  const c = found[coordinator];
  if (!m || (on && !c)) {
    throw new SonosError(`room ${!m ? member : coordinator} not found`);
  }
  if (on) {
    await soap(m.address, 'AVTransport', 'SetAVTransportURI', [
      ['InstanceID', 0],
      ['CurrentURI', `x-rincon:${c.uuid}`],
      ['CurrentURIMetaData', ''],
    ]);
  } else {
    await soap(m.address, 'AVTransport', 'BecomeCoordinatorOfStandaloneGroup', [
      ['InstanceID', 0],
    ]);
  }
  console.log(
    `[sonos] ${member} ${
      on ? `plays with ${coordinator}` : 'plays on its own'
    } now`,
  );
  await new Promise<void>(resolve => setTimeout(() => resolve(), 500));
  if (lastSeen) {
    await look(lastSeen);
  }
}

// Every room made to play with coordinator's group (on: everywhere), or every room of it on its own again (off)
export async function groupAll(coordinator: string, on: boolean) {
  ui('sonos all rooms', `${on ? 'with' : 'without'} ${coordinator}`);
  const found = await freshRooms();
  const head = found[coordinator];
  if (!head) {
    throw new SonosError(`room ${coordinator} not found`);
  }
  for (const [name, r] of Object.entries(found)) {
    if (name === coordinator) {
      continue;
    }
    if (on && r.uuid !== head.uuid) {
      await soap(r.address, 'AVTransport', 'SetAVTransportURI', [
        ['InstanceID', 0],
        ['CurrentURI', `x-rincon:${head.uuid}`],
        ['CurrentURIMetaData', ''],
      ]);
    } else if (!on && r.uuid === head.uuid) {
      await soap(
        r.address,
        'AVTransport',
        'BecomeCoordinatorOfStandaloneGroup',
        [['InstanceID', 0]],
      );
    }
  }
  console.log(
    `[sonos] ${
      on
        ? `every room plays with ${coordinator}`
        : `${coordinator} plays on its own`
    } now`,
  );
  await new Promise<void>(resolve => setTimeout(() => resolve(), 500));
  if (lastSeen) {
    await look(lastSeen);
  }
}

// Two rooms that are one, or play in one group
export const sameRoom = (
  a: string | null | undefined,
  b: string | null | undefined,
) => !!a && !!b && (a === b || !!rooms[a]?.group.includes(b));

// All the rooms are one group
export const everywhere = (found: Record<string, Room>) =>
  Object.keys(found).length > 1 &&
  new Set(Object.values(found).map(r => r.uuid)).size === 1;

// A room's own volume (in a group too: one room louder than the others), not its group's (cutemusic/sonos.py)

const ownVolumes = new Map<string, number>(); // room: its volume as last read or set here
const ownWanted = new Map<string, number>(); // room: the volume to set, not sent yet
let ownSending = false;

export const knownRoomVolume = (name: string) => ownVolumes.get(name) ?? null;

// A room's own volume (0..100), read from the room
export async function readRoomVolume(name: string): Promise<number> {
  const r = rooms[name] || (await freshRooms())[name];
  if (!r) {
    throw new SonosError(`room ${name} not found`);
  }
  const text = (
    await soap(r.address, 'RenderingControl', 'GetVolume', [
      ['InstanceID', 0],
      ['Channel', 'Master'],
    ])
  ).CurrentVolume;
  const value = parseInt(text, 10);
  if (isNaN(value)) {
    throw new SonosError(`${name}: a volume not understood (${text})`);
  }
  if (!ownWanted.has(name)) {
    ownVolumes.set(name, Math.max(0, Math.min(100, value))); // (one asked for here, on its way: not taken back)
  }
  return Math.max(0, Math.min(100, value));
}

// A room's own volume set (0..100): coalesced, the last one asked for per room sent (a slider dragged is one call
// at a time, not a backlog)
export function setRoomVolume(name: string, value: number) {
  value = Math.max(0, Math.min(100, Math.round(value)));
  ownVolumes.set(name, value);
  ownWanted.set(name, value);
  if (ownSending) {
    return;
  }
  ownSending = true;
  (async () => {
    while (ownWanted.size) {
      const [room, level] = ownWanted.entries().next().value as [
        string,
        number,
      ];
      try {
        const r = rooms[room];
        if (!r) {
          throw new SonosError('not found');
        }
        await soap(r.address, 'RenderingControl', 'SetVolume', [
          ['InstanceID', 0],
          ['Channel', 'Master'],
          ['DesiredVolume', level],
        ]);
        console.log(`[sonos] ${room}: its own volume ${level}`);
      } catch (e: any) {
        console.log(`[sonos] ${room}: volume ${level}: ${e?.message || e}`);
      }
      if (ownWanted.get(room) === level) {
        ownWanted.delete(room); // (not changed again meanwhile: done)
      }
    }
    ownSending = false;
  })();
}

// The session: the room played on now, and what it was given

export type Entry = {
  id: string; // the phone's queue item's id
  url: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  cover?: string;
  kind: string;
  rel?: string; // its path in its library: the song the room plays known by it (its URL's path= or /file/)
};

let room: string | null = null;
let address: string | null = null;
let uuid: string | null = null;
let groupSize = 1;
let entries: Entry[] = []; // the room's queue as it is to be: entry i its track i + 1
let added = 0;
let index = -1;
let loaded = false;
let played = false;
let anchor = { pos: 0, at: Date.now(), playing: false };
let expect: { state: string; until: number } | null = null;
let lastRel: { pos: number; at: number } | null = null;
let duration = 0;
let roomVolume: number | null = null;
let volumeSent = 0;
let roomMuted: boolean | null = null;
let said = '';
let looks = 0;
const listeners = new Set<() => void>();
const volumeListeners = new Set<(volume: number) => void>();
const notify = () => listeners.forEach(listener => listener());

export const sonosRoom = () => room;
export const sonosPlaying = () => !!room && anchor.playing;
export const sonosStatus = () => said;
export const sonosDuration = () => duration;
export function sonosPosition() {
  return anchor.pos + (anchor.playing ? (Date.now() - anchor.at) / 1000 : 0);
}
export const sonosVolume = () => roomVolume;

export function useSonos(): {
  room: string | null;
  playing: boolean;
  status: string;
} {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick(t => t + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return { room, playing: sonosPlaying(), status: said };
}

export function onSonosVolume(listener: (volume: number) => void) {
  volumeListeners.add(listener);
  return () => {
    volumeListeners.delete(listener);
  };
}

function setAnchor(playing: boolean, pos?: number) {
  const before = anchor.playing;
  anchor = { pos: pos ?? sonosPosition(), at: Date.now(), playing };
  if (before !== playing) {
    notify();
  }
}

function say(text: string) {
  if (text !== said) {
    said = text;
    notify();
  }
}

// The commands, one at a time (a chain); seek, the upcoming songs, volume and mute coalesced: the last asked for
let chain: Promise<void> = Promise.resolve();
let busy = 0;
const wanted: {
  seek?: number;
  upcoming?: Entry[];
  volume?: number;
  mute?: boolean;
} = {};
let wantedQueued = false;

function run(what: string, job: () => Promise<void>) {
  busy += 1;
  chain = chain
    .then(job)
    .catch((e: any) => failed(what, e))
    .finally(() => {
      busy -= 1;
    });
  return chain;
}

function want(key: keyof typeof wanted, value: any) {
  (wanted as any)[key] = value;
  if (!wantedQueued) {
    wantedQueued = true;
    run('wanted', doWanted);
  }
}

function failed(what: string, e: any) {
  console.warn(`[sonos] ${where()}: ${what}: ${e?.message || e}`);
  expect = null;
  if (e instanceof SonosError && e.unreachable) {
    if (loaded) {
      loaded = false;
      setAnchor(false);
    }
    say(`${room}: not reachable`);
  } else if (what === 'play') {
    loaded = false;
    setAnchor(false);
    say(`${room}: ${e?.message || e}`);
  }
}

async function find(): Promise<string> {
  let found = room ? rooms[room] : undefined;
  if (!found && lastSeen) {
    await look(lastSeen);
    found = room ? rooms[room] : undefined;
  }
  if (!found) {
    throw new SonosError(`room ${room} not found`, true);
  }
  groupSize = found.group.length; // (rooms added to its group, or taken out: its group's volume then)
  if (found.coordinator !== address) {
    if (address) {
      loaded = false; // (another coordinator: another queue)
    }
    address = found.coordinator;
    uuid = found.uuid;
    groupSize = found.group.length;
    console.log(
      `[sonos] ${room} via ${address}${
        groupSize > 1 ? ` (a group of ${groupSize})` : ''
      }`,
    );
    await reportVolume(true).catch(() => {});
  }
  return address!;
}

function didl(entry: Entry) {
  const art = entry.cover
    ? // (who gave it: for the others, should this phone be gone: rooms.ts)
      `<upnp:albumArtURI>${escapeXml(
        `${entry.cover.split('#')[0]}#cutemusic=${encodeURIComponent(
          deviceName(),
        )}`,
      )}</upnp:albumArtURI>`
    : '';
  return (
    '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
    'xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">' +
    '<item id="-1" parentID="-1" restricted="true">' +
    `<dc:title>${escapeXml(
      entry.title || '',
    )}</dc:title><dc:creator>${escapeXml(
      entry.artist || '',
    )}</dc:creator><upnp:album>${escapeXml(
      entry.album || '',
    )}</upnp:album>${art}` +
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    `<res protocolInfo="http-get:*:${entry.kind}:*" duration="${clock(
      entry.duration || 0,
    )}">${escapeXml(entry.url)}</res></item></DIDL-Lite>`
  );
}

async function fill(count: number) {
  while (count > 0 && added < entries.length) {
    const entry = entries[added];
    try {
      await soap(
        address!,
        'AVTransport',
        'AddURIToQueue',
        [
          ['InstanceID', 0],
          ['EnqueuedURI', entry.url],
          ['EnqueuedURIMetaData', didl(entry)],
          ['DesiredFirstTrackNumberEnqueued', added + 1],
          ['EnqueueAsNext', 0],
        ],
        10000,
      );
    } catch (e: any) {
      if (e instanceof SonosError && e.unreachable) {
        throw e;
      }
      console.warn(`[sonos] ${entry.title}: ${e?.message || e}: left out`);
      entries.splice(added, 1);
      continue;
    }
    added += 1;
    count -= 1;
  }
}

// What the room plays now that no CuteMusic gave it (Spotify, a radio, the TV), by name; '': nothing
let sure = false; // (it may be replaced)
async function otherOn(at: string): Promise<string> {
  const zero: [string, number][] = [['InstanceID', 0]];
  const { CurrentTransportState } = await soap(
    at,
    'AVTransport',
    'GetTransportInfo',
    zero,
  );
  if (CurrentTransportState !== 'PLAYING') {
    return '';
  }
  let uri =
    (await soap(at, 'AVTransport', 'GetMediaInfo', zero)).CurrentURI || '';
  if (uri.startsWith('x-rincon-queue:')) {
    uri =
      (await soap(at, 'AVTransport', 'GetPositionInfo', zero)).TrackURI || '';
    if (!uri || /^https?:/.test(uri)) {
      return '';
    }
  }
  return /spotify/i.test(uri)
    ? 'Spotify'
    : uri.startsWith('x-sonos-htastream')
    ? 'the TV'
    : uri.startsWith('x-rincon-stream')
    ? 'a line in'
    : 'something else';
}

async function load(given: Entry[], start: number | null, paused: boolean) {
  const at0 = await find();
  const ids = given.map(e => e.id);
  const have = entries.map(e => e.id);
  let at: number | null = null;
  if (loaded && have.includes(ids[0])) {
    const i = have.indexOf(ids[0]);
    if (have.slice(i).join('\n') === ids.join('\n')) {
      at = i;
    }
  }
  if (at !== null && at === index && start === null) {
    // the song it plays: only played (or left paused)
    if (!paused && !anchor.playing) {
      expect = { state: 'PLAYING', until: Date.now() + 6000 };
      await soap(at0, 'AVTransport', 'Play', [
        ['InstanceID', 0],
        ['Speed', 1],
      ]);
    }
    return;
  }
  const from = start ?? 0;
  if (at === null && !sure) {
    const other = await otherOn(at0);
    if (other) {
      console.log(`[sonos] ${room} plays ${other}: asked first`);
      loaded = false;
      setAnchor(false);
      say('');
      const on = room;
      Alert.alert('Sonos', `${room} is playing ${other}. Replace it?`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Replace',
          onPress: () => {
            if (room === on) {
              sure = true;
              sync(start, false);
            }
          },
        },
      ]);
      return;
    }
  }
  sure = false;
  if (at === null) {
    say(`Loading on ${room}...`);
    expect = {
      state: paused ? 'STOPPED' : 'PLAYING',
      until: Date.now() + 10000,
    };
    await soap(at0, 'AVTransport', 'RemoveAllTracksFromQueue', [
      ['InstanceID', 0],
    ]);
    entries = given;
    added = 0;
    await fill(1);
    if (!added) {
      throw new Error('it cannot play these songs');
    }
    if (entries[0].id !== ids[0]) {
      await activate(entries[0].id); // (the first one left out: the phone on the one the room plays)
    }
    await soap(at0, 'AVTransport', 'SetAVTransportURI', [
      ['InstanceID', 0],
      ['CurrentURI', `x-rincon-queue:${uuid}#0`],
      ['CurrentURIMetaData', ''],
    ]);
    at = 0;
    console.log(`[sonos] ${room}: its queue made of ${given.length} songs`);
  } else {
    expect = {
      state: paused ? 'PAUSED_PLAYBACK' : 'PLAYING',
      until: Date.now() + 6000,
    };
    while (added <= at) {
      await fill(1);
    }
  }
  loaded = true;
  played = false;
  index = at;
  lastRel = null;
  duration = entries[at]?.duration || 0;
  anchor = { pos: from, at: Date.now(), playing: false };
  notify();
  await soap(at0, 'AVTransport', 'Seek', [
    ['InstanceID', 0],
    ['Unit', 'TRACK_NR'],
    ['Target', at + 1],
  ]);
  if (from > 0.5) {
    try {
      await soap(at0, 'AVTransport', 'Seek', [
        ['InstanceID', 0],
        ['Unit', 'REL_TIME'],
        ['Target', clock(from)],
      ]);
    } catch {
      await soap(at0, 'AVTransport', 'Play', [
        ['InstanceID', 0],
        ['Speed', 1],
      ]);
      await new Promise<void>(resolve => setTimeout(() => resolve(), 500));
      await soap(at0, 'AVTransport', 'Seek', [
        ['InstanceID', 0],
        ['Unit', 'REL_TIME'],
        ['Target', clock(from)],
      ]);
      if (paused) {
        await soap(at0, 'AVTransport', 'Pause', [['InstanceID', 0]]);
      }
    }
  }
  if (!paused) {
    await soap(at0, 'AVTransport', 'Play', [
      ['InstanceID', 0],
      ['Speed', 1],
    ]);
  } else {
    expect = null;
    say('');
  }
  keep();
  console.log(
    `[sonos] ${room}: song ${at + 1}, ${entries[at]?.title}${
      from > 0.5 ? ` from ${from.toFixed(1)} s` : ''
    }${paused ? ' (paused)' : ''}`,
  );
  logPlaying(at0, entries[at]);
}

async function upcoming(given: Entry[]) {
  const have = entries.slice(index + 1).map(e => e.id);
  const ids = given.map(e => e.id);
  if (have.join('\n') === ids.join('\n')) {
    return;
  }
  let same = 0;
  while (same < Math.min(have.length, ids.length) && have[same] === ids[same]) {
    same += 1;
  }
  const first = index + 1 + same;
  if (added > first) {
    await soap(address!, 'AVTransport', 'RemoveTrackRangeFromQueue', [
      ['InstanceID', 0],
      ['UpdateID', 0],
      ['StartingIndex', first + 1],
      ['NumberOfTracks', added - first],
    ]);
    added = first;
  }
  entries = [...entries.slice(0, first), ...given.slice(same)];
  keep();
  console.log(
    `[sonos] ${room}: ${given.length} songs next (${
      given.length - same
    } changed)`,
  );
}

async function doWanted() {
  wantedQueued = false;
  const w = { ...wanted };
  for (const key of Object.keys(wanted)) {
    delete (wanted as any)[key];
  }
  if (!room) {
    return;
  }
  const at = await find();
  if (w.upcoming && loaded) {
    await upcoming(w.upcoming);
  }
  if (w.seek !== undefined && loaded) {
    if (anchor.playing) {
      expect = { state: 'PLAYING', until: Date.now() + 4000 };
      setAnchor(false);
    }
    lastRel = null;
    await soap(at, 'AVTransport', 'Seek', [
      ['InstanceID', 0],
      ['Unit', 'REL_TIME'],
      ['Target', clock(w.seek)],
    ]);
  }
  if (w.volume !== undefined && w.volume !== roomVolume) {
    roomVolume = w.volume;
    volumeSent = Date.now();
    if (groupSize > 1) {
      await soap(at, 'GroupRenderingControl', 'SetGroupVolume', [
        ['InstanceID', 0],
        ['DesiredVolume', w.volume],
      ]);
    } else {
      await soap(at, 'RenderingControl', 'SetVolume', [
        ['InstanceID', 0],
        ['Channel', 'Master'],
        ['DesiredVolume', w.volume],
      ]);
    }
  }
  if (w.mute !== undefined && w.mute !== roomMuted) {
    roomMuted = w.mute;
    if (groupSize > 1) {
      await soap(at, 'GroupRenderingControl', 'SetGroupMute', [
        ['InstanceID', 0],
        ['DesiredMute', w.mute ? 1 : 0],
      ]);
    } else {
      await soap(at, 'RenderingControl', 'SetMute', [
        ['InstanceID', 0],
        ['Channel', 'Master'],
        ['DesiredMute', w.mute ? 1 : 0],
      ]);
    }
  }
}

async function reportVolume(force = false) {
  if (
    !force &&
    (Date.now() - volumeSent < 3000 || wanted.volume !== undefined)
  ) {
    return; // (ours still on its way: the room's would take the knob back)
  }
  const value = Number(
    groupSize > 1
      ? (
          await soap(address!, 'GroupRenderingControl', 'GetGroupVolume', [
            ['InstanceID', 0],
          ])
        ).CurrentVolume
      : (
          await soap(address!, 'RenderingControl', 'GetVolume', [
            ['InstanceID', 0],
            ['Channel', 'Master'],
          ])
        ).CurrentVolume,
  );
  if (Number.isNaN(value)) {
    return;
  }
  if (force || value !== roomVolume) {
    roomVolume = value;
    volumeListeners.forEach(listener => listener(value));
    NativeModules.AudioOutput?.remoteVolume?.(value);
  }
}

// The song the room plays now, in the log: its title and artist, and where the room fetches it from (the URL it
// plays: a library on the LAN by its name, this phone, a player) -- "[sonos] Bedroom plays Song - Artist, from NAS"
let lastPlayed = '';
async function logPlaying(at: string, entry: Entry | undefined) {
  let uri = '';
  try {
    uri = (
      await soap(at, 'AVTransport', 'GetPositionInfo', [['InstanceID', 0]])
    ).TrackURI;
  } catch {}
  const origin = uri.match(/^https?:\/\/[^/?#]+/)?.[0] || '';
  let from = origin || uri.split(':')[0] || 'unknown';
  const own = ownAddress ? await ownAddress().catch(() => null) : null;
  if (own && origin === own) {
    from = 'this phone';
  } else if (origin) {
    const { knownLibraries } = require('./follow');
    const library = (knownLibraries() as any[]).find(
      l =>
        l.address === origin ||
        (l.lanUrls || []).includes(origin) ||
        (l.public || []).includes(origin),
    );
    if (library) {
      from = `${library.name} (${origin})`;
    } else if (uri.includes('/queue/')) {
      from = `a player (${origin})`;
    }
  }
  const what = `${entry?.title || relOf(uri) || '?'}${
    entry?.artist ? ` - ${entry.artist}` : ''
  }`;
  const line = `${where()} plays ${what}, from ${from}`;
  if (line !== lastPlayed) {
    lastPlayed = line;
    console.log(`[sonos] ${line}`);
  }
}

// Looking at the room

let syncing = false; // the phone's player moved to the song the room plays: its events not taken as asks

async function lookAtRoom() {
  if (!room || !loaded || !address) {
    return;
  }
  const now = Date.now();
  looks += 1;
  const transport = (
    await soap(address, 'AVTransport', 'GetTransportInfo', [['InstanceID', 0]])
  ).CurrentTransportState;
  const info = await soap(address, 'AVTransport', 'GetPositionInfo', [
    ['InstanceID', 0],
  ]);
  const pos = seconds(info.RelTime);
  const length = seconds(info.TrackDuration);
  const track = Number(info.Track) || 0;
  if (expect) {
    if (transport === expect.state) {
      expect = null;
      say('');
    } else if (now < expect.until) {
      if (expect.state === 'PLAYING' && transport === 'TRANSITIONING') {
        say(`Buffering on ${room}...`);
      }
      return;
    } else {
      console.log(
        `[sonos] ${room}: ${transport}, not ${expect.state} as asked`,
      );
      expect = null;
      if (transport === 'TRANSITIONING') {
        say(`${room} is slow to start...`);
        return;
      }
      say('');
    }
  }
  if (looks % VOLUME_LOOK === 1) {
    const media =
      (await soap(address, 'AVTransport', 'GetMediaInfo', [['InstanceID', 0]]))
        .CurrentURI || '';
    if (!media.startsWith(`x-rincon-queue:${uuid}`)) {
      console.log(
        `[sonos] ${room} plays something else now (${media.slice(0, 80)})`,
      );
      loaded = false;
      setAnchor(false);
      say(`${room} plays something else now`);
      return;
    }
    await reportVolume();
  }
  if (transport === 'STOPPED' && played && anchor.playing) {
    loaded = false;
    setAnchor(false, 0);
    console.log(`[sonos] ${where()}: the end of its queue`);
    return;
  }
  // the song it plays not the one this phone thinks (its queue made again by another player meanwhile, the phone
  // started again on a kept session): lined up again on the phone's queue by that song, else told
  if (
    transport === 'PLAYING' &&
    info.TrackURI &&
    !/^https?:/.test(info.TrackURI)
  ) {
    // (put in its queue by the Sonos app: Spotify, say; not ours to pause or stop)
    console.log(`[sonos] ${room} plays something else now`);
    loaded = false;
    setAnchor(false);
    say(`${room} plays something else now`);
    return;
  }
  const thought = entries[track - 1];
  if (
    info.TrackURI &&
    track &&
    transport !== 'STOPPED' &&
    (!thought || !isSong(thought, info.TrackURI))
  ) {
    await lineUp(info.TrackURI, track, info, transport);
    return;
  }
  if (announce) {
    announce = false;
    logPlaying(address, entries[index]);
  }
  if (
    (transport === 'PLAYING' || transport === 'PAUSED_PLAYBACK') &&
    track &&
    track - 1 !== index &&
    track - 1 < entries.length
  ) {
    // the room went on to another song of its queue (the next, or chosen in the Sonos app)
    index = track - 1;
    lastRel = null;
    duration = entries[index].duration || 0;
    setAnchor(transport === 'PLAYING', pos);
    console.log(`[sonos] ${where()}: song ${track}, ${entries[index].title}`);
    logPlaying(address, entries[index]);
    await activate(entries[index].id);
    keep();
  }
  if (length) {
    duration = length;
  }
  if (transport === 'PLAYING') {
    played = true;
    follow(pos, now);
  } else if (transport === 'PAUSED_PLAYBACK') {
    lastRel = null;
    setAnchor(false, Math.abs(sonosPosition() - pos) > 1.2 ? pos : undefined);
  }
}

// the position carried on here set from the room's whole second, when it is off
function follow(pos: number, now: number) {
  const shown = sonosPosition();
  const was = anchor.playing;
  if (lastRel && was && pos === lastRel.pos + 1) {
    const estimate = pos + (now - lastRel.at) / 2000;
    if (Math.abs(shown - estimate) > 0.3) {
      setAnchor(true, estimate);
    }
  } else if (!was) {
    setAnchor(true, pos - 0.05 <= shown && shown < pos + 1 ? shown : pos);
  } else if (!(pos - 0.05 <= shown && shown < pos + 1.1)) {
    setAnchor(true, pos + 0.5);
  }
  lastRel = { pos, at: now };
}

let announce = false; // (taken up again: what it plays told at the first look)

// The room plays playingRel as its track: the phone's queue lined up with the room's by it (the room's queue the
// phone's from the song found on, as adoptRoom), the phone on that song; not in the phone's queue: told, the room
// left as it is (Play gives it the phone's queue)
// Whether the room's uri is that song: by its path in its library, else its address (a podcast's episode)
function isSong(
  song: { rel?: any; url?: any; source?: any; id?: any },
  uri: string,
): boolean {
  const { sameAudio } = require('./rooms');
  const stream = song.source?.stream;
  if (sameAudio(song.url, uri) || sameAudio(stream, uri)) {
    return true;
  }
  const rel = relOf(uri);
  if (rel) {
    return (
      String(song.rel || '') === rel ||
      (!!stream && refOf(undefined, song.source).rel === rel) // (an episode downloaded: from this phone)
    );
  }
  return !song.url && !stream && !song.rel; // (nothing known of it: taken as it is)
}

async function lineUp(
  playingUri: string,
  track: number,
  info: any,
  transport: string,
) {
  const { queue, active } = await phoneQueue();
  let found = -1;
  queue.forEach((item, i) => {
    if (
      isSong(item, playingUri) &&
      (found < 0 ||
        Math.abs(i - (active ?? 0)) < Math.abs(found - (active ?? 0)))
    ) {
      found = i;
    }
  });
  if (found < 0) {
    if (loaded) {
      console.warn(
        `[sonos] ${where()} plays ${playingUri}, not in this phone's queue: shown paused here (Play gives it the phone's queue)`,
      );
    }
    loaded = false;
    setAnchor(false);
    say(`${room} plays a song not in this queue`);
    return;
  }
  const media = await soap(address!, 'AVTransport', 'GetMediaInfo', [
    ['InstanceID', 0],
  ]);
  const total = Math.max(track, Number(media.NrTracks) || track);
  const first = found - (track - 1);
  entries = Array.from({ length: total }, (_, k) => {
    const item = queue[first + k];
    return item
      ? {
          id: String(item.id),
          url: String((item.source as any)?.stream || ''),
          title: item.title,
          artist: item.artist,
          album: item.album,
          duration: item.duration,
          kind: '',
          rel: String(item.rel || ''),
        }
      : { id: `room:${k}`, url: '', kind: '' };
  });
  added = total;
  index = track - 1;
  loaded = true;
  played = true;
  lastRel = null;
  duration = seconds(info.TrackDuration) || queue[found].duration || 0;
  anchor = {
    pos: seconds(info.RelTime),
    at: Date.now(),
    playing: transport === 'PLAYING',
  };
  notify();
  console.log(
    `[sonos] ${where()}: its queue is not the one this phone thought: lined up again at song ${track}, ${
      queue[found].title
    }`,
  );
  logPlaying(address!, entries[index]);
  await activate(String(queue[found].id));
  keep();
}

// The phone's player: its queue is the room's, its active song the room's

async function activate(id: string) {
  try {
    const queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
    const i = queue.findIndex(item => item.id === id);
    const active = await TrackPlayer.getActiveTrackIndex();
    if (i >= 0 && i !== active) {
      syncing = true;
      await TrackPlayer.skip(i);
      await TrackPlayer.pause();
      setTimeout(() => (syncing = false), 400);
    }
  } catch {}
}

const KINDS: Record<string, string> = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  aif: 'audio/aiff',
  aiff: 'audio/aiff',
};

let ownAddress: (() => Promise<string | null>) | null = null;
export const setOwnAddress = (getter: () => Promise<string | null>) =>
  (ownAddress = getter);

// The songs of the phone's queue from item on, as the room fetches them
async function entriesFrom(
  queue: QueuedTrack[],
  from: number,
): Promise<Entry[]> {
  const { libraryAt } = require('./player');
  const own = ownAddress ? await ownAddress() : null;
  const result: Entry[] = [];
  const { original } = require('./player');
  for (const queued of queue.slice(from, from + MAX)) {
    const item: QueuedTrack = original(queued); // (the phone's own copy: the room fetches it from its library)
    const rel = String(item.rel || '');
    const extension = (rel.match(/\.(\w+)$/)?.[1] || '').toLowerCase();
    let url = typeof item.url === 'string' ? item.url : '';
    if (!/^https?:\/\//.test(url)) {
      // the phone's own: from its player service (server.ts /queue/<id>/file), while it is there
      if (!own || /^(ipod-library|shown):/.test(url)) {
        // (no file: the Music app's; shown only, from a player gone: the room has it already, else nothing)
        continue;
      }
      const ref = refOf(libraryAt(item.library), item.source);
      if (!ref.rel) {
        continue;
      }
      url = `${own}/queue/${encodeURIComponent(
        ref.library_id,
      )}/file?path=${encodeURIComponent(ref.rel)}&name=${encodeURIComponent(
        rel.split('/').pop() || 'song',
      )}`;
    }
    const cover =
      typeof item.artwork === 'string' && /^https?:\/\//.test(item.artwork)
        ? item.artwork
        : undefined;
    result.push({
      id: String(queued.id), // (as the phone's queue knows it)
      url,
      title: item.title,
      artist: item.artist,
      album: item.album,
      duration: item.duration,
      cover,
      kind: KINDS[extension] || 'audio/mpeg',
      rel,
    });
  }
  return result;
}

async function phoneQueue() {
  const queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
  const active = await TrackPlayer.getActiveTrackIndex();
  return { queue, active };
}

// The phone's queue as it is now given to the room: from its active song (start: where; null: where the room is
// if it is that song already); paused: left paused there
function sync(start: number | null, paused: boolean) {
  return run('play', async () => {
    const { queue, active } = await phoneQueue();
    if (active === undefined || !queue.length) {
      return;
    }
    const given = await entriesFrom(queue, active);
    if (!given.length || given[0].id !== String(queue[active].id)) {
      say(`${room} cannot play this song`);
      return;
    }
    await load(given, start, paused);
  });
}

// Ticks: the room looked at; its queue filled; the phone's queue's edits made there
let ticker: ReturnType<typeof setTimeout> | null = null;
let lastCheck = 0;

function tick() {
  ticker = null;
  if (!room) {
    return;
  }
  if (busy === 0) {
    run('look', async () => {
      if (loaded && added < entries.length) {
        await fill(ADD);
      }
      await lookAtRoom();
      if (loaded && Date.now() - lastCheck > 2000) {
        lastCheck = Date.now();
        const { queue, active } = await phoneQueue();
        if (
          active !== undefined &&
          String(queue[active]?.id) === entries[index]?.id
        ) {
          upcomingFrom(queue, active);
        }
      }
    });
  }
  const wait =
    loaded && added < entries.length
      ? 100
      : expect
      ? LOOK_FAST
      : anchor.playing
      ? POLL
      : 2000;
  ticker = setTimeout(tick, wait);
}

async function upcomingFrom(queue: QueuedTrack[], active: number) {
  const tail = await entriesFrom(queue, active + 1);
  const have = entries
    .slice(index + 1)
    .map(e => e.id)
    .join('\n');
  if (tail.map(e => e.id).join('\n') !== have) {
    want('upcoming', tail);
  }
}

function startTicking() {
  if (!ticker) {
    ticker = setTimeout(tick, 50);
  }
}

// The room chosen and its queue, kept: the phone started again goes on as its remote
function keep() {
  settings.set(KEPT, room ? { room, entries, index } : null);
}

// Asked from the views (player.ts, the Amp, the Devices sheet)

let phoneVolume: number | null = null;

export async function playOnRoom(name: string) {
  ui('sonos', name);
  if (room === name) {
    return;
  }
  let position = 0;
  let playing = false;
  try {
    ({ position } = await TrackPlayer.getProgress());
    playing = (await TrackPlayer.getPlaybackState()).state === State.Playing;
    if (phoneVolume === null) {
      phoneVolume = await TrackPlayer.getVolume();
    }
    await TrackPlayer.pause();
    await TrackPlayer.setVolume(0);
  } catch {}
  if (room) {
    position = sonosPosition();
    playing = anchor.playing;
    await leaveRoom(true);
  }
  room = name;
  address = null;
  loaded = false;
  entries = [];
  index = -1;
  roomVolume = null;
  roomMuted = null;
  keep();
  notify();
  console.log(`[sonos] playing on ${name}`);
  startTicking();
  await sync(position, !playing);
}

// The room chosen, given nothing yet: what is played next goes there (server.ts: songs played while a room going on by
// itself is followed)
export async function chooseRoom(name: string) {
  if (room && room !== name) {
    await leaveRoom(false);
  }
  try {
    if (phoneVolume === null) {
      phoneVolume = await TrackPlayer.getVolume();
    }
    await TrackPlayer.pause();
    await TrackPlayer.setVolume(0);
  } catch {}
  room = name;
  address = null;
  loaded = false;
  entries = [];
  index = -1;
  roomVolume = null;
  roomMuted = null;
  keep();
  notify();
  startTicking();
}

// The song's path in its library, from the URL a room plays (a library's /file/<rel> or /file?path=<rel>, a
// player's /queue/<library>/file?path=<rel>)
function relOf(uri: string | undefined): string | null {
  if (!uri) {
    return null;
  }
  const query = uri.match(/[?&]path=([^&]*)/);
  if (query) {
    return decodeURIComponent(query[1].replace(/\+/g, ' '));
  }
  const path = uri.match(/\/file\/([^?#]+)/);
  return path ? path[1].split('/').map(decodeURIComponent).join('/') : null;
}

// The player that drove a room gone (the desktop quit): this phone its remote now, the room going on as it is.
// The phone's queue is the gone player's (server.ts takeOver): when the room still plays its queue at the phone's
// song (the same path in its library), only taken up -- the rest of the room's queue made the phone's (the URLs
// its own) -- else given the phone's queue there, where it was.
export async function adoptRoom(
  name: string,
  position: number,
  playing: boolean,
) {
  ui('sonos', `${name}: taken up`);
  try {
    if (phoneVolume === null) {
      phoneVolume = await TrackPlayer.getVolume();
    }
    await TrackPlayer.pause();
    await TrackPlayer.setVolume(0);
  } catch {}
  if (room && room !== name) {
    await leaveRoom(false);
  }
  room = name;
  address = null;
  loaded = false;
  entries = [];
  index = -1;
  roomVolume = null;
  roomMuted = null;
  notify();
  startTicking();
  await run('adopt', async () => {
    const at = await find();
    const media = await soap(at, 'AVTransport', 'GetMediaInfo', [
      ['InstanceID', 0],
    ]);
    const info = await soap(at, 'AVTransport', 'GetPositionInfo', [
      ['InstanceID', 0],
    ]);
    const transport = (
      await soap(at, 'AVTransport', 'GetTransportInfo', [['InstanceID', 0]])
    ).CurrentTransportState;
    const { queue, active } = await phoneQueue();
    if (active === undefined || !queue.length) {
      return;
    }
    const ours =
      (media.CurrentURI || '').startsWith(`x-rincon-queue:${uuid}`) &&
      isSong(queue[active], info.TrackURI || '') &&
      transport !== 'STOPPED';
    if (!ours) {
      console.log(
        `[sonos] ${name}: not playing that song: given the phone's queue`,
      );
      await load(await entriesFrom(queue, active), position, !playing);
      return;
    }
    // the room's queue is the gone player's from some song on, lined up with the phone's queue (the same songs, in
    // the same order): its track k the phone's song first + k - 1; kept as it is (no gap, nothing sent again)
    const track = Number(info.Track) || 1;
    const total = Math.max(track, Number(media.NrTracks) || track);
    const first = active - (track - 1);
    entries = Array.from({ length: total }, (_, k) => {
      const item = queue[first + k];
      return item
        ? {
            id: String(item.id),
            url: String((item.source as any)?.stream || ''),
            title: item.title,
            artist: item.artist,
            album: item.album,
            duration: item.duration,
            kind: '',
            rel: String(item.rel || ''),
          }
        : { id: `room:${k}`, url: '', kind: '' };
    });
    added = total;
    index = track - 1;
    loaded = true;
    played = true;
    lastRel = null;
    duration = seconds(info.TrackDuration) || queue[active].duration || 0;
    anchor = {
      pos: seconds(info.RelTime),
      at: Date.now(),
      playing: transport === 'PLAYING',
    };
    notify();
    keep();
    console.log(
      `[sonos] ${name}: taken up at song ${track} of ${total}, ${queue[active].title}`,
    );
    logPlaying(at, entries[index]);
  });
}

// Back to the phone: the song where the room was, played here if it played there
export async function playHere() {
  if (!room) {
    return;
  }
  ui('sonos', 'back to this phone');
  const playing = anchor.playing;
  await releaseRoom();
  if (playing) {
    await TrackPlayer.play().catch(() => {});
  }
}

// The room stopped and left, the phone's player where it was, at its own volume again, paused (stop false: the room
// left to another player, which drives it: what it plays goes on)
export async function releaseRoom(stop = true) {
  if (!room) {
    return;
  }
  const position = sonosPosition();
  await leaveRoom(stop);
  try {
    await TrackPlayer.setVolume(
      phoneVolume ?? gain(await settings.get('player/volume', 0.8)),
    );
    phoneVolume = null;
    await TrackPlayer.seekTo(position);
  } catch {}
}

async function leaveRoom(stop: boolean) {
  const was = room;
  if (stop && loaded && address) {
    const at = address;
    await run('stop', async () => {
      await soap(at, 'AVTransport', 'Pause', [['InstanceID', 0]]).catch(
        () => {},
      );
    });
  }
  room = null;
  loaded = false;
  address = null;
  entries = [];
  index = -1;
  expect = null;
  anchor = { pos: 0, at: Date.now(), playing: false };
  said = '';
  if (ticker) {
    clearTimeout(ticker);
    ticker = null;
  }
  NativeModules.AudioOutput?.remoteVolume?.(-1);
  keep();
  notify();
  console.log(`[sonos] ${was}: left`);
}

export function sonosToggle() {
  return sonosPlaying() ? sonosPause() : sonosResume();
}

export function sonosPause() {
  ui('pause', room);
  setAnchor(false);
  return run('pause', async () => {
    if (loaded) {
      expect = { state: 'PAUSED_PLAYBACK', until: Date.now() + 4000 };
      await soap(await find(), 'AVTransport', 'Pause', [['InstanceID', 0]]);
    }
  });
}

export function sonosResume() {
  ui('play', room);
  if (!loaded) {
    // (lost meanwhile, ended, or not loaded yet: given again where it was)
    return sync(sonosPosition() || null, false);
  }
  return run('resume', async () => {
    expect = { state: 'PLAYING', until: Date.now() + 4000 };
    await soap(await find(), 'AVTransport', 'Play', [
      ['InstanceID', 0],
      ['Speed', 1],
    ]);
  });
}

export function sonosSeek(to: number) {
  anchor = { pos: Math.max(0, to), at: Date.now(), playing: anchor.playing };
  notify();
  want('seek', Math.max(0, to));
}

export function sonosSetVolume(value: number) {
  want('volume', roomLevel(value)); // (the position squared: curve.ts)
}

export function sonosSetMuted(muted: boolean) {
  want('mute', muted);
}

// Started once (App.tsx), on the LAN: the rooms found; the phone's player watched; the room kept taken up again

let started = false;

export function startSonos(lan: boolean) {
  if (!lan) {
    zeroconf?.stop();
    zeroconf?.removeDeviceListeners();
    zeroconf = null;
    return;
  }
  if (zeroconf) {
    return;
  }
  try {
    zeroconf = new Zeroconf();
  } catch (e: any) {
    console.warn(`[sonos] no Bonjour: ${e?.message || e}`);
    return;
  }
  zeroconf.on('resolved', (service: Service) => {
    const ip = (service.ipv4 || [])[0];
    if (ip) {
      lastSeen = ip;
      look(ip);
    }
  });
  zeroconf.on('error', (e: any) =>
    console.warn(`[sonos] Bonjour: ${e?.message || e}`),
  );
  zeroconf.scan({ type: 'sonos', protocol: 'tcp', domain: 'local.' } as any);
  if (started) {
    return;
  }
  started = true;
  // the phone's player asked to play, its song changed (next, previous, a song chosen, a queue played): done on
  // the room instead (its own player kept paused, silent)
  let pending: ReturnType<typeof setTimeout> | null = null;
  let play = false;
  const later = (andPlay: boolean) => {
    play = play || andPlay;
    if (pending) {
      clearTimeout(pending);
    }
    pending = setTimeout(() => {
      pending = null;
      const resume = play;
      play = false;
      sync(resume ? null : 0, !(resume || anchor.playing));
    }, 150);
  };
  TrackPlayer.addEventListener(Event.PlaybackState, async event => {
    if (
      room &&
      (event.state === State.Playing || event.state === State.Buffering)
    ) {
      // buffering alone is no play asked for: Android's player buffers a song put in it paused too (the queue
      // restored at start, a song skipped to while paused), only playWhenReady says it is to play
      if (event.state === State.Buffering) {
        let toPlay = false;
        try {
          toPlay = await TrackPlayer.getPlayWhenReady();
        } catch {}
        if (!toPlay || !room) {
          return;
        }
      }
      TrackPlayer.pause().catch(() => {});
      if (!syncing) {
        later(true);
      }
    }
  });
  TrackPlayer.addEventListener(Event.PlaybackActiveTrackChanged, () => {
    if (room && !syncing) {
      later(false);
    }
  });
  if (Platform.OS === 'android') {
    DeviceEventEmitter.addListener('RemoteVolume', (data: any) => {
      if (room) {
        const v = Number(data?.volume);
        want('volume', v);
        volumeListeners.forEach(listener => listener(v));
      }
    });
  }
  settings.get<any>(KEPT, null).then(async kept => {
    if (!kept?.room || room) {
      return;
    }
    // another player may drive that room since: the players looked for a moment first (Bonjour), the room then left
    // to it (two remotes: the other one would step aside, or pause it)
    const until = Date.now() + RESTORE;
    let other = await drivenBy(kept.room);
    while (!other && !room && Date.now() < until) {
      await new Promise<void>(resolve => setTimeout(() => resolve(), 500));
      other = await drivenBy(kept.room);
    }
    if (room) {
      return; // (a room chosen meanwhile)
    }
    let playing = false;
    try {
      playing = (await TrackPlayer.getPlaybackState()).state === State.Playing;
    } catch {}
    if (other || playing) {
      console.log(
        `[sonos] ${kept.room}: not taken up again: ${
          other ? `${other.name} plays there` : 'this phone plays'
        }`,
      );
      settings.set(KEPT, null);
      return;
    }
    // taken up again: the room plays (or played) the queue it was given, its song the phone's active one
    room = kept.room;
    entries = kept.entries || [];
    added = entries.length;
    index = kept.index ?? 0;
    loaded = entries.length > 0;
    played = true;
    TrackPlayer.getVolume()
      .then(v => {
        phoneVolume = v || null;
        return TrackPlayer.setVolume(0);
      })
      .catch(() => {});
    announce = true;
    console.log(`[sonos] ${where()}: taken up again (${entries.length} songs)`);
    notify();
    startTicking();
  });
}
