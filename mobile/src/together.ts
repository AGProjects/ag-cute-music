// Playing together (doc/player-sync.md part 3): several devices playing the same music at the same moment. One leads,
// the player that has the music; those playing along follow it (follow.ts) and play its songs themselves, in time.
//
// This phone playing along (Android): the native side does it (Together.kt, TogetherEngine.java: it goes on with the
// app in the background); here it is told the player, the songs coming and where their files are, the volume and the
// delay of this phone's output. This phone leading: server.ts (leading), LeaderPosition.kt.
// Multiple rooms… (the menu, the Output devices sheet): the devices on the LAN, each ticked to play along, with its volume and
// its delay; asked of them with the command `together`.

import { useEffect, useState } from 'react';
import { DeviceEventEmitter, NativeModules, Platform } from 'react-native';

import { Action, sheetShown, showActions, updateActions } from './ActionSheet';
import { foundLibrary } from './discovery';
import {
  Player,
  Ref,
  command as toFollowed,
  follow,
  followed,
  knownLibraries,
  libraryById,
  offeredUrl,
  onFollow,
  players_,
  playingAlong,
  useFollowed,
} from './follow';
import { gain } from './curve';
import { isLocal } from './local';
import { ui } from './log';
import {
  Library,
  deviceName,
  fileUrl,
  phoneId,
  trackOf,
  withClient,
} from './protocol';
import { settings } from './settings';

const native = NativeModules.Together as
  | {
      start(
        name: string,
        address: string,
        phone: boolean,
        delay: number,
        volume: number,
      ): Promise<string | null>;
      songs(json: string): void;
      news(): void;
      set(delay: number, volume: number): void;
      stop(): void;
    }
  | undefined;

export const MAX_DELAY = 500; // ms, either way (as the desktop's)
const SLIDER_DELAY = 250; // ... by the sheet's slider
const DELAYS = 'together/delays'; // by the output's name

let on = false;
let status = '';
let offBy = 0;
let dev: string | null = null; // the player played along with
let address = '';
let sent = ''; // the songs told last
let output = ''; // this phone's, by name
let delays: Record<string, number> = {};
let volume = 0.8;
let muted = false;

const listeners = new Set<() => void>();
export const onTogether = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const changed = () => listeners.forEach(listener => listener());

export const playsAlong = () => on;
export const ownDelay = () => delays[output] || 0;

// Told in /player/state: a player telling it can play along; null: this device cannot (iOS)
export const togetherState = () =>
  native
    ? {
        on,
        status,
        off_by: Math.round(offBy * 10) / 10,
        delay: ownDelay(),
        volume: Math.round(volume * 100) / 100,
        can: true,
      }
    : null;

async function readOutput() {
  try {
    output = (await NativeModules.AudioOutput?.current?.()) || '';
  } catch {
    // (as it was)
  }
  volume = await settings.get('player/volume', 0.8);
}

const ready = settings
  .get<Record<string, number>>(DELAYS, {})
  .then(async kept => {
    delays = kept || {};
    await readOutput();
  });

const apply = () => native?.set(ownDelay(), muted ? 0 : gain(volume));

// Where a song's file is, the leader's very file (never another encoding of it: its samples would be elsewhere in
// time): this phone's own or saved here, its library's, else as the leader hands it out
function urlsOf(ref: Ref, leader: string): string[] {
  const { library_id: id, rel } = ref;
  if (!rel) {
    return [];
  }
  const urls: (string | undefined)[] = [];
  if (id === phoneId()) {
    urls.push(offeredUrl(id, rel));
    const own = knownLibraries().find(l => isLocal(l) && trackOf(l, rel));
    urls.push(own && fileUrl(own, rel));
  } else {
    const known = libraryById(id);
    const where = known?.address || foundLibrary(id)?.address;
    if (known || where) {
      urls.push(
        fileUrl(
          known ||
            ({
              name: '',
              id,
              address: where,
              endpoints: ['file', 'file/'],
              tracks: [],
            } as Library),
          rel,
        ),
      );
    }
  }
  urls.push(
    withClient(
      `${leader.replace(/\/$/, '')}/queue/${encodeURIComponent(
        id,
      )}/file?path=${encodeURIComponent(rel)}`,
    ),
  );
  return [...new Set(urls.filter((url): url is string => !!url))];
}

// The player followed told something: its songs, its mute; another one followed: played along with that one
function heard() {
  if (!on) {
    return;
  }
  const f = followed();
  if (!f) {
    stop('no longer following');
    return;
  }
  if (f.player.dev !== dev || f.player.address !== address) {
    begin();
    return;
  }
  if (!!f.state.muted !== muted) {
    muted = !!f.state.muted;
    apply();
  }
  const songs = f.queue
    .slice(Math.max(0, f.index), Math.max(0, f.index) + 3)
    .filter(ref => ref.rel);
  if (f.state.repeat && songs.length < 3) {
    songs.push(...f.queue.slice(0, 3 - songs.length).filter(ref => ref.rel));
  }
  const json = JSON.stringify(
    songs.map(ref => ({
      library: ref.library_id,
      rel: ref.rel,
      urls: urlsOf(ref, f.player.address),
    })),
  );
  if (json !== sent) {
    sent = json;
    native?.songs(json);
  }
  native?.news();
}

