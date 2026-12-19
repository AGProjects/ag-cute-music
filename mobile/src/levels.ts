// The levels of the song playing, worked out ahead by the library (GET /levels, cutemusic/levels.py): the phone's
// player gives none. Read at the playing position, extrapolated between the player's progress reports.

import { useCallback, useEffect, useRef, useState } from 'react';
import { sonosPosition, sonosRoom } from './sonos';
import TrackPlayer from 'react-native-track-player';
import {
  followed,
  followedTrack,
  knownLibraries,
  players_,
  refOf,
  followedPosition,
  useFollowed,
} from './follow';
import { useNowPlaying, useNowTrack } from './now';

import { foundLibraries } from './discovery';
import { isDownloaded, isPodcast } from './episodes';
import { isLocal, localCopy, localLevels, sameSong } from './local';
import { podcastLevels } from './podcasts';
import { savedEntry, savedLevels } from './saved';
import { useWaiting } from './waiting';
import { QueuedTrack, libraryOf } from './player';
import { Library, withClient } from './protocol';
import { settings } from './settings';

export type Levels = {
  interval: number; // ms a frame
  frames: number;
  rms: Uint8Array; // L R a frame: -dB x 2
  peak: Uint8Array;
  bands: number;
  low: number;
  high: number;
  spectrum: Uint8Array; // bands a frame: -dB x 2
  partial?: boolean; // still being worked out: frames grows (grown)
};

declare function atob(data: string): string; // (Hermes has it; the types do not)

export const FLOOR = -60;
export const SPECTRUM_FLOOR = -90;

function decode(text: string): Uint8Array {
  const binary = atob(text || '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const cache = new Map<string, Promise<Levels | null>>(); // by track id; a few kept

function toLevels(data: any): Levels | null {
  return data && data.frames
    ? {
        interval: data.interval,
        frames: data.frames,
        rms: decode(data.rms),
        peak: decode(data.peak),
        bands: data.bands,
        low: data.low,
        high: data.high,
        spectrum: decode(data.spectrum),
      }
    : null;
}

// The levels being worked out on this phone, by track id: the meters go by them meanwhile
const growing = new Map<string, Levels>();

// part (the frames after those it has) added to a song's growing levels
function grown(id: string, part: any) {
  const add = toLevels(part);
  if (!add) {
    return;
  }
  const g = growing.get(id);
  if (!g) {
    growing.set(id, { ...add, partial: true });
    return;
  }
  const join = (a: Uint8Array, used: number, b: Uint8Array) => {
    let to = a;
    if (used + b.length > a.length) {
      to = new Uint8Array(Math.max(used + b.length, a.length * 2));
      to.set(a.subarray(0, used));
    }
    to.set(b, used);
    return to;
  };
  g.rms = join(g.rms, g.frames * 2, add.rms);
  g.peak = join(g.peak, g.frames * 2, add.peak);
  g.spectrum = join(g.spectrum, g.frames * g.bands, add.spectrum);
  g.frames += add.frames;
}

// For a player following this phone (server.ts GET /player/live, as cutemusic/sync.py's): the levels of what plays here
// from frame first on, those known so far; null: none yet
const LIVE_FRAMES = 1200;
declare function btoa(data: string): string;
export async function liveLevels(track: QueuedTrack, first: number) {
  const id = String(track.id);
  const known =
    growing.get(id) ||
    (await Promise.race([cache.get(id), Promise.resolve(null)]));
  if (!known || first >= known.frames) {
    return null;
  }
  const end = Math.min(known.frames, first + LIVE_FRAMES) * 2;
  const text = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes.subarray(first * 2, end)));
  return {
    interval: known.interval,
    first,
    rms: text(known.rms),
    peak: text(known.peak),
  };
}

