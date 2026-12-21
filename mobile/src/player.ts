// Playback (react-native-track-player): the songs streamed from the library over HTTP, the queue as the desktop's
// (Play: the group from the song chosen; Play next; Add to queue), shuffle and repeat kept between runs.

import TrackPlayer, {
  AppKilledPlaybackBehavior,
  Capability,
  RepeatMode,
  State,
  Track as PlayerTrack,
  useActiveTrack,
  useIsPlaying,
} from 'react-native-track-player';
import { useEffect, useState } from 'react';
import { AppState, NativeModules, Platform } from 'react-native';

import { isLocal, localCopy, localCover, sameSong, sourceOf } from './local';
import { PODCASTS, isPodcast, keepEpisodes, podcastLibrary } from './episodes';

import {
  Library,
  Track,
  albumArtist,
  clientReady,
  coverUrl,
  displayTitle,
  fileUrl,
  playable,
  withClient,
} from './protocol';
import { playOrder } from './library';
import { settings } from './settings';
import { ui } from './log';
import { sonosPosition, sonosRoom, sonosSeek, sonosToggle } from './sonos';
import {
  Ref,
  command as toFollowed,
  followed,
  followedPosition,
  followedName,
  musicAppOnly,
  offer,
  tellPodcast,
  reachable,
  rememberLibrary,
  sendTracks,
  useFollowed,
} from './follow';
import { useNowPlaying, useNowTrack } from './now';
import { askedFor, playFailed } from './waiting';

// Following a player on the LAN (follow.ts): what is played or queued here goes to its queue, the transport to it
const following = () => !!followed();
const itemsOf = (items: QueuedTrack[]) =>
  items.map(item => ({
    library: libraries.get(item.library),
    track: item.source,
  }));
async function sendItems(
  op: string,
  items: QueuedTrack[],
  args: Record<string, any> = {},
) {
  // (the refs made each with its own library; the phone's own songs offered from here, not the Music app's)
  items = items.map(original);
  const sent = reachable(items, item => item.url as string, args.index);
  if (!sent.list.length) {
    musicAppOnly();
    return { ok: false, error: 'Music app songs only' };
  }
  items = sent.list;
  if (args.index !== undefined) {
    args = { ...args, index: sent.index };
  }
  const refs: any[] = [];
  let source: string | undefined;
  const all = itemsOf(items);
  for (let i = 0; i < all.length; i++) {
    const offered: any = await offer(
      all[i].library,
      [all[i].track],
      [items[i].url],
    );
    refs.push(...offered.refs);
    source = source || offered.source;
  }
  return toFollowed(op, { ...args, refs, ...(source ? { source } : {}) });
}

let ready: Promise<void> | null = null;

export function setupPlayer(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      try {
        await TrackPlayer.setupPlayer({
          autoHandleInterruptions: true,
          // (Android: heard with 1 s of it there, not 2.5; the other two as they are by default, asked for with it)
          ...(Platform.OS === 'android'
            ? { minBuffer: 50, maxBuffer: 50, playBuffer: 1 }
            : {}),
        });
      } catch (e: any) {
        // already set up (a reload in development)
        if (!String(e?.message || e).includes('already')) {
          throw e;
        }
      }
      await TrackPlayer.updateOptions({
        android: {
          appKilledPlaybackBehavior:
            AppKilledPlaybackBehavior.StopPlaybackAndRemoveNotification,
        },
        capabilities: [
          Capability.Play,
          Capability.Pause,
          Capability.SkipToNext,
          Capability.SkipToPrevious,
          Capability.SeekTo,
          Capability.Stop,
        ],
        compactCapabilities: [
          Capability.Play,
          Capability.Pause,
          Capability.SkipToNext,
        ],
        progressUpdateEventInterval: 1,
      });
      await TrackPlayer.setRepeatMode(
        (await settings.get('player/repeat', false))
          ? RepeatMode.Queue
          : RepeatMode.Off,
      );
    })();
  }
  return ready;
}

export type QueuedTrack = PlayerTrack & {
  rel: string;
  library: string;
  source: Track;
  origin?: QueuedTrack; // played from this phone's own copy (fromHere): the song as its library has it
};

