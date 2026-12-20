// Player sync (cutemusic/sync.py, doc/player-sync.md): this phone as a remote of the desktop players on the LAN.
// The players are found by Bonjour (_agcuteplayer._tcp); with "Follow the LAN players" on (Settings…), those that
// allow control from the LAN are watched (GET /player/events, SSE) and the one that starts playing last is followed,
// the phone's own player paused. Following, the phone shows that player's song, position, meters, queue, volume and
// output, and what is done here goes to it (POST /player/command): play/pause, next, previous, seeking, songs played
// or queued from the browser or the history (as refs: their library and path, their tags), the queue's edits,
// the volume, the output. Players… (the menu): follow one by hand, or This phone (its own music again).

import { useEffect, useState } from 'react';
import Zeroconf, { Service } from 'react-native-zeroconf';
import TrackPlayer, { State } from 'react-native-track-player';

import {
  Library,
  Track,
  clientReady,
  coverUrl,
  displayTitle,
  phoneId,
} from './protocol';
import { onSwitch, readSwitch } from './settings';
import { showActions } from './ActionSheet';
import { ui } from './log';
import { PODCASTS, isPodcast, secure } from './episodes';
import { EpisodeRef, episodeOfRef, episodeRef } from './podcastRefs';
import type { QueuedTrack } from './player';

export const PLAYER_TYPE = 'agcuteplayer'; // _agcuteplayer._tcp
const FOLLOW = 'sync/follow'; // the setting (settings.ts: useFollowLan)
const RETRY = 3000; // ms between attempts to reach a player
const SILENT = 35000; // ms with nothing from it (a keepalive every 15 s): reached again
const RESTART = 2_000_000; // characters read on one stream: started again (the XHR keeps all it read)

export type Player = {
  key: string; // its Bonjour name
  dev: string;
  name: string;
  address: string;
  control: boolean;
  phone?: boolean; // a phone's player (its TXT's version: mobile)
  room?: string; // a Sonos room going on by itself (rooms.ts), not a player: the room's name
  by?: string; // ...the player that started it
};

export type Ref = {
  library_id: string;
  rel: string | null;
  fp: any[] | null;
  tags?: Record<string, any>;
  podcast?: EpisodeRef; // an episode (podcastRefs.ts)
};

type Seen = {
  state: any | null; // its last 'state' event
  queue: Ref[];
  queueSeq: number | null;
  offset: number; // its clock minus ours (s)
  reached: boolean;
};

// The libraries this phone knows (player.ts tells them): a followed song shown with its cover, lyrics, levels
const librariesById = new Map<string, Library>();
export const knownLibraries = () => [...librariesById.values()];
export const libraryById = (id: string) => librariesById.get(id);
export const rememberLibrary = (library: Library) => {
  if (library.id) {
    librariesById.set(library.id, library);
  }
};

let players: Record<string, Player> = {};
const seen: Record<string, Seen> = {};
const streams: Record<string, () => void> = {}; // dev: its stop
const started: Record<string, number> = {};
let followedDev: string | null = null;
let followOn = false;

const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
// told on any change of the players, of the one followed, of its state (together.ts)
export const onFollow = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

// Re-rendered on any change of the players or of the one followed
function useChanges() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick(t => t + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
}

// What a view shows of the player followed, null when not following
export type Followed = {
  player: Player;
  state: any;
  queue: Ref[];
  queueSeq: number | null;
  index: number;
  playing: boolean;
  reached: boolean;
};

export function followed(): Followed | null {
  const player = followedDev
    ? Object.values(players).find(p => p.dev === followedDev) || followedPlayer
    : null;
  if (!player || !followedDev) {
    return null;
  }
  const s = seen[followedDev];
  const state = s?.state || {};
  return {
    player,
    state,
    queue: s?.queue || [],
    queueSeq: s?.queueSeq ?? null,
    index: typeof state.index === 'number' ? state.index : -1,
    playing: state.state === 'playing' && !!s?.reached,
    reached: !!s?.reached,
  };
}

// The players playing along with one, in time with it (together.ts): their names
export const playingAlong = (leader: string): string[] =>
  Object.values(players)
    .filter(p => {
      const state = seen[p.dev]?.state;
      return (
        !!state?.together?.on && state.owner === leader && seen[p.dev].reached
      );
    })
    .map(p => p.name);