// Following, nobody having the song's levels: those the followed player measures as it plays, the next moments' asked
// each second. null: none (yet, or a version that does not tell them)
let heard: { id: string; levels: Levels } | null = null;
async function heardLive(track: QueuedTrack): Promise<Levels | null> {
  const f = followed();
  if (!f || f.player.room) {
    return null;
  }
  const id = String(track.id);
  const now = heard?.id === id ? heard.levels : null;
  const from = Math.max(
    0,
    Math.floor((followedPosition() * 1000) / (now?.interval || 50)) - 10,
  );
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 4000);
  try {
    const response = await fetch(
      `${f.player.address}/player/live?from=${from}`,
      { signal: abort.signal },
    );
    const told = response.ok ? await response.json() : null;
    if (!told?.rms || told.song !== f.queue[f.index]?.rel) {
      return now;
    }
    const rms = decode(told.rms);
    const peak = decode(told.peak);
    const frames = Math.max(now?.frames || 0, told.first + rms.length / 2);
    const merged = (before: Uint8Array | undefined, add: Uint8Array) => {
      const all =
        before && before.length >= frames * 2
          ? before
          : new Uint8Array(frames * 2 + LIVE_FRAMES * 2).fill(120); // (120: silence, not told)
      if (before && all !== before) {
        all.set(before);
      }
      all.set(add, told.first * 2);
      return all;
    };
    if (!now) {
      console.log(`[levels] ${track.title}: live from ${f.player.name}`);
    }
    const levels: Levels = {
      interval: told.interval,
      frames,
      rms: merged(now?.rms, rms),
      peak: merged(now?.peak, peak),
      bands: 0,
      low: 0,
      high: 0,
      spectrum: new Uint8Array(0),
      partial: true,
    };
    heard = { id, levels };
    searchOf(track).live = f.player.name;
    return levels;
  } catch {
    return now;
  } finally {
    clearTimeout(timer);
  }
}

// Where a song's levels were looked for and come from, for the meters' "i" (VUMeter.tsx: LevelsInfo): by track id;
// a few kept
export type Search = {
  title: string;
  started: number; // ms
  done: boolean; // looked everywhere once
  found: boolean;
  now: string; // who is asked now
  tried: string[]; // "who: why not", of the last look
  from?: string; // who had them
  took?: number; // s until they were there
  length?: number; // s of the song they cover
  ended?: string; // found, but the song plays past them
  moving?: boolean; // the meters go by those worked out so far
  live?: string; // ...or by those the player of this name measures as it plays
};
const searches = new Map<string, Search>();
const watchers = new Set<() => void>();
const told = () => watchers.forEach(watcher => watcher());

const SLOW = 5000; // ms looked for before it is told
const AGAIN = 30000; // ms until a song nobody has the levels of is looked for again
const ASK = 10000; // ms a library or a player is given (it may work them out first)
const QUICK = 1500; // ms the other players have before the levels are worked out here meanwhile
const ASK_SOURCE = 30000; // ms the player the song comes from is given

function searchOf(track: QueuedTrack): Search {
  const id = String(track.id);
  let search = searches.get(id);
  if (!search) {
    search = {
      title: track.title || track.rel,
      started: Date.now(),
      done: false,
      found: false,
      now: '',
      tried: [],
    };
    searches.set(id, search);
    while (searches.size > 12) {
      searches.delete(searches.keys().next().value as string);
    }
  }
  return search;
}

// What is known of track's levels, and whether the meters have nothing to show for it (dead; not while it is only
// just being looked for)
export function useLevelsInfo(track?: QueuedTrack): {
  search?: Search;
  dead: boolean;
} {
  const [, setTick] = useState(0);
  const id = track ? String(track.id) : '';
  useEffect(() => {
    const watcher = () => setTick(t => t + 1);
    watchers.add(watcher);
    const timer = setTimeout(watcher, SLOW + 200);
    return () => {
      watchers.delete(watcher);
      clearTimeout(timer);
    };
  }, [id]);
  const search = searches.get(id);
  const works = !search || search.moving || (search.found && !search.ended);
  return {
    search,
    dead:
      !works &&
      (search.done || !!search.ended || Date.now() - search.started > SLOW),
  };
}

// The meters' lamps off (VUMeter.tsx, Amp.tsx): nobody has the levels of the song, or they ended (a needle at rest
// would be silence). Not while it is not heard yet (waiting.ts)
export function useUnlit(track?: QueuedTrack): boolean {
  const { dead } = useLevelsInfo(track);
  const waiting = useWaiting();
  return !!track && dead && !waiting?.busy;
}

// Where the levels of track come from, in a line (Info: playingInfo.ts)
export function levelsTold(track: QueuedTrack): string {
  const search = searches.get(String(track.id));
  return !search
    ? 'Not looked for (no meter shown yet)'
    : search.found
    ? `${search.from || 'Found'}${search.ended ? `: ${search.ended}` : ''}`
    : search.moving
    ? search.live
      ? `Live from ${search.live}, as it plays`
      : 'Worked out on this phone as it plays'
    : search.done
    ? `None: ${search.tried.join('; ')}`
    : `Looked for: ${search.now || '…'}`;
}