// A song as handed to another player or a Sonos room: from its library, not this phone's copy (the origin streams:
// its Wi-Fi may well be better than this phone's)
export const original = (item: QueuedTrack): QueuedTrack => item.origin || item;

const libraries = new Map<string, Library>(); // by address: the queue may mix libraries
export const libraryOf = (
  track: QueuedTrack | undefined | null,
): Library | undefined => {
  if (track?.library === PODCASTS) {
    if (track.source) {
      keepEpisodes([track.source]); // (queued in another run, its show not subscribed to: its cover known again)
    }
    return podcastLibrary;
  }
  return track ? libraries.get(track.library) : undefined;
};

// A library's song as queued (server.ts: songs sent by the players following this phone)
export const queuedOf = (library: Library, t: Track) => toPlayer(library, t);
export const libraryAt = (address: string) => libraries.get(address);

function toPlayer(shown: Library, t: Track): QueuedTrack {
  const library = t.origin || shown; // (a memo shown in another library: played from this device's)
  if (isPodcast(library)) {
    keepEpisodes([t]);
  } else {
    libraries.set(library.address, library);
    rememberLibrary(library);
  }
  const year = t.year ? ` (${t.year})` : '';
  return {
    id: `${library.address}|${t.rel}`,
    url: fileUrl(library, t.rel),
    title: displayTitle(t),
    artist: t.artist || albumArtist(t),
    album: (t.album || '') + year,
    genre: t.genres.join(', '),
    duration: t.duration || undefined,
    artwork: coverUrl(library, t.rel) || undefined,
    rel: t.rel,
    library: library.address,
    // (its own library by address, above: not the origin object, a whole library, through the native player)
    source: t.origin ? { ...t, origin: undefined } : t,
  };
}

// Played on this phone (not a player followed, not a Sonos room): a LAN library's song this phone has too (the same
// tags, local.ts localCopy) played from here, the Wi-Fi left alone once the command came
async function fromHere(items: QueuedTrack[]): Promise<QueuedTrack[]> {
  if (following() || sonosRoom()) {
    return items;
  }
  let swapped = 0;
  const result = await Promise.all(
    items.map(async item => {
      const library = libraries.get(item.library);
      if (!item.source || !library || isLocal(library)) {
        // (a podcast's: its library is not among these)
        return item;
      }
      const copy = await localCopy(item.source).catch(() => null);
      if (!copy) {
        return item;
      }
      swapped++;
      return { ...toPlayer(copy.library, copy.track), origin: item };
    }),
  );
  if (swapped) {
    console.log(
      `[player] ${swapped} of ${items.length} played from this phone's own copies`,
    );
  }
  return result;
}

// Songs kept from before (the queue, the history): their library's URLs with this phone's id, those kept before
// 2.0.0 having none (the library would see an unknown client at this phone's address)
async function identified(items: QueuedTrack[]): Promise<QueuedTrack[]> {
  await clientReady();
  const lan = (url: any) =>
    typeof url === 'string' && /^https?:\/\//.test(url) ? withClient(url) : url;
  return items.map(item =>
    item.library === PODCASTS
      ? // an episode: where it plays from now (downloaded meanwhile, or no more), its host not told this phone's id
        item.source
        ? toPlayer(podcastLibrary, item.source)
        : item
      : {
          ...item,
          url: lan(item.url),
          artwork: lan(item.artwork),
        },
  );
}

function mixed<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

let shuffle = false;
settings.get('player/shuffle', false).then(value => (shuffle = value));
export const isShuffle = () => shuffle;
export function setShuffle(on: boolean) {
  ui('shuffle', on ? 'on' : 'off');
  shuffle = on;
  settings.set('player/shuffle', on);
}

export async function setRepeat(on: boolean) {
  ui('repeat', on ? 'on' : 'off');
  settings.set('player/repeat', on);
  await TrackPlayer.setRepeatMode(on ? RepeatMode.Queue : RepeatMode.Off);
}