async function begin(): Promise<string | null> {
  const f = followed();
  if (!native || !f) {
    return 'nothing to play along with';
  }
  dev = f.player.dev;
  address = f.player.address;
  sent = '';
  muted = !!f.state.muted;
  await ready;
  await readOutput();
  const error = await native.start(
    f.player.name,
    f.player.address,
    !!f.player.phone,
    ownDelay(),
    muted ? 0 : gain(volume),
  );
  if (error) {
    console.warn(`[together] ${error}`);
    on = false;
    status = '';
    changed();
    return error;
  }
  console.log(
    `[together] playing along with ${f.player.name}, on ${
      output || 'its output'
    }, volume ${Math.round(volume * 100)}%, delay ${ownDelay()} ms`,
  );
  heard();
  return null;
}

async function start(): Promise<string | null> {
  if (!on) {
    on = true;
    status = 'waiting';
    const error = await begin();
    if (error) {
      on = false;
      status = '';
      changed();
      return error;
    }
    changed();
  }
  return null;
}

function stop(why: string) {
  if (!on) {
    return;
  }
  on = false;
  status = '';
  offBy = 0;
  dev = null;
  sent = '';
  native?.stop();
  console.log(`[together] off (${why})`);
  changed();
}

if (native) {
  onFollow(heard);
  DeviceEventEmitter.addListener(
    'TogetherStatus',
    (e: { status: string; offBy: number }) => {
      if (!on) {
        return;
      }
      if (e.status === 'stopped') {
        stop('stopped on this phone');
        return;
      }
      offBy = e.offBy;
      if (e.status !== status) {
        status = e.status;
        changed();
      }
    },
  );
  // the output changed (headphones, a Bluetooth speaker): its own delay
  setInterval(async () => {
    const was = output;
    if (on) {
      await readOutput();
      if (output !== was) {
        console.log(`[together] now on ${output}, delay ${ownDelay()} ms`);
        apply();
      }
    }
  }, 3000);
}

// What a panel asks, here or on another player: {on, leader: {dev, name, address}}, {volume}, {delay}
export async function togetherCommand(
  body: any,
): Promise<{ ok: boolean; error?: string }> {
  if (!native) {
    return { ok: false, error: `${deviceName()} cannot play along yet` };
  }
  await ready;
  if (body.delay !== undefined) {
    await readOutput();
    delays = {
      ...delays,
      [output]: Math.round(
        Math.max(-MAX_DELAY, Math.min(MAX_DELAY, Number(body.delay) || 0)),
      ),
    };
    settings.set(DELAYS, delays);
    apply();
    changed();
  }
  if (body.volume !== undefined) {
    volume = Math.max(0, Math.min(1, Number(body.volume) || 0));
    require('./volume').setOwnVolume(volume);
    apply();
    changed();
  }
  if (body.on === undefined) {
    return { ok: true };
  }
  if (!body.on) {
    stop('asked');
    return { ok: true };
  }
  const leader = body.leader || {};
  if (!leader.dev || leader.dev === phoneId()) {
    return { ok: false, error: 'no player to play along with' };
  }
  if (followed()?.player.dev !== leader.dev) {
    const player =
      players_().find(p => p.dev === leader.dev) ||
      (leader.address && leader.name
        ? ({
            key: leader.name,
            dev: leader.dev,
            name: leader.name,
            address: leader.address,
            control: true,
          } as Player)
        : null);
    if (!player) {
      return { ok: false, error: `${deviceName()} does not see that player` };
    }
    await follow(player);
  }
  const error = await start();
  return error ? { ok: false, error } : { ok: true };
}

// The devices playing the same music in time, the one leading first; null: none but one
export function togetherNames(): string[] | null {
  const f = followed();
  const leader = f ? f.player.name : deviceName();
  const others = playingAlong(f ? f.player.dev : phoneId());
  const names = [leader, ...(f && on ? [deviceName()] : []), ...others.sort()];
  return names.length > 1 ? names : null;
}

// ... as the output's name shows it: "AG14Pro + FiiO M23"
export function useTogetherLabel(): string | null {
  useFollowed();
  const [, setTick] = useState(0);
  useEffect(() => {
    const tick = () => setTick(t => t + 1);
    const ends = [onTogether(tick), onFollow(tick)];
    return () => ends.forEach(end => end());
  }, []);
  const names = togetherNames();
  return !names
    ? null
    : names.length < 4
    ? names.join(' + ')
    : `${names[0]} + ${names.length - 1} more`;
}

// ---- Multiple rooms…: the sheet

const TITLE = 'Multiple rooms';
const states = new Map<string, any>(); // dev: its /player/state (null: not reachable)
let refreshing: ReturnType<typeof setInterval> | null = null;