let followedPlayer: Player | null = null; // (kept while it is not announced for a moment)

export function useFollowed(): Followed | null {
  useChanges();
  return followed();
}

export const players_ = (): Player[] =>
  Object.values(players).sort((a, b) => a.name.localeCompare(b.name));

export function usePlayers(): Player[] {
  useChanges();
  return Object.values(players).sort((a, b) => a.name.localeCompare(b.name));
}

// Where the followed player is in its song now (s): its anchor, plus the time since, on its clock
export function followedPosition(): number {
  const f = followed();
  if (!f) {
    return 0;
  }
  // (the player sends where it is as it sends it: counted from when it arrived here, a LAN's few ms late; no
  // clock offset to get wrong)
  const anchor = f.state.anchor || {};
  let position = Number(anchor.pos) || 0;
  if (f.playing) {
    position +=
      Date.now() / 1000 - (Number(f.state._received) || Date.now() / 1000);
  }
  const duration = Number(f.state.duration) || 0;
  return Math.max(0, duration ? Math.min(position, duration) : position);
}

// A song of the followed queue as the views take a queued one: its tags (as told), its cover from its library
// when this phone knows it
export function followedTrack(
  item: Ref | null | undefined,
  index: number,
  tags?: any,
): QueuedTrack | undefined {
  const t = { ...(item?.tags || {}), ...(item ? {} : tags || {}) };
  if (!item && !tags) {
    return undefined;
  }
  const library = item ? librariesById.get(item.library_id) : undefined;
  const episode = episodeOfRef(item); // (a podcast's: as this phone knows it, its cover and its feed)
  if (episode) {
    return {
      id: `follow|${index}|${item!.library_id}|${item!.rel}`,
      url: '',
      title: displayTitle(episode),
      artist: episode.artist || episode.albumartist,
      album: episode.album,
      duration: episode.duration || undefined,
      artwork: episode.image ? secure(episode.image) : undefined,
      rel: episode.rel,
      library: PODCASTS,
      source: episode,
    } as QueuedTrack;
  }
  const rel = item?.rel || '';
  const source: Track = {
    rel,
    title: t.title || '',
    artist: t.artist || '',
    albumartist: t.albumartist || '',
    album: t.album || '',
    genres: t.genres || [],
    year: t.year || 0,
    track: t.track || 0,
    disc: t.disc || 0,
    duration: t.duration || 0,
    colors: t.colors || [],
  };
  return {
    id: `follow|${index}|${item?.library_id || ''}|${rel}`,
    url: '',
    title: displayTitle(source),
    artist: source.artist || source.albumartist,
    album: (source.album || '') + (source.year ? ` (${source.year})` : ''),
    duration: source.duration || undefined,
    artwork: (library && rel && coverUrl(library, rel)) || undefined,
    rel,
    library: library?.address || '',
    source,
  } as QueuedTrack;
}

// (the same object while the song shown is the same: the views and the meters key their work on it)
let shownKey = '';
let shown: QueuedTrack | undefined;
export function useFollowedTrack(): QueuedTrack | undefined {
  const f = useFollowed();
  if (!f) {
    return undefined;
  }
  const item = f.queue[f.index];
  const key = `${f.player.dev}|${f.queueSeq}|${f.index}|${
    item ? item.rel : JSON.stringify(f.state.track || null)
  }`;
  if (key !== shownKey) {
    shownKey = key;
    shown = followedTrack(item, f.index, f.state.track);
    if (shown?.source?.stream) {
      console.log(
        `[follow] ${f.player.name}: ${shown.title}, streamed there from ${shown.source.stream}`,
      );
    }
  }
  return shown;
}