// Tracks played from index on: the queue replaced (shuffled after the first one when shuffle is on)
export async function playTracks(
  library: Library,
  tracks: Track[],
  index = 0,
  shuffled = shuffle,
) {
  const chosen = tracks[index];
  if (chosen && isPodcast(library)) {
    // (seconds may pass till it is heard: said from now on)
    askedFor(
      `${library.address}|${chosen.rel}`,
      displayTitle(chosen),
      fileUrl(library, chosen.rel),
    );
  }
  if (following()) {
    ui('play', `${tracks.length} songs on the player followed`);
    const answer = await sendTracks('play_tracks', library, tracks, { index });
    if (isPodcast(library) && answer && !answer.ok) {
      playFailed(`Not played: ${answer.error || 'no answer'}`);
    }
    return;
  }
  try {
    await setupPlayer();
    const first = tracks[index];
    let order = tracks.filter(playable);
    if (!order.length) {
      console.warn(
        `[player] none of the ${tracks.length} songs can be played here`,
      );
      return;
    }
    let start = first && playable(first) ? order.indexOf(first) : 0;
    if (shuffled) {
      const lead = order[start];
      order = [lead, ...mixed(order.filter(t => t !== lead))];
      start = 0;
    }
    const items = await fromHere(order.map(t => toPlayer(library, t)));
    console.log(
      `[player] play ${items.length} from ${start}: ${items[start].url}`,
    );
    await replacing();
    await TrackPlayer.reset();
    await TrackPlayer.add(items);
    if (start > 0) {
      await TrackPlayer.skip(start);
    }
    await TrackPlayer.play();
  } catch (e: any) {
    console.warn(`[player] play failed: ${e?.code || ''} ${e?.message || e}`);
    playFailed(`Cannot play: ${e?.message || e}`);
  }
}

// Added after the one playing (next) or at the end; played at once when nothing is queued
export async function enqueue(
  library: Library,
  tracks: Track[],
  next: boolean,
) {
  ui(next ? 'play next' : 'add to queue', `${tracks.length} songs`);
  if (following()) {
    await sendTracks('enqueue', library, tracks, { next_up: next });
    return;
  }
  await setupPlayer();
  const queue = await TrackPlayer.getQueue();
  const items = await fromHere(
    tracks.filter(playable).map(t => toPlayer(library, t)),
  );
  if (!items.length) {
    return;
  }
  if (!queue.length) {
    await playTracks(library, tracks, 0);
    return;
  }
  const active = await TrackPlayer.getActiveTrackIndex();
  await TrackPlayer.add(
    items,
    next && active !== undefined ? active + 1 : undefined,
  );
}

// What plays and where, for the log: the song, its library, its URL, the output (this device's, a Sonos room, the
// player followed)
export async function playingNow(withUrl = true): Promise<string> {
  try {
    const index = await TrackPlayer.getActiveTrackIndex();
    const track =
      index === undefined
        ? undefined
        : ((await TrackPlayer.getTrack(index)) as QueuedTrack | undefined);
    const room = sonosRoom();
    let output = room ? `Sonos ${room}` : '';
    if (!room) {
      output =
        (await NativeModules.AudioOutput?.current?.().catch(() => null)) ||
        'the default output';
    }
    const where = following()
      ? `the player followed (${followedName()})`
      : output;
    return track
      ? `${track.title}${track.artist ? ` - ${track.artist}` : ''} (${
          index! + 1
        }/${(await TrackPlayer.getQueue()).length}) from ${
          libraryOf(track)?.name || track.library || 'this device'
        } on ${where}${withUrl ? `: ${track.url}` : ''}`
      : `nothing queued, on ${where}`;
  } catch (e: any) {
    return `(not known: ${e?.message || e})`;
  }
}

// Play: from the start again when the song played to its end (the queue's last one: a memo, say), not at its end
export async function resume() {
  try {
    const { state } = await TrackPlayer.getPlaybackState();
    const { position, duration } = await TrackPlayer.getProgress();
    if (state === State.Ended || (duration > 0 && position >= duration - 0.3)) {
      ui('play', 'from the start again (it had ended)');
      await TrackPlayer.seekTo(0);
    }
  } catch {
    // (not set up)
  }
  await TrackPlayer.play();
}

