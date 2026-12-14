// The levels of the song playing, worked out ahead by the library (GET /levels, cutemusic/levels.py): the phone's
// player gives none. Read at the playing position, extrapolated between the player's progress reports.

import { useCallback, useEffect, useRef } from 'react';
import { sonosPosition, sonosRoom } from './sonos';
import TrackPlayer from 'react-native-track-player';
import {
  followed,
  followedLevelsJson,
  knownLibraries,
  players_,
  refOf,
  followedPosition,
  useFollowed,
} from './follow';
import { useNowPlaying, useNowTrack } from './now';

import { isLocal, localLevels, sameSong } from './local';
import { savedEntry, savedLevels } from './saved';
import { QueuedTrack, libraryOf } from './player';
import { Library, withClient } from './protocol';

export type Levels = {
  interval: number; // ms a frame
  frames: number;
  rms: Uint8Array; // L R a frame: -dB x 2
  peak: Uint8Array;
  bands: number;
  low: number;
  high: number;
  spectrum: Uint8Array; // bands a frame: -dB x 2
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

// A library's levels of its song (GET /levels: worked out there ahead), null when it has none or is not reached
// (away from home: not waited for long)
async function libraryLevels(
  library: Library,
  rel: string,
): Promise<any | null> {
  if (!library.endpoints.includes('levels')) {
    return null;
  }
  return getJson(
    withClient(`${library.address}/levels?path=${encodeURIComponent(rel)}`),
    4000,
  );
}

async function getJson(url: string, timeout: number): Promise<any | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  try {
    const response = await fetch(url, { signal: abort.signal });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The phone's own song: its levels from a library on the LAN that has it too, worked out there already (the song
// it was played instead of, player.ts fromHere; else the same song in a library known; else an AG CuteMusic player
// on the LAN that has it, found by its tags: GET /player/levels?ref=, cutemusic/sync.py; phones answer by index
// only), else worked out here (some seconds a song, on a slow phone more)
async function ownLevels(track: QueuedTrack): Promise<any | null> {
  const origin = track.origin;
  const originLibrary = origin ? libraryOf(origin) : undefined;
  if (origin && originLibrary && !isLocal(originLibrary)) {
    const data = await libraryLevels(originLibrary, origin.rel);
    if (data) {
      return data;
    }
  }
  for (const library of knownLibraries()) {
    if (
      library === originLibrary ||
      isLocal(library) ||
      library.kind === 'saved' ||
      !library.endpoints.includes('levels') ||
      !library.tracks
    ) {
      continue;
    }
    const same = library.tracks.find(t => sameSong(track.source, t));
    if (same) {
      const data = await libraryLevels(library, same.rel);
      if (data) {
        console.log(`[levels] ${track.title}: from ${library.name}`);
        return data;
      }
    }
  }
  const ref = JSON.stringify(refOf(libraryOf(track), track.source));
  for (const player of players_()) {
    const data = await getJson(
      `${player.address}/player/levels?ref=${encodeURIComponent(ref)}`,
      8000,
    );
    if (data) {
      console.log(`[levels] ${track.title}: from the player ${player.name}`);
      return data;
    }
  }
  return localLevels(track.source);
}

// From the library on the LAN (GET /levels), or for the phone's own songs from one that has them too, else worked
// out on the phone (local.ts)
// A queued song's levels as their JSON (/levels'), for the players following this phone (server.ts): from the
// phone (its own songs, the saved ones) or the song's library
export async function rawLevels(track: QueuedTrack): Promise<any | null> {
  const library = libraryOf(track);
  if (!library) {
    return null;
  }
  const savedFrom = library.kind === 'saved' ? library.savedFrom! : library.id;
  try {
    if (isLocal(library)) {
      return await ownLevels(track);
    }
    if (savedEntry(savedFrom, track.rel) || library.kind === 'saved') {
      return await savedLevels(savedFrom, track.rel);
    }
    return await libraryLevels(library, track.rel);
  } catch {
    return null;
  }
}

export function fetchLevels(track: QueuedTrack): Promise<Levels | null> {
  const id = String(track.id);
  let found = cache.get(id);
  if (!found) {
    const library = libraryOf(track);
    if (!library) {
      // its library not loaded yet (a queue restored at start): asked again later, nothing kept
      return Promise.resolve(null);
    }
    const started = Date.now();
    const savedFrom =
      library.kind === 'saved' ? library.savedFrom! : library.id;
    found = (
      isLocal(library)
        ? ownLevels(track)
        : savedEntry(savedFrom, track.rel) || library.kind === 'saved'
        ? savedLevels(savedFrom, track.rel)
        : libraryLevels(library, track.rel)
    )
      .then(toLevels)
      .catch(() => null);
    found.then(levels =>
      console.log(
        levels
          ? `[levels] ${track.title}: ${levels.frames} frames, ${(
              (levels.frames * levels.interval) /
              1000
            ).toFixed(1)}s of ${Math.round(track.duration || 0)}s, in ${(
              (Date.now() - started) /
              1000
            ).toFixed(1)}s`
          : `[levels] ${track.title}: none (${
              isLocal(library)
                ? 'not worked out on the phone'
                : 'the library has no /levels'
            })`,
      ),
    );
    cache.set(id, found);
    // none: not kept, so the poll asks again (a song worked out on the phone may fail once, then succeed)
    found.then(levels => {
      if (!levels && cache.get(id) === found) {
        setTimeout(() => cache.get(id) === found && cache.delete(id), 10000);
      }
    });
    while (cache.size > 6) {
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
  // the playing position: as last reported, plus the time since; a report a little off is eased in (SLEW), not
  // jumped to (the meters kicked once a second), a seek or a resume taken at once
  const clock = useRef({ position: 0, at: 0, drift: 0 });
  useEffect(() => {
    let live = true;
    levels.current = null;
    pastEnd.current = false;
    if (track && followed()) {
      // the followed player's (GET /player/levels?index=): this phone may not have the song
      followedLevelsJson(followedIndex).then(
        data => live && (levels.current = toLevels(data)),
      );
    } else if (track) {
      fetchLevels(track).then(found => live && (levels.current = found));
      // the next one's ahead (worked out on the library while this one plays)
      TrackPlayer.getActiveTrackIndex().then(async index => {
        const queue = await TrackPlayer.getQueue();
        const following =
          index !== undefined
            ? (queue[index + 1] as QueuedTrack | undefined)
            : undefined;
        if (live && following) {
          fetchLevels(following);
        }
      });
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
      // no levels yet (the song's library loaded after it was queued): asked again
      if (live && !levels.current && track && !followed()) {
        const found = await fetchLevels(track);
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
  }, [playing, track]);
  return useCallback(() => {
    if (!playingNow.current || !levels.current || !clock.current.at) {
      return null;
    }
    const seconds = positionAt(clock.current, Date.now());
    const frame = frameAt(levels.current, seconds);
    if (!frame && !pastEnd.current) {
      // (once a song) playing beyond what was worked out: the meters stop here
      pastEnd.current = true;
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