// Refs of this phone's songs, for the followed player (it finds them by library and path, else by tags)
const fold = (text: any) =>
  String(text || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
const TAGS = [
  'title',
  'artist',
  'albumartist',
  'album',
  'genres',
  'year',
  'track',
  'disc',
  'duration',
  'colors',
];
export function refOf(shown: Library | undefined, track: Track): Ref {
  const library = track?.origin || shown; // (a memo shown in another library: this device's)
  const album = fold(track.album);
  const title = fold(track.title);
  const tags: Record<string, any> = {};
  for (const key of TAGS) {
    const value = (track as any)[key];
    if (
      value !== undefined &&
      value !== null &&
      value !== '' &&
      value !== 0 &&
      !(Array.isArray(value) && !value.length)
    ) {
      tags[key] = value;
    }
  }
  const id = library
    ? library.kind === 'saved'
      ? library.savedFrom || library.id
      : library.id
    : '';
  // (the phone's own songs: its id and their path in its music, fetched from this phone when handed over: server.ts)
  const local = !library || library.kind === 'local';
  return {
    ...(track.podcast && track.stream
      ? episodeRef(track)
      : {
          library_id: local ? phoneId() : id,
          rel: local ? track.rel || null : track.rel,
        }),
    fp:
      album && title
        ? [
            fold(track.albumartist || track.artist),
            album,
            track.disc || 0,
            track.track || 0,
            title,
            Math.round((track.duration || 0) * 10) / 10,
          ]
        : null,
    tags,
  };
}

// A command to the followed player: {ok, error, missing}
// The player followed gone (not reached for GONE ms, or a command that cannot reach it): taken over by this phone
// (server.ts takeOver: its queue here; on a Sonos room, the room's remote)
const GONE = 10000;
const ASLEEP = 3000; // ms a timer may be late: more, the app slept meanwhile (its timers did not run)
const PROBE = 2500; // ms a player is given to tell its state
let takeOverHandler: ((f: Followed) => Promise<void>) | null = null;
let takingOver = false;
let roomTaker:
  | ((f: Followed, op: string, args: Record<string, any>) => Promise<any>)
  | null = null;
export const setRoomTaker = (taker: typeof roomTaker) => (roomTaker = taker);
export const setTakeOver = (handler: (f: Followed) => Promise<void>) =>
  (takeOverHandler = handler);

// A player's /player/state, null when it does not answer
async function stateOf(player: Player): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE);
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

// The player that plays on a Sonos room now (its own music, not one it follows), asked of them all; null: none
export async function drivenBy(room: string): Promise<Player | null> {
  const { roomOf, sameRoom } = require('./sonos');
  const list = players_();
  const states = await Promise.all(list.map(stateOf));
  const at = states.findIndex(
    (state, i) =>
      state?.state === 'playing' &&
      (!state.owner || state.owner === list[i].dev) &&
      sameRoom(roomOf(state.output?.output_id), room),
  );
  return at < 0 ? null : list[at];
}

async function takeOver(why: string) {
  const f = followed();
  if (!f || takingOver || !takeOverHandler) {
    return;
  }
  takingOver = true;
  try {
    // asked once more first (a stream lost, this phone asleep meanwhile: it may be there, playing)
    if (await stateOf(f.player)) {
      console.log(
        `[follow] ${f.player.name} not reached (${why}), but it answers: not taken over`,
      );
      return;
    }
    // its Sonos room driven by another one already: that one followed
    const room = require('./sonos').roomOf(f.state?.output?.output_id);
    const other = room ? await drivenBy(room) : null;
    if (followed()?.player.dev !== f.player.dev) {
      return; // (another followed meanwhile, or none)
    }
    if (other) {
      console.log(
        `[follow] ${f.player.name} gone (${why}): ${other.name} plays on ${room}, followed`,
      );
      await follow(other);
      return;
    }
    console.log(`[follow] ${f.player.name} gone (${why}): taken over here`);
    await takeOverHandler(f);
  } catch (e: any) {
    console.warn(`[follow] taking over: ${e?.message || e}`);
  } finally {
    takingOver = false;
  }
}