export async function togglePlay(playing: boolean) {
  ui(playing ? 'pause' : 'play', await playingNow());
  if (following()) {
    await toFollowed('toggle');
    return;
  }
  await setupPlayer();
  if (sonosRoom() && (await TrackPlayer.getQueue()).length) {
    await sonosToggle(); // (a Sonos room plays: sonos.ts)
    return;
  }
  if (!playing && !(await TrackPlayer.getQueue()).length && current) {
    // nothing queued: the library shown, from its start (as the browser orders it), shuffled when shuffle is on
    const order = playOrder(current.tracks);
    await playTracks(
      current,
      order,
      shuffle ? Math.floor(Math.random() * order.length) : 0,
    );
    return;
  }
  await (playing ? TrackPlayer.pause() : resume());
}

// Previous: the start of the song after its first seconds, as players do
export async function previous() {
  ui('previous');
  if (following()) {
    await toFollowed('previous');
    return;
  }
  const { position } = sonosRoom()
    ? { position: sonosPosition() }
    : await TrackPlayer.getProgress();
  if (position > 3) {
    if (sonosRoom()) {
      sonosSeek(0);
      return;
    }
    await TrackPlayer.seekTo(0);
  } else {
    await TrackPlayer.skipToPrevious().catch(() => TrackPlayer.seekTo(0));
  }
}

export const next = () => {
  ui('next');
  if (following()) {
    return toFollowed('next');
  }
  return TrackPlayer.skipToNext().catch(() => {});
};

export const seek = (seconds: number) => {
  ui('seek', `${Math.round(seconds)}s`);
  if (following()) {
    return toFollowed('seek', { pos: Math.max(0, seconds) });
  }
  if (sonosRoom()) {
    return sonosSeek(seconds);
  }
  return TrackPlayer.seekTo(seconds);
};

// The phone's own songs have their covers from the native side, later: the lock screen and the notification get
// the playing one's when it starts
export function useLocalArtwork() {
  const track = useActiveTrack() as QueuedTrack | undefined;
  useEffect(() => {
    if (!track || track.artwork || !isLocal(libraryOf(track))) {
      return;
    }
    let live = true;
    localCover(track.source, 512).then(async uri => {
      const index = await TrackPlayer.getActiveTrackIndex();
      if (live && uri && index !== undefined) {
        await TrackPlayer.updateMetadataForTrack(index, { artwork: uri }).catch(
          () => {},
        );
      }
    });
    return () => {
      live = false;
    };
  }, [track]);
}

// The libraries the queue's songs come from: known as they load (App), so a queue restored at start, or a song
// played from the history, has its covers, lyrics and levels
let current: Library | null = null; // the library shown: Play with nothing queued plays it