async function stateOf(player: Player): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetch(`${player.address}/player/state`, {
      signal: controller.signal,
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// asked of a player (null: this phone)
async function ask(player: Player | null, body: any) {
  let answer: any;
  if (!player) {
    answer = await togetherCommand(body);
  } else {
    try {
      const response = await fetch(`${player.address}/player/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, op: 'together' }),
      });
      answer = await response.json();
    } catch (e: any) {
      answer = { ok: false, error: String(e?.message || e) };
    }
  }
  if (!answer?.ok) {
    console.warn(
      `[together] ${player?.name || deviceName()}: ${answer?.error}`,
    );
    showActions(
      player?.name || deviceName(),
      [{ text: 'OK', onPress: () => {} }],
      String(answer?.error),
    );
    return false;
  }
  return true;
}

// a slider's last value, once it rests a little
const timers = new Map<string, ReturnType<typeof setTimeout>>();
function later(key: string, send: () => void) {
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(send, 150));
}

async function sheet(): Promise<{ actions: Action[]; message: string }> {
  const f = followed();
  const own = f ? null : await require('./server').ownAddress();
  const leader = f
    ? { dev: f.player.dev, name: f.player.name, address: f.player.address }
    : { dev: phoneId(), name: deviceName(), address: own };
  const { roomOf } = require('./sonos');
  const room = f
    ? roomOf(f.state.output?.output_id)
    : require('./sonos').sonosRoom();
  const actions: Action[] = [];
  const rows: { player: Player | null; state: any }[] = [
    ...(native
      ? [{ player: null, state: { together: togetherState(), volume } }]
      : []),
    ...players_()
      .filter(p => states.get(p.dev) !== null)
      .map(player => ({ player, state: states.get(player.dev) })),
  ];
  for (const { player, state } of rows) {
    const name = player ? player.name : deviceName();
    const id = player ? player.dev : phoneId();
    const leads = id === leader.dev;
    const t = state?.together;
    const told =
      state === undefined
        ? 'asking…'
        : !t
        ? 'cannot play along yet'
        : player && !player.control
        ? 'control not allowed'
        : !t.can
        ? 'cannot play along'
        : leads
        ? 'has the music'
        : t.on
        ? `${t.status || 'on'}${
            t.status === 'in sync' || t.status === 'adjusting'
              ? ` (${t.off_by > 0 ? '+' : ''}${Math.round(t.off_by)} ms)`
              : ''
          }`
        : '';
    const can = !!t?.can && (!player || player.control);
    const section = told ? `${name} · ${told}` : name;
    if (!can || (room && !leads)) {
      actions.push({
        section,
        text: leads ? 'Leads' : 'Not now',
        onPress: () => {},
      });
      continue;
    }
    actions.push({
      section,
      text: leads ? 'Leads: the music is here' : 'Plays along',
      checked: leads || !!t.on,
      onPress: async () => {
        if (leads) {
          showTogether();
          return;
        }
        ui('together', `${name} ${t.on ? 'off' : 'on'}`);
        if (await ask(player, { on: !t.on, leader })) {
          showTogether();
        }
      },
    });
    const level = leads && state.volume !== undefined ? state.volume : t.volume;
    if (leads || t.on) {
      actions.push({
        text: 'Volume',
        sliderTitle: 'Volumes and delays',
        onPress: () => {},
        slider: {
          value: () => Number(level) || 0,
          onChange: v =>
            later(`v${id}`, () => {
              if (!leads) {
                ask(player, { volume: v });
              } else if (f) {
                toFollowed('volume', { value: v });
              } else {
                require('./volume').setVolumeTo(v);
              }
            }),
        },
      });
      const ms = (v: number) =>
        Math.round(((v * 2 - 1) * SLIDER_DELAY) / 5) * 5;
      actions.push({
        text: `Delay ${t.delay} ms`,
        onPress: () => {},
        slider: {
          value: () =>
            Math.max(0, Math.min(1, (t.delay / SLIDER_DELAY + 1) / 2)),
          label: v => `Delay ${ms(v)} ms`,
          onChange: v => later(`d${id}`, () => ask(player, { delay: ms(v) })),
          onDone: v => ui('together delay', `${name} ${ms(v)} ms`),
        },
      });
    }
  }
  return {
    actions,
    message: room
      ? `The music plays on Sonos (${room}): its rooms are a group of their own`
      : 'Delay: heard before the others, raise its own; after them, lower it',
  };
}

export async function showTogether() {
  ui('multiple rooms');
  const options = { collapsible: Platform.OS === 'ios', allOpen: true };
  const first = await sheet();
  if (!first.actions.length) {
    showActions(
      TITLE,
      [{ text: 'OK', onPress: () => {} }],
      'No other player nearby',
    );
    return;
  }
  showActions(TITLE, first.actions, first.message, options);
  const read = async () => {
    await Promise.all(
      players_().map(async player =>
        states.set(player.dev, await stateOf(player)),
      ),
    );
    if (sheetShown(TITLE)) {
      const now = await sheet();
      updateActions(TITLE, now.actions, now.message, options);
    }
  };
  read();
  if (refreshing) {
    clearInterval(refreshing);
  }
  refreshing = setInterval(() => {
    if (!sheetShown(TITLE)) {
      clearInterval(refreshing!);
      refreshing = null;
      return;
    }
    read();
  }, 1500);
}