export async function command(
  op: string,
  args: Record<string, any> = {},
): Promise<any> {
  const f = followed();
  if (!f) {
    return { ok: false, error: 'not following' };
  }
  ui('to player', `${f.player.name}: ${op}`);
  if (f.player.room) {
    const answer =
      (await require('./rooms').roomCommand(op, args)) ||
      // (other songs, another output, its queue edited: driven from here from now on, server.ts)
      (roomTaker
        ? await roomTaker(f, op, args)
        : { ok: false, error: 'not on a room' });
    if (!answer.ok) {
      console.warn(`[follow] ${f.player.name}: ${op}: ${answer.error}`);
    }
    return answer;
  }
  try {
    const response = await fetch(`${f.player.address}/player/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...args, op }),
    });
    const answer = await response.json().catch(() => ({ ok: response.ok }));
    if (!answer.ok) {
      console.warn(`[follow] ${f.player.name}: ${op}: ${answer.error}`);
    } else if (answer.missing) {
      console.warn(
        `[follow] ${f.player.name}: ${answer.missing} not available there`,
      );
    }
    return answer;
  } catch (e: any) {
    console.warn(`[follow] ${f.player.name}: ${op}: ${e?.message || e}`);
    // not reached: gone (quit, asleep); this phone takes over, the command done here then
    await takeOver(`${op}: ${e?.message || e}`);
    if (
      !followed() &&
      ['toggle', 'play', 'pause', 'next', 'previous', 'seek'].includes(op)
    ) {
      // (the player gone showed as not playing: toggle and play mean play)
      const player = require('./player');
      const sonos = require('./sonos');
      const playing = sonos.sonosRoom()
        ? sonos.sonosPlaying()
        : (await TrackPlayer.getPlaybackState()).state === State.Playing;
      if (op === 'next') {
        await player.next();
      } else if (op === 'previous') {
        await player.previous();
      } else if (op === 'seek') {
        await player.seek(Number(args.pos) || 0);
      } else if ((op === 'pause') === playing) {
        await player.togglePlay(playing);
      }
      return { ok: true, here: true };
    }
    return { ok: false, error: String(e?.message || e) };
  }
}

// The phone's own songs sent to the followed player: offered from this phone's player port (server.ts serves them
// at /queue/<id>/file: their URL kept here by ref), its address the commands' source
const offered = new Map<string, string>(); // `${library_id}|${rel}` -> the song's URL here
export const offeredUrl = (library: string, rel: string) =>
  offered.get(`${library}|${rel}`);
let sourceOf: (() => Promise<string | null>) | null = null;
export const setSource = (getter: () => Promise<string | null>) => {
  sourceOf = getter;
};

// Whether another player can fetch a song from this phone: not the iOS Music app's (ipod-library: no file to
// serve, AGPlayerServer.m respondFile)
export const servable = (url?: string | null) =>
  !url || !/^ipod-library:/.test(url);

// The songs another player can have (servable), an index among them moved along: to the next one kept when its own
// is left out (moved: the position no longer counts)
export function reachable<T>(
  list: T[],
  urlOf: (item: T) => string | null | undefined,
  index?: number,
): { list: T[]; index?: number; dropped: number; moved: boolean } {
  const kept: T[] = [];
  let at: number | undefined;
  list.forEach((item, i) => {
    if (servable(urlOf(item))) {
      if (index !== undefined && at === undefined && i >= index) {
        at = kept.length;
      }
      kept.push(item);
    }
  });
  const dropped = list.length - kept.length;
  if (dropped) {
    console.log(
      `[follow] ${dropped} songs of the Music app left out: another player cannot fetch them`,
    );
  }
  return {
    list: kept,
    index: index === undefined ? undefined : at ?? 0,
    dropped,
    moved: index !== undefined && !servable(urlOf(list[index])),
  };
}

export async function sendTracks(
  op: string,
  library: Library | undefined,
  tracks: Track[],
  args: Record<string, any> = {},
) {
  const sent = reachable(tracks, t => t.url, args.index);
  if (!sent.list.length) {
    musicAppOnly();
    return { ok: false, error: 'Music app songs only' };
  }
  if (args.index !== undefined) {
    args = { ...args, index: sent.index };
  }
  const answer = await command(op, {
    ...args,
    ...(await offer(library, sent.list)),
  });
  if (isPodcast(library)) {
    tellPodcast(answer);
  }
  return answer;
}

// Nothing another player can fetch (iOS: the Music app's songs have no file)
export function musicAppOnly() {
  ui('music app only');
  showActions(
    'Not on the other player',
    [{ text: 'OK', onPress: () => {} }],
    "Songs of the Music app play on this device only: copy them into AG CuteMusic's folder in Files to play them elsewhere",
  );
}

// An episode the followed player could not play (a version without podcasts): told, not only logged
export function tellPodcast(answer: any) {
  const name = followedName();
  if (name && answer && !answer.ok) {
    showActions(
      `Not played on ${name}`,
      [{ text: 'OK', onPress: () => {} }],
      String(answer.error || 'no answer'),
    );
  }
}

// refs, and the source when some are this phone's own (the followed player fetches them from here)
export async function offer(
  library: Library | undefined,
  tracks: Track[],
  urls?: (string | undefined)[],
) {
  const refs = tracks.map(t => refOf(library, t));
  let own = false;
  refs.forEach((ref, i) => {
    const of = tracks[i].origin || library;
    const url =
      urls?.[i] ||
      tracks[i].url ||
      (of && of.kind === 'local'
        ? `content://media/external/audio/media/${tracks[i].mediaId}`
        : undefined);
    if (ref.library_id === phoneId() && ref.rel && url) {
      offered.set(`${ref.library_id}|${ref.rel}`, url);
      own = true;
    }
  });
  if (offered.size > 2000) {
    offered.delete(offered.keys().next().value as string);
  }
  const source = own && sourceOf ? await sourceOf() : null;
  return { refs, ...(source ? { source } : {}) };
}