const originOf = (url: any): string | undefined =>
  typeof url === 'string' ? url.match(/^https?:\/\/[^/?#]+/)?.[0] : undefined;

// A library reached (again): its songs in the queue queued at another of its addresses (its LAN one, its public
// ones) moved to the one reached, as roaming chose (App.tsx reach): the queue rebuilt as it was (the song playing
// where it was, playing or not). None at another address: nothing done.
export async function reroute(library: Library) {
  const here = originOf(library.address);
  if (!here) {
    return;
  }
  const others = new Set(
    [library.lan, ...(library.public || []), ...(library.lanUrls || [])]
      .map(originOf)
      .filter((origin): origin is string => !!origin && origin !== here),
  );
  if (!others.size) {
    return;
  }
  try {
    const queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
    let moved = 0;
    const move = (url: any) => {
      const origin = originOf(url);
      return origin && others.has(origin)
        ? here + (url as string).slice(origin.length)
        : url;
    };
    const items = queue.map(item => {
      const url = move(item.url);
      if (url === item.url) {
        return item;
      }
      moved += 1;
      libraries.set(library.address, library);
      return {
        ...item,
        url,
        artwork: move(item.artwork),
        library: library.address,
      };
    });
    if (!moved) {
      return;
    }
    const index = (await TrackPlayer.getActiveTrackIndex()) ?? 0;
    const { position } = await TrackPlayer.getProgress();
    const { state } = await TrackPlayer.getPlaybackState();
    const playing = state === State.Playing || state === State.Buffering;
    console.log(
      `[player] ${moved} of ${
        queue.length
      } queued moved to ${here}, at ${index} ${Math.round(position)}s`,
    );
    await TrackPlayer.reset();
    await TrackPlayer.add(items);
    if (index > 0) {
      await TrackPlayer.skip(index);
    }
    if (position > 1) {
      await TrackPlayer.seekTo(position);
    }
    if (playing) {
      await TrackPlayer.play();
    }
  } catch (e: any) {
    console.warn(`[player] reroute: ${e?.message || e}`);
  }
}

export function registerLibrary(library: Library) {
  libraries.set(library.address, library);
  rememberLibrary(library);
  if (library.lan) {
    libraries.set(library.lan, library); // songs queued at home: found again away
  }
  current = library;
}

// Songs as they were queued (the history's, the queue kept), played: from index on
export async function playItems(items: QueuedTrack[], index = 0) {
  if (following()) {
    const answer = await sendItems('play_tracks', items, { index });
    if (items[index]?.library === PODCASTS) {
      tellPodcast(answer);
    }
    return;
  }
  try {
    await setupPlayer();
    if (!items.length) {
      return;
    }
    console.log(
      `[player] play ${items.length} kept from ${index}: ${items[index]?.url}`,
    );
    await replacing();
    await TrackPlayer.reset();
    await TrackPlayer.add(await identified(await fromHere(items)));
    if (index > 0) {
      await TrackPlayer.skip(index);
    }
    await TrackPlayer.play();
  } catch (e: any) {
    console.warn(`[player] play failed: ${e?.code || ''} ${e?.message || e}`);
  }
}

export async function enqueueItems(items: QueuedTrack[], next: boolean) {
  ui(next ? 'play next' : 'add to queue', `${items.length} songs`);
  if (following()) {
    await sendItems('enqueue', items, { next_up: next });
    return;
  }
  await setupPlayer();
  const queue = await TrackPlayer.getQueue();
  if (!queue.length) {
    await playItems(items, 0);
    return;
  }
  const active = await TrackPlayer.getActiveTrackIndex();
  await TrackPlayer.add(
    await identified(await fromHere(items)),
    next && active !== undefined ? active + 1 : undefined,
  );
}

// What was played: newest first, HISTORY_SIZE kept (settings: player/history)
// (ref, on: a song of the player followed, as it names it, and that player's name)
export type Played = {
  at: number;
  track: QueuedTrack;
  ref?: Ref;
  on?: string;
};
const HISTORY_SIZE = 500;
let history: Played[] | null = null;
const historyListeners = new Set<(items: Played[]) => void>();

export async function loadHistory(): Promise<Played[]> {
  if (history === null) {
    history = await settings.get<Played[]>('player/history', []);
  }
  return history;
}

async function remember(
  track: QueuedTrack,
  position: number,
  elsewhere?: { ref: Ref; on: string },
) {
  const items = await loadHistory();
  const last = items[0];
  const same =
    !!last &&
    (last.track.id === track.id ||
      (!!last.track.source &&
        !!track.source &&
        sameSong(last.track.source, track.source)));
  if (same && (position > 5 || Date.now() - last.at < 60000)) {
    return; // the same one going on (resumed, moved to another player), or again at once (back to its start)
  }
  history = [{ at: Date.now(), track, ...elsewhere }, ...items].slice(
    0,
    HISTORY_SIZE,
  );
  settings.set('player/history', history);
  historyListeners.forEach(listener => listener(history!));
}

export async function forgetPlayed(at: number) {
  history = (await loadHistory()).filter(item => item.at !== at);
  settings.set('player/history', history);
  historyListeners.forEach(listener => listener(history!));
}

export function useHistory(): Played[] {
  const [items, setItems] = useState<Played[]>(history || []);
  useEffect(() => {
    loadHistory().then(setItems);
    historyListeners.add(setItems);
    return () => {
      historyListeners.delete(setItems);
    };
  }, []);
  return items;
}

// The queue kept (settings: player/queue): its songs, which plays and where, saved as it changes and every few
// seconds while playing; given back at the next start, paused there
type Kept = { items: QueuedTrack[]; index: number; position: number };
const QUEUE_SIZE = 3000;

// The queue is a library's: kept per library (settings player/queue:<its id>: a server's, whatever address it is
// reached at; the phone's own music, a source of it; songs saved), saved under the one whose queue the player holds
// (owner), and switched with the library (switchQueue): its songs make no sense without it
let owner: string | null = null;
const queueKey = (id: string) => `player/queue:${id}`;
const LAST_OWNER = 'player/queue/last'; // whose queue the player held last: shown again at start (restoreQueue)
let lastOwner = '';
// At start, a library shown other than the queue's (its own not reached: away from home): the queue stays as it is,
// until something of that one is played (replacing)
let shownInstead: string | null = null;

// The queue about to be replaced by songs of the library shown: kept for its own library, the new one that one's
async function replacing() {
  if (shownInstead === null) {
    return;
  }
  const shown = shownInstead;
  shownInstead = null;
  await saveQueue();
  owner = shown;
}

export async function saveQueue() {
  if (owner === null) {
    return; // (no library's yet: the app starting)
  }
  const key = queueKey(owner);
  try {
    const items = (await TrackPlayer.getQueue()) as QueuedTrack[];
    const index = (await TrackPlayer.getActiveTrackIndex()) ?? 0;
    const { position } = await TrackPlayer.getProgress();
    // a very long queue: the part around the one playing
    const from = Math.max(
      0,
      Math.min(index - QUEUE_SIZE / 2, items.length - QUEUE_SIZE),
    );
    const kept: Kept = {
      items: items.slice(from, from + QUEUE_SIZE),
      index: index - from,
      position,
    };
    settings.set(key, kept);
    if (items.length && owner !== null && owner !== lastOwner) {
      lastOwner = owner;
      settings.set(LAST_OWNER, owner);
    }
  } catch {
    // (the player not there: nothing to keep)
  }
}

// The library shown turned off (Libraries): its queue kept for when it is back, the player emptied
export async function leaveQueue() {
  await saveQueue();
  owner = null;
  shownInstead = null;
  try {
    await TrackPlayer.reset();
  } catch {
    // (the player not there)
  }
}

// Whether a song queued was one of this library's (at any of its addresses)
function belongs(item: QueuedTrack, library: Library): boolean {
  const addresses = [
    library.address,
    library.lan,
    ...(library.public || []),
    ...(library.lanUrls || []),
  ].filter(Boolean) as string[];
  if (addresses.includes(item.library)) {
    return true;
  }
  const origin = originOf(item.url);
  return !!origin && addresses.some(address => originOf(address) === origin);
}

// A library shown (connected, or another one chosen): the queue left saved under its library, this one's put in
// the player as it was left (its song, where it was, paused), or none. The first one at start: the queue the player
// service kept (the app's JS reloaded, its playback went on) is this one's, else this one's restored. The one queue
// kept before the queues were per library (player/queue) goes to the library its songs are of.
// quiet: not chosen by the user (at start, the library used last, or another when it is not reached): what was
// played last stays in the player.
export async function switchQueue(library: Library, quiet = false) {
  try {
    await restoreQueue();
    if (owner === library.id) {
      shownInstead = null;
      return;
    }
    const playing = (await TrackPlayer.getQueue()) as QueuedTrack[];
    if (quiet && owner !== null && playing.length) {
      shownInstead = library.id;
      console.log(
        `[player] ${library.name} shown, the queue played last kept in the player`,
      );
      return;
    }
    shownInstead = null;
    if (owner === null && playing.length) {
      owner = library.id;
      console.log(`[player] queue of ${library.name}: as the player kept it`);
      return;
    }
    if (owner !== null) {
      await saveQueue();
    }
    owner = library.id;
    let kept = await settings.get<Kept | null>(queueKey(library.id), null);
    if (!kept?.items?.length) {
      const old = await settings.get<Kept | null>('player/queue', null);
      if (
        old?.items?.length &&
        old.items.some(item => belongs(item, library))
      ) {
        kept = old;
        settings.set('player/queue', null);
        console.log(`[player] the queue kept before goes to ${library.name}`);
      }
    }
    await TrackPlayer.reset();
    if (!kept?.items?.length) {
      console.log(`[player] queue of ${library.name}: empty`);
      return;
    }
    const index = Math.min(Math.max(0, kept.index), kept.items.length - 1);
    console.log(
      `[player] queue of ${library.name}: ${
        kept.items.length
      } at ${index} ${Math.round(kept.position)}s`,
    );
    // the phone's own songs: their URLs as they are now (iOS: the app's folder moves at each update of the app)
    const items = isLocal(library)
      ? kept.items.map(item => {
          const url = item.source?.rel ? fileUrl(library, item.source.rel) : '';
          return url ? { ...item, url } : item;
        })
      : kept.items;
    await TrackPlayer.add(await identified(items));
    if (index > 0) {
      await TrackPlayer.skip(index);
    }
    if (kept.position > 1) {
      await TrackPlayer.seekTo(kept.position);
    }
  } catch (e: any) {
    console.warn(`[player] queue switch: ${e?.message || e}`);
  }
}

// At start: the player ready, and what was played last in it, paused where it was, before its library is reached (or
// when it is not: away from home). iOS: the phone's own songs wait for theirs, their files are not where they were.
let restored: Promise<void> | null = null;
export function restoreQueue(): Promise<void> {
  if (!restored) {
    restored = restore().catch(e => {
      restored = null; // (the player not ready: tried again with the library)
      throw e;
    });
  }
  return restored;
}

async function restore() {
  await setupPlayer();
  if (((await TrackPlayer.getQueue()) as QueuedTrack[]).length) {
    owner = (await settings.get<string>(LAST_OWNER, '')) || null;
    return; // (the player service kept it: switchQueue)
  }
  const id =
    (await settings.get<string>(LAST_OWNER, '')) ||
    (await settings.lastLibrary())?.id ||
    '';
  const kept = id ? await settings.get<Kept | null>(queueKey(id), null) : null;
  if (!kept?.items?.length || (Platform.OS === 'ios' && sourceOf(id))) {
    return;
  }
  const index = Math.min(Math.max(0, kept.index), kept.items.length - 1);
  const items = await identified(kept.items);
  if (((await TrackPlayer.getQueue()) as QueuedTrack[]).length) {
    return; // (something played meanwhile: handed over, shared from another app)
  }
  owner = id;
  await TrackPlayer.add(items);
  if (index > 0) {
    await TrackPlayer.skip(index);
  }
  if (kept.position > 1) {
    await TrackPlayer.seekTo(kept.position);
  }
  console.log(
    `[player] played last: ${kept.items[index].title}, ${index + 1} of ${
      kept.items.length
    } at ${Math.round(kept.position)}s, paused`,
  );
}

// Whether there is something in the player to show
export async function hasQueue(): Promise<boolean> {
  try {
    await restoreQueue();
    return (await TrackPlayer.getQueue()).length > 0;
  } catch {
    return false;
  }
}

// In the app: the history (whatever plays: here, on a Sonos room, on the player followed) and the queue kept as songs start, every 5 s while playing, and when the app goes to
// the background
export function useKeepPlayback() {
  const track = useActiveTrack() as QueuedTrack | undefined;
  const { playing } = useIsPlaying();
  const shown = useNowTrack();
  const { playing: heard } = useNowPlaying();
  const follow = useFollowed();
  const ref = follow?.queue[follow.index];
  const on = follow?.player.name;
  // (its queue there: a song known by its tags alone for a moment is not it yet)
  const known = !!shown && (!follow || !!ref);
  useEffect(() => {
    if (!heard || !known || !shown) {
      return; // (put in the player paused, a queue restored at start: not played)
    }
    (async () => {
      const position = followed()
        ? followedPosition()
        : sonosRoom()
        ? sonosPosition()
        : (await TrackPlayer.getProgress()).position;
      await remember(shown, position, ref && on ? { ref, on } : undefined);
    })().catch(() => {});
    // (the song and whether it plays: not each state of the player followed)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, heard, known]);
  useEffect(() => {
    if (track) {
      saveQueue();
    }
  }, [track]);
  useEffect(() => {
    if (!playing) {
      saveQueue();
      return;
    }
    const timer = setInterval(saveQueue, 5000);
    return () => clearInterval(timer);
  }, [playing]);
  useEffect(() => {
    const subscription = AppState.addEventListener(
      'change',
      state => state !== 'active' && saveQueue(),
    );
    return () => subscription.remove();
  }, []);
}