// Looked for again now (the meters' poll, within a second)
export function retryLevels(track: QueuedTrack) {
  cache.delete(String(track.id));
  searches.delete(String(track.id));
  told();
}

// The JSON at url; throws why not, in plain words
async function getJson(url: string, timeout: number): Promise<any> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  let response: Response;
  try {
    response = await fetch(url, { signal: abort.signal });
    if (response.ok) {
      const data = await response.json();
      if (data?.frames) {
        return data;
      }
    }
  } catch (e: any) {
    throw new Error(
      abort.signal.aborted
        ? `no answer in ${timeout / 1000} s`
        : `not reached (${e?.message || e})`,
    );
  } finally {
    clearTimeout(timer);
  }
  throw new Error(
    response.status === 404
      ? 'does not have them'
      : response.ok
      ? 'empty answer'
      : `HTTP ${response.status}`,
  );
}

// The levels of a song, wherever they are; what was tried told in search. In turn: where the song comes from (its
// library, the saved copy, the player that handed it over), the other libraries read that have the same song; then
// all at once the libraries on the LAN (by its tags), the players, the one followed (index: in its queue), and,
// when none is quick, worked out here if the song, or a copy of it, is this phone's
async function find(
  track: QueuedTrack,
  search: Search,
  index?: number,
): Promise<any | null> {
  const tried: string[] = [];
  const began = Date.now();
  let from = ''; // the first that had them
  const attempt = async (who: string, get: () => Promise<any>) => {
    search.now = who;
    told();
    try {
      const data = await get();
      if (data?.frames) {
        from = from || who;
        console.log(`[levels] ${search.title}: from ${who}`);
        return data;
      }
      tried.push(`${who}: none`);
    } catch (e: any) {
      tried.push(`${who}: ${e?.message || e}`);
    }
    return null;
  };
  const fromLibrary = (library: Library, rel: string) =>
    library.endpoints.includes('levels')
      ? attempt(library.name, () =>
          getJson(
            withClient(
              `${library.address}/levels?path=${encodeURIComponent(rel)}`,
            ),
            ASK,
          ),
        )
      : (tried.push(`${library.name}: does not share levels`), null);
  const look = async () => {
    const f = index !== undefined ? followed() : null;
    let data: any | null = null;
    const library = libraryOf(track);
    const own = isLocal(library);
    if (isPodcast(library) && (!f || f.player.room)) {
      return attempt('worked out on this phone', () =>
        podcastLevels(track.source, part => grown(String(track.id), part)),
      );
    }
    if (library && !own) {
      const savedFrom =
        library.kind === 'saved' ? library.savedFrom! : library.id;
      if (savedEntry(savedFrom, track.rel)) {
        data = await attempt('the copy saved on this phone', () =>
          savedLevels(savedFrom, track.rel),
        );
      }
      if (!data && library.kind !== 'saved') {
        data = await fromLibrary(library, track.rel);
      }
    }
    // its library not loaded in this run (a queue kept from before): asked at its address all the same
    if (!library && !f && /^https?:/.test(track.library || '')) {
      data = await attempt(track.library.replace(/^https?:\/\//, ''), () =>
        getJson(
          withClient(
            `${track.library}/levels?path=${encodeURIComponent(track.rel)}`,
          ),
          ASK,
        ),
      );
    }
    // handed over by a player: streamed from it, its levels there too
    const source = String(track.url || '').match(
      /^(https?:\/\/([^/]+)\/queue\/[^/]+)\/file\?(.*)$/,
    );
    if (!data && source) {
      const from = players_().find(p => p.address.includes(source[2]));
      data = await attempt(from?.name || source[2], () =>
        getJson(`${source[1]}/levels?${source[3]}`, ASK_SOURCE),
      );
    }
    // this phone's copy played instead of the library's song (player.ts fromHere)
    const origin = track.origin;
    const originLibrary = origin ? libraryOf(origin) : undefined;
    if (!data && origin && originLibrary && !isLocal(originLibrary)) {
      data = await fromLibrary(originLibrary, origin.rel);
    }
    if (data) {
      return data;
    }
    for (const other of knownLibraries()) {
      if (
        other === originLibrary ||
        other === library ||
        isLocal(other) ||
        other.kind === 'saved' ||
        !other.endpoints.includes('levels') ||
        !other.tracks
      ) {
        continue;
      }
      const same = other.tracks.find(t => sameSong(track.source, t));
      data = same ? await fromLibrary(other, same.rel) : null;
      if (data) {
        return data;
      }
    }
    // everybody else, all at once (one asleep does not hold the others up): the libraries on the LAN by the song's
    // tags (always on, their levels worked out ahead: the first to answer), the players, the one followed
    const {
      library_id,
      rel: path,
      fp,
    } = f?.queue[index!] || refOf(library, track.source);
    const ref = encodeURIComponent(
      JSON.stringify({ library_id, rel: path, fp }),
    );
    const asks: [string, string, number][] = [
      ...foundLibraries().map((l): [string, string, number] => [
        l.name,
        withClient(`${l.address}/levels?ref=${ref}`),
        ASK,
      ]),
      ...players_().map((player): [string, string, number] =>
        player.dev === f?.player.dev
          ? [
              player.name,
              `${player.address}/player/levels?index=${index}`,
              ASK_SOURCE,
            ]
          : [player.name, `${player.address}/player/levels?ref=${ref}`, ASK],
      ),
    ];
    // this phone's: its own song, or its copy of it
    const here = async () => {
      if (isPodcast(library)) {
        // (an episode the followed player streams: read here too, for its levels)
        return attempt('worked out on this phone', () =>
          podcastLevels(track.source, part => grown(String(track.id), part)),
        );
      }
      const copy =
        own || (!library && !f && track.source?.mediaId)
          ? track.source
          : (await localCopy(track.source).catch(() => null))?.track;
      if (!copy) {
        tried.push('this phone: does not have the song, cannot work them out');
        return null;
      }
      return attempt('worked out on this phone', () =>
        localLevels(copy, part => grown(String(track.id), part)),
      );
    };
    if (!asks.length) {
      return here();
    }
    return new Promise<any | null>(resolve => {
      let left = asks.length; // those not answered yet
      let begun = false;
      let hereDone = false;
      let over = false;
      const end = (found: any | null) => {
        if (!over && (found || (!left && hereDone))) {
          over = true;
          resolve(found);
        }
      };
      // none of them quick, or none has them: worked out here meanwhile
      const begin = () => {
        if (!begun && !over) {
          begun = true;
          here()
            .catch(() => null)
            .then(found => {
              hereDone = true;
              end(found);
            });
        }
      };
      const timer = setTimeout(begin, QUICK);
      asks.forEach(([who, url, timeout]) =>
        attempt(who, () => getJson(url, timeout)).then(found => {
          left -= 1;
          end(found);
          if (!left) {
            clearTimeout(timer);
            begin();
          }
        }),
      );
    });
  };
  const data = await look().catch((e: any) => {
    tried.push(String(e?.message || e));
    return null;
  });
  growing.delete(String(track.id));
  search.moving = false;
  search.tried = tried;
  search.found = !!data;
  if (data) {
    search.from = from;
    search.took = (Date.now() - began) / 1000;
    search.length = (data.frames * data.interval) / 1000;
  }
  search.done = true;
  search.now = '';
  if (!data) {
    console.warn(
      `[levels] ${search.title}: NONE, meters dead (${tried.join('; ')})`,
    );
  }
  told();
  return data;
}

// A queued song's levels as their JSON (/levels'), for the players following this phone (server.ts)
export async function rawLevels(track: QueuedTrack): Promise<any | null> {
  return find(track, searchOf(track));
}

// A song's levels for another player looking around (server.ts, by ref): only this phone's own or saved here,
// nobody else asked (no loops)
export async function hereLevels(track: QueuedTrack): Promise<any | null> {
  const library = libraryOf(track);
  if (!library) {
    return null;
  }
  if (isLocal(library)) {
    return localLevels(track.source).catch(() => null);
  }
  if (isPodcast(library)) {
    return isDownloaded(track.rel)
      ? podcastLevels(track.source, () => {}).catch(() => null)
      : null;
  }
  return savedLevels(
    library.kind === 'saved' ? library.savedFrom! : library.id,
    track.rel,
  );
}

// index: the song's in the queue of the player followed
export function fetchLevels(
  track: QueuedTrack,
  index?: number,
): Promise<Levels | null> {
  const id = String(track.id);
  let found = cache.get(id);
  if (!found) {
    const search = searchOf(track);
    if (
      index === undefined &&
      !libraryOf(track) &&
      !/^https?:/.test(track.library || '') &&
      !/\/queue\/[^/]+\/file\?|^shown:/.test(String(track.url || '')) &&
      Date.now() - search.started < SLOW
    ) {
      // its library not loaded yet (a queue restored at start): asked again soon, then looked for elsewhere
      search.now = 'its library (not loaded yet)';
      return Promise.resolve(null);
    }
    const started = Date.now();
    found = find(track, search, index)
      .then(toLevels)
      .catch(() => null);
    found.then(
      levels =>
        levels &&
        console.log(
          `[levels] ${track.title}: ${levels.frames} frames, ${(
            (levels.frames * levels.interval) /
            1000
          ).toFixed(1)}s of ${Math.round(track.duration || 0)}s, in ${(
            (Date.now() - started) /
            1000
          ).toFixed(1)}s`,
        ),
    );
    cache.set(id, found);
    // none: not kept for long, so the poll asks again (a player asleep, a library away may be back)
    found.then(levels => {
      if (!levels && cache.get(id) === found) {
        setTimeout(() => cache.get(id) === found && cache.delete(id), AGAIN);
      }
    });
    while (cache.size > 10) {
      cache.delete(cache.keys().next().value as string);
    }
  }
  return found;
}

export type Frame = {
  rms: [number, number];
  peak: [number, number];
  spectrum: number[] | null;
  low: number;
  high: number;
};

export function frameAt(levels: Levels, seconds: number): Frame | null {
  const exact = (seconds * 1000) / levels.interval;
  const index = Math.floor(exact);
  if (index < 0 || index >= levels.frames) {
    return null;
  }
  const db = (b: number, floor: number) => Math.max(floor, -b / 2);
  // the RMS eased between this frame and the next (the needles follow a line, not 50 ms steps); peaks as they are
  const after = Math.min(index + 1, levels.frames - 1);
  const part = exact - index;
  const rms = (c: number) =>
    db(levels.rms[index * 2 + c], FLOOR) * (1 - part) +
    db(levels.rms[after * 2 + c], FLOOR) * part;
  const spectrum: number[] = [];
  for (let i = 0; i < levels.bands; i++) {
    spectrum.push(
      db(levels.spectrum[index * levels.bands + i] ?? 255, SPECTRUM_FLOOR),
    );
  }
  return {
    rms: [rms(0), rms(1)],
    peak: [
      db(levels.peak[index * 2], FLOOR),
      db(levels.peak[index * 2 + 1], FLOOR),
    ],
    spectrum: levels.bands ? spectrum : null,
    low: levels.low,
    high: levels.high,
  };
}

// The levels of the songs after the one playing, found while it plays: there from their first second. One after the
// other; those found already cost nothing
const AHEAD = 2; // songs
const AHEAD_AGAIN = 45; // s before the end of a song: those not found yet looked for once more
async function findAhead(current: () => boolean) {
  try {
    const f = followed();
    const queue = f
      ? f.queue
      : ((await TrackPlayer.getQueue()) as QueuedTrack[]);
    const index: number | undefined = f
      ? f.index
      : await TrackPlayer.getActiveTrackIndex();
    if (index === undefined || index < 0) {
      return;
    }
    const repeat = f
      ? !!f.state.repeat
      : await settings.get('player/repeat', false);
    for (let step = 1; step <= AHEAD && current(); step++) {
      let at: number = index + step;
      if (at >= queue.length && repeat) {
        at %= queue.length;
      }
      if (at >= queue.length || at === index) {
        return;
      }
      const next = f
        ? followedTrack(f.queue[at], at)
        : (queue[at] as QueuedTrack);
      // (an episode streamed: when it plays, its host asked for one at a time)
      if (
        next &&
        (f || !isPodcast(libraryOf(next)) || isDownloaded(next.rel))
      ) {
        await fetchLevels(next, f ? at : undefined);
      }
    }
  } catch {
    // (no queue yet)
  }
}

const SLEW = 400; // ms a small difference with the player's position is eased in over
const JUMP = 0.25; // s: more is a seek, a resume, another song: taken at once

const positionAt = (
  c: { position: number; at: number; drift: number },
  now: number,
) =>
  c.position + (now - c.at) / 1000 + c.drift * Math.min(1, (now - c.at) / SLEW);

// The frame playing now, for the meters' animation (a ref: read each frame, no re-render): null while
// paused, stalled, or with no levels (an older library, GStreamer missing there)
export function useLiveLevels() {
  const track = useNowTrack();
  const { playing } = useNowPlaying();
  const follow = useFollowed(); // following a player on the LAN: its levels and position (follow.ts)
  const followedIndex = follow ? follow.index : -1;
  const levels = useRef<Levels | null>(null);
  const playingNow = useRef(false);
  const pastEnd = useRef(false);
  playingNow.current = !!playing;
  const trackNow = useRef(track);
  trackNow.current = track;
  // the playing position: as last reported, plus the time since; a report a little off is eased in (SLEW), not
  // jumped to (the meters kicked once a second), a seek or a resume taken at once
  const clock = useRef({ position: 0, at: 0, drift: 0 });
  useEffect(() => {
    let live = true;
    levels.current = null;
    pastEnd.current = false;
    if (track) {
      // (following: in the followed player's queue)
      const mine = fetchLevels(
        track,
        followed() ? followedIndex : undefined,
      ).then(found => {
        if (live) {
          levels.current = found || levels.current; // (none: those told live stay)
        }
      });
      // then the next ones', not waiting long for this one's
      Promise.race([
        mine,
        new Promise<void>(resolve => setTimeout(() => resolve(), SLOW)),
      ]).then(() => findAhead(() => live));
    }
    return () => {
      live = false;
    };
  }, [track, followedIndex]);
  useEffect(() => {
    if (!playing) {
      return;
    }
    let live = true;
    let again = false;
    const poll = async () => {
      const { position } = followed()
        ? { position: followedPosition() }
        : sonosRoom()
        ? { position: sonosPosition() }
        : await TrackPlayer.getProgress();
      if (live) {
        const now = Date.now();
        const c = clock.current;
        const guessed = c.at ? positionAt(c, now) : position;
        const off = position - guessed;
        clock.current =
          c.at && Math.abs(off) < JUMP
            ? { position: guessed, at: now, drift: off }
            : { position, at: now, drift: 0 };
      }
      // the next song near: its levels once more, if nobody had them when this one started
      const length = Number(followed()?.state.duration) || track?.duration || 0;
      if (live && !again && length && length - position < AHEAD_AGAIN) {
        again = true;
        findAhead(() => live);
      }
      // following: the player's own as it plays, till the song's whole are there
      if (
        live &&
        track &&
        followed() &&
        (!levels.current || levels.current === heard?.levels)
      ) {
        const before = levels.current;
        const told_ = await heardLive(track);
        if (live && told_ && levels.current === before) {
          levels.current = told_;
        }
      }
      // being worked out on this phone: those so far (growing), until they are all there
      if (live && !levels.current && track) {
        levels.current = growing.get(String(track.id)) || null;
      }
      // no levels yet (the song's library loaded after it was queued, nobody had them): asked again
      if (
        live &&
        track &&
        (!levels.current || levels.current === heard?.levels)
      ) {
        const found = await fetchLevels(
          track,
          followed() ? followedIndex : undefined,
        );
        if (live && found) {
          levels.current = found;
        }
      }
    };
    poll();
    const timer = setInterval(poll, 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [playing, track, followedIndex]);
  return useCallback(() => {
    if (!playingNow.current || !levels.current || !clock.current.at) {
      return null;
    }
    const seconds = positionAt(clock.current, Date.now());
    const frame = frameAt(levels.current, seconds);
    if (levels.current.partial) {
      // (not yet worked out as far as it plays, started in its middle: told as still looking)
      const search = trackNow.current && searchOf(trackNow.current);
      if (
        search &&
        (!search.done || (search.live && !search.found)) &&
        !!search.moving !== !!frame
      ) {
        search.moving = !!frame;
        told();
      }
      return frame;
    }
    if (!frame && !pastEnd.current) {
      // (once a song) playing beyond what was worked out: the meters stop here
      pastEnd.current = true;
      const worked = (levels.current.frames * levels.current.interval) / 1000;
      const search = trackNow.current && searchOf(trackNow.current);
      if (search && (trackNow.current?.duration || 0) - worked > 3) {
        search.ended = `They end at ${Math.round(
          worked,
        )} s, the song lasts ${Math.round(trackNow.current!.duration!)} s`;
        told();
      }
      console.warn(
        `[levels] at ${seconds.toFixed(1)}s, past the ${(
          (levels.current.frames * levels.current.interval) /
          1000
        ).toFixed(1)}s worked out`,
      );
    }
    return frame;
  }, []);
}