// The queue's edits, on the queue as shown (its queue_seq)
export const queueCommand = (op: string, args: Record<string, any>) =>
  command(op, { ...args, base_seq: followed()?.queueSeq });

// The followed player's outputs and the one it plays on ('' its system's default)
export async function followedOutputs(): Promise<{
  outputs: string[];
  current: string;
} | null> {
  const f = followed();
  if (!f) {
    return null;
  }
  if (f.player.room) {
    const current = f.state.output?.output_id || '';
    return { outputs: [current], current };
  }
  try {
    const state = await (
      await fetch(`${f.player.address}/player/state`)
    ).json();
    return {
      outputs: state.outputs || [],
      current: state.output?.output_id || '',
    };
  } catch {
    return null;
  }
}

// Following (by hand: Players…, or the rule): the phone's own player paused
export async function follow(player: Player) {
  if (followedDev === player.dev) {
    return;
  }
  ui('follow', player.name);
  const before = followedDev;
  followedDev = player.dev;
  followedPlayer = player;
  if (before && !wanted(before)) {
    stopWatching(before); // (a Sonos room going on by itself: no longer looked at)
  }
  watch(player);
  // this phone on a Sonos room: left, going on when that player drives it (or what it plays on is not known yet)
  const { releaseRoom, roomOf, sameRoom, sonosRoom } = require('./sonos');
  const mine = sonosRoom();
  if (mine) {
    const state = seen[player.dev]?.state;
    const theirs = roomOf(state?.output?.output_id);
    const shared = !state || sameRoom(mine, theirs);
    console.log(
      `[follow] ${mine} ${
        shared ? `left to ${player.name}, going on` : 'stopped'
      }`,
    );
    await releaseRoom(!shared);
  }
  try {
    if ((await TrackPlayer.getPlaybackState()).state === State.Playing) {
      await TrackPlayer.pause();
    }
  } catch {
    // (not set up yet: nothing plays)
  }
  notify();
}

export function unfollow() {
  if (!followedDev) {
    return;
  }
  ui('unfollow', followedPlayer?.name || followedDev);
  const dev = followedDev;
  if (followedPlayer?.room) {
    require('./rooms').leftRoom(dev);
  }
  followedDev = null;
  followedPlayer = null;
  if (!wanted(dev)) {
    stopWatching(dev);
  }
  notify();
}

// Players… in the menu: follow one, or this phone's own music
export function choosePlayer() {
  const list = Object.values(players).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  showActions(
    'Players on the LAN',
    [
      {
        text: (followedDev ? '' : '✓ ') + 'This phone',
        onPress: unfollow,
      },
      ...list.map(player => ({
        text:
          (player.dev === followedDev ? '✓ ' : '') +
          player.name +
          (player.control ? '' : ' (control not allowed)'),
        onPress: () => {
          follow(player);
        },
      })),
    ],
    list.length ? undefined : 'No player found on the LAN',
  );
}

export const followedName = () =>
  followedDev ? followedPlayer?.name || null : null;

// Watching: a stream of each one's events

const wanted = (dev: string) =>
  dev === followedDev ||
  (followOn && !!Object.values(players).find(p => p.dev === dev && p.control));

// why a player is not watched, as last logged (a line when it changes, not each update)
const notWatched: Record<string, string> = {};

function update() {
  for (const player of Object.values(players)) {
    if (wanted(player.dev)) {
      delete notWatched[player.dev];
      watch(player);
    } else {
      const why = !followOn
        ? 'Follow the LAN players is off here (Settings…)'
        : 'it does not allow control from the LAN (its setting)';
      if (notWatched[player.dev] !== why) {
        notWatched[player.dev] = why;
        console.log(`[follow] not watching ${player.name}: ${why}`);
      }
    }
  }
  for (const dev of Object.keys(streams)) {
    if (!wanted(dev)) {
      stopWatching(dev);
    }
  }
}

async function clockOffset(where: string): Promise<number> {
  let best: [number, number] | null = null;
  for (let i = 0; i < 3; i++) {
    const sent = Date.now() / 1000;
    const now = (await (await fetch(`${where}/player/time`)).json()).now;
    const back = Date.now() / 1000;
    if (!best || back - sent < best[0]) {
      best = [back - sent, now - (sent + back) / 2];
    }
  }
  return best![1];
}

function watch(player: Player) {
  if (streams[player.dev]) {
    return;
  }
  let stopped = false;
  let xhr: XMLHttpRequest | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let watchdog: ReturnType<typeof setInterval> | null = null;
  let last = 0;
  const s: Seen = (seen[player.dev] = seen[player.dev] || {
    state: null,
    queue: [],
    queueSeq: null,
    offset: 0,
    reached: false,
  });
  if (player.room) {
    s.reached = true;
    streams[player.dev] = require('./rooms').watchRoom(
      player,
      (kind: string, message: any) => got(player, kind, message),
    );
    return;
  }
  let gone: ReturnType<typeof setTimeout> | null = null;
  // the player followed not reached again for a while: taken over
  const waitForIt = () => {
    const due = Date.now() + GONE;
    gone = setTimeout(() => {
      gone = null;
      if (stopped || s.reached || player.dev !== followedDev) {
        return;
      }
      if (Date.now() - due > ASLEEP) {
        console.log(
          `[follow] ${player.name} not reached, but this app slept: waited for again`,
        );
        waitForIt(); // (just awake, the network too: it is given its time)
        return;
      }
      takeOver('not reached');
    }, GONE);
  };
  const lost = () => {
    if (s.reached) {
      s.reached = false;
      notify();
    }
    if (player.dev === followedDev && !gone) {
      waitForIt();
    }
  };
  const again = () => {
    xhr?.abort();
    xhr = null;
    if (!stopped && !retry) {
      retry = setTimeout(() => {
        retry = null;
        connect();
      }, RETRY);
    }
  };
  const connect = async () => {
    if (stopped) {
      return;
    }
    try {
      s.offset = await clockOffset(player.address);
    } catch (e: any) {
      console.warn(
        `[follow] ${player.name}: ${player.address}/player/time: ${
          e?.message || e
        }`,
      );
      if (!stopped) {
        lost();
        again();
      }
      return;
    }
    if (stopped) {
      return; // (stopped meanwhile: not opened)
    }
    const request = new XMLHttpRequest();
    xhr = request;
    let read = 0;
    let buffer = '';
    let events = 0;
    console.log(
      `[follow] ${player.name}: clock offset ${s.offset.toFixed(
        3,
      )} s, opening its events`,
    );
    request.onprogress = () => {
      const text = request.responseText || '';
      buffer += text.slice(read);
      read = text.length;
      last = Date.now();
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let kind = '';
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) {
            kind = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).trimStart());
          }
        }
        if (kind && data.length) {
          if (events++ === 0) {
            console.log(`[follow] ${player.name}: events coming (${kind})`);
          }
          try {
            got(player, kind, JSON.parse(data.join('\n')));
          } catch {
            // (not JSON: skipped)
          }
        }
      }
      if (read > RESTART) {
        again();
      }
    };
    request.onload =
      request.onerror =
      request.ontimeout =
        () => {
          if (xhr === request) {
            console.log(
              `[follow] ${player.name}: its events ended (HTTP ${
                request.status
              }, ${events} received), again in ${RETRY / 1000} s`,
            );
            lost();
            again();
          }
        };
    request.open('GET', `${player.address}/player/events`);
    request.send();
    last = Date.now();
    if (!s.reached) {
      s.reached = true;
      notify();
    }
  };
  watchdog = setInterval(() => {
    if (xhr && Date.now() - last > SILENT) {
      console.log(
        `[follow] ${player.name}: nothing for ${Math.round(
          (Date.now() - last) / 1000,
        )} s, reconnecting`,
      );
      lost();
      again();
    }
  }, 5000);
  streams[player.dev] = () => {
    stopped = true;
    xhr?.abort();
    if (retry) {
      clearTimeout(retry);
    }
    if (watchdog) {
      clearInterval(watchdog);
    }
  };
  console.log(`[follow] watching ${player.name} at ${player.address}`);
  connect();
}

function stopWatching(dev: string) {
  streams[dev]?.();
  delete streams[dev];
  delete seen[dev];
}

function got(player: Player, kind: string, message: any) {
  const s = seen[player.dev];
  if (!s) {
    return;
  }
  if (kind === 'queue') {
    s.queue = Array.isArray(message.queue) ? message.queue : [];
    s.queueSeq = message.queue_seq ?? null;
    if (player.dev === followedDev) {
      notify();
    }
    return;
  }
  if (kind !== 'state') {
    return;
  }
  // it follows another player itself: that one followed instead (this phone: none, the music is here)
  const owner = message.owner;
  if (player.dev === followedDev && owner && owner !== player.dev) {
    if (owner === phoneId()) {
      console.log(
        `[follow] ${player.name} follows this phone: no longer following it`,
      );
      unfollow();
      return;
    }
    const real = Object.values(players).find(p => p.dev === owner);
    if (real) {
      console.log(
        `[follow] ${player.name} follows ${real.name}: following ${real.name}`,
      );
      follow(real);
      return;
    }
  }
  const before = s.state;
  s.state = { ...message, _received: Date.now() / 1000 };
  if (!before || before.state !== message.state) {
    console.log(
      `[follow] ${player.name} is ${message.state}${
        message.owner && message.owner !== player.dev
          ? ` (following ${message.owner})`
          : ''
      }${player.dev === followedDev ? ', followed' : ''}`,
    );
  }
  if (
    player.dev === followedDev ||
    !!before?.together?.on !== !!message.together?.on
  ) {
    notify();
  }
  if (
    message.state === 'playing' &&
    (!message.owner || message.owner === player.dev) && // (a follower: not the music)
    (!before || before.state !== 'playing')
  ) {
    started[player.dev] = Date.now();
    startedPlaying(player, !before);
  }
}

// The rule: with Follow the LAN players on, a player of the group that starts playing is followed; one already
// playing when first seen, only when this phone is idle (neither following nor playing)
async function startedPlaying(player: Player, firstSeen: boolean) {
  if (!followOn || !player.control || player.dev === followedDev) {
    return;
  }
  if (firstSeen) {
    if (followedDev) {
      console.log(
        `[follow] ${player.name} was playing when found: not followed (following another)`,
      );
      return;
    }
    const { roomOf, sameRoom, sonosPlaying, sonosRoom } = require('./sonos');
    const theirs = roomOf(seen[player.dev]?.state?.output?.output_id);
    if (sonosPlaying() && !sameRoom(sonosRoom(), theirs)) {
      console.log(
        `[follow] ${
          player.name
        } was playing when found: not followed (this device plays on ${sonosRoom()})`,
      );
      return;
    }
    try {
      if ((await TrackPlayer.getPlaybackState()).state === State.Playing) {
        console.log(
          `[follow] ${player.name} was playing when found: not followed (this device plays)`,
        );
        return;
      }
    } catch {
      // (not set up: idle)
    }
  }
  console.log(`[follow] ${player.name} started playing: followed`);
  follow(player);
}

// Discovery, and the setting: started once (App.tsx), on the LAN

let zeroconf: Zeroconf | null = null;

// its IPv4 address, else its .local name (iOS may resolve a service to IPv6 link-local addresses only)
function addressOf(service: Service): string | null {
  const host =
    (service.ipv4 || [])[0] ||
    (service.host ? String(service.host).replace(/\.$/, '') : '');
  return host && service.port ? `http://${host}:${service.port}` : null;
}

// a service as Bonjour gave it, for the log: what is found around us
const described = (service: Service) => {
  const txt: Record<string, any> = service.txt || {};
  return `"${service.name}" host ${service.host || '-'} ipv4 [${(
    service.ipv4 || []
  ).join(', ')}] ipv6 [${(service.ipv6 || []).join(', ')}] port ${
    service.port || '-'
  } txt ${JSON.stringify(txt)}`;
};

export function startFollowing(lan: boolean) {
  if (!lan) {
    zeroconf?.stop();
    zeroconf?.removeDeviceListeners();
    zeroconf = null;
    for (const dev of Object.keys(streams)) {
      stopWatching(dev);
    }
    if (followedPlayer?.room) {
      // a Sonos room going on by itself: no Bonjour service brings it back, as a player's does; found again by
      // rooms.ts once back on the LAN, if it still plays
      console.log(
        `[follow] ${followedPlayer.name}: off the LAN: no longer followed`,
      );
      followedDev = null;
      followedPlayer = null;
    }
    players = {};
    notify();
    return;
  }
  if (zeroconf) {
    return;
  }
  clientReady().then(() => startScan());
}

function startScan() {
  if (zeroconf) {
    return;
  }
  readSwitch(FOLLOW, false).then(on => {
    followOn = on;
    console.log(
      `[follow] follow the LAN players ${on ? 'on' : 'off'} (Settings…)`,
    );
    update();
  });
  onSwitch(FOLLOW, on => {
    followOn = on;
    console.log(`[follow] follow the LAN players ${on ? 'on' : 'off'}`);
    update();
    notify();
  });
  try {
    zeroconf = new Zeroconf();
  } catch (e: any) {
    console.warn(`[follow] no Bonjour: ${e?.message || e}`);
    return;
  }
  zeroconf.on('start', () =>
    console.log(`[follow] looking for players (_${PLAYER_TYPE}._tcp)`),
  );
  zeroconf.on('found', (name: string) =>
    console.log(`[follow] Bonjour found "${name}", resolving`),
  );
  zeroconf.on('resolved', (service: Service) => {
    const where = addressOf(service);
    const txt = service.txt || {};
    const own = !!txt.dev && txt.dev === phoneId();
    console.log(
      `[follow] Bonjour resolved ${described(service)}${
        own
          ? ': this device itself'
          : !txt.dev
          ? ': no dev in its TXT, left out'
          : !where
          ? ': no address, left out'
          : ''
      }`,
    );
    if (!where || !txt.dev || own) {
      return; // (this phone's own player: server.ts)
    }
    const player: Player = {
      key: service.name,
      dev: txt.dev,
      name: txt.name || service.name.replace(/\s*\([0-9a-f]+\)$/i, ''),
      address: where,
      control: txt.control === '1',
      phone: txt.version === 'mobile',
    };
    const before = players[service.name];
    if (
      before &&
      (service.ipv4 || []).some(
        ip => before.address === `http://${ip}:${service.port}`,
      )
    ) {
      player.address = before.address;
    }
    players = { ...players, [service.name]: player };
    if (!before) {
      console.log(`[follow] found the player of ${player.name} at ${where}`);
    }
    if (
      before &&
      (before.address !== where || before.control !== player.control)
    ) {
      stopWatching(player.dev);
    }
    if (player.dev === followedDev) {
      followedPlayer = player;
    }
    update();
    notify();
  });
  zeroconf.on('remove', (name: string) => {
    const gone = players[name];
    console.log(
      `[follow] Bonjour lost "${name}"${gone ? ` (${gone.address})` : ''}`,
    );
    if (gone) {
      const rest = { ...players };
      delete rest[name];
      players = rest;
      if (gone.dev !== followedDev) {
        stopWatching(gone.dev);
      }
      notify();
    }
  });
  zeroconf.on('error', (e: any) =>
    console.warn(`[follow] Bonjour: ${e?.message || e}`),
  );
  zeroconf.scan({
    type: PLAYER_TYPE,
    protocol: 'tcp',
    domain: 'local.',
  } as any);
}
