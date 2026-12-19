// The Sonos rooms playing what an AG CuteMusic player gave them, with no player driving them any more (the one that
// started them quit, or crashed: a room goes on with its queue by itself), followed as they are. cutemusic/rooms.py on
// the desktop.
//
// This phone playing nothing and following nobody: such a room is followed as a player is (follow.ts: a Player whose
// room is set), the room itself telling what it plays, its position, queue and volume; its own queue left alone. No
// player owns the room: as many as like follow it. What the room cannot do by itself (other songs, another output, its
// queue edited) is done from here, its queue taken over first. Never what was not given by CuteMusic (Spotify, a radio).
//
// Known as CuteMusic's: a file served by one (/s/...), a library's (/file?path=) or a player's (/queue/.../file), an
// episode of a show subscribed to here, and any with the mark left in its cover's address (sonos.ts didl: who gave it).

import { AppState } from 'react-native';
import TrackPlayer, { State } from 'react-native-track-player';

import { roomLevel, roomPosition } from './curve';
import {
  Player,
  Ref,
  drivenBy,
  follow,
  followed,
  knownLibraries,
  refOf,
  unfollow,
} from './follow';
import { podcastLibrary } from './episodes';
import { FEEDS, sha1 } from './podcastRefs';
import { episodesOf, loadPodcasts, myShows } from './podcasts';
import {
  PREFIX,
  Room,
  clock,
  freshRooms,
  roomGroups,
  seconds,
  soap,
  sonosPlaying,
} from './sonos';

const DEV = 'sonos:'; // + the room's id
const LOOK = 3000; // ms between two looks for a room playing by itself
const SEEN = 2; // looks in a row before it is followed (one just started by a player)
const START = 8000; // ms after the start (the room this phone drove itself is taken up before: sonos.ts)
const QUEUE_AGAIN = 15000; // ms until the room's queue is read again
const LOST = 8; // looks in a row without an answer, or stopped, before it is no longer followed
const PAGE = 100;
const MOST = 1000;
const HELD = 4000; // ms what was asked is shown, the room not doing it yet

export type Item = {
  uri: string;
  title: string;
  artist: string;
  album: string;
  cover: string;
  by: string; // the player that gave it
  duration: number;
};
export type Playing = {
  state: string;
  uri: string;
  track: number; // of its queue, from 1
  total: number;
  position: number;
  duration: number;
  item?: Item;
  at: number; // ms
};

const unescaped = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

export function itemsOf(didl: string | undefined): Item[] {
  return [...(didl || '').matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].map(
    m => {
      const text = (tag: string) =>
        unescaped(
          m[1].match(
            new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`),
          )?.[1] || '',
        ).trim();
      const cover = text('upnp:albumArtURI');
      // (some players give the cover through themselves: /getaa?...&u=<its address>)
      const mark = (cover.startsWith('/getaa') ? decoded(cover) : cover).match(
        /#cutemusic=([^&\s]*)/,
      );
      return {
        uri: text('res'),
        title: text('dc:title'),
        artist: text('dc:creator'),
        album: text('upnp:album'),
        cover: cover.startsWith('http') ? cover.split('#')[0] : '',
        by: mark ? decoded(mark[1]) : '',
        duration: seconds(
          m[1].match(/<res\b[^>]*\bduration="([^"]*)"/)?.[1] || '',
        ),
      };
    },
  );
}

// What a room (its group's head's address) plays from its queue; null: something else (Spotify, a radio, a line in)
export async function playingOn(address: string): Promise<Playing | null> {
  const zero: [string, number][] = [['InstanceID', 0]];
  const state = (await soap(address, 'AVTransport', 'GetTransportInfo', zero))
    .CurrentTransportState;
  const media = await soap(address, 'AVTransport', 'GetMediaInfo', zero);
  if (!(media.CurrentURI || '').startsWith('x-rincon-queue:')) {
    return null;
  }
  const info = await soap(address, 'AVTransport', 'GetPositionInfo', zero);
  const track = Number(info.Track) || 0;
  const uri = info.TrackURI || '';
  if (!track || !/^https?:\/\//.test(uri)) {
    return null;
  }
  return {
    state,
    uri,
    track,
    total: Math.max(track, Number(media.NrTracks) || 0),
    position: seconds(info.RelTime),
    duration: seconds(info.TrackDuration),
    item: itemsOf(info.TrackMetaData)[0],
    at: Date.now(),
  };
}

async function queueOf(address: string): Promise<Item[]> {
  const found: Item[] = [];
  while (found.length < MOST) {
    const answer = await soap(address, 'ContentDirectory', 'Browse', [
      ['ObjectID', 'Q:0'],
      ['BrowseFlag', 'BrowseDirectChildren'],
      ['Filter', '*'],
      ['StartingIndex', found.length],
      ['RequestedCount', PAGE],
      ['SortCriteria', ''],
    ]);
    const page = itemsOf(answer.Result);
    found.push(...page);
    if (!page.length || found.length >= (Number(answer.TotalMatches) || 0)) {
      break;
    }
  }
  return found;
}

const partsOf = (uri: string) => {
  const m = uri.match(/^https?:\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?/);
  return {
    host: (m?.[1] || '').toLowerCase(),
    path: m?.[2] || '/',
    query: (m?.[3] || '').split('&').filter(Boolean),
  };
};

// The address alone tells that a CuteMusic gave it
export function given(uri: string): boolean {
  const { path, query } = partsOf(uri);
  return (
    /^\/s\/[\w-]{16}\/./.test(path) ||
    path.startsWith('/file/') ||
    (/^(\/queue\/[^/]+)?\/file$/.test(path) &&
      query.some(q => q.startsWith('path=')))
  );
}

// The same audio: two addresses of it, http or https, the client asking and the name shown aside
export function sameAudio(one?: string, other?: string): boolean {
  const key = (uri: string) => {
    const { host, path, query } = partsOf(uri);
    return `${host}${decoded(path)}?${query
      .filter(q => !/^(client|name)=/.test(q))
      .map(q => decoded(q.replace(/\+/g, ' ')))
      .sort()
      .join('&')}`;
  };
  return !!one && !!other && (one === other || key(one) === key(other));
}

const episodeAt = (uri: string) => {
  for (const show of myShows()) {
    const found = episodesOf(show.feed)?.find(t => sameAudio(t.stream, uri));
    if (found) {
      return found;
    }
  }
  return undefined;
};

export const ours = (seen: Playing, by = '') =>
  !!(seen.item?.by || by || given(seen.uri) || episodeAt(seen.uri));

// An item of a room's queue as a followed player's: an episode of a show known here, a song of a library on the LAN;
// else (a show not subscribed to here, a song nobody here knows) by its address, as an episode
export function refOfItem(item: Item): Ref {
  const episode = episodeAt(item.uri);
  if (episode) {
    return refOf(podcastLibrary, episode);
  }
  const { host, path, query } = partsOf(item.uri);
  const tags = {
    title: item.title,
    artist: item.artist,
    album: item.album,
    duration: item.duration,
  };
  const rel = path.startsWith('/file/')
    ? decoded(path.slice('/file/'.length))
    : decoded(
        (query.find(q => q.startsWith('path=')) || '')
          .slice('path='.length)
          .replace(/\+/g, ' '),
      );
  if (rel && given(item.uri)) {
    const queued = path.match(/^\/queue\/([^/]+)\/file$/)?.[1];
    const library = queued
      ? decoded(queued)
      : knownLibraries().find(l =>
          [l.address, ...(l.lanUrls || [])].some(
            a => partsOf(a || '').host === host,
          ),
        )?.id;
    if (library) {
      return { library_id: library, rel, fp: null, tags };
    }
  }
  const feed = `http://${host}/`;
  const extension = path.match(/\.(mp3|m4a|aac|ogg|opus|flac|wav|mp4)$/i)?.[1];
  return {
    library_id: FEEDS,
    rel: `${sha1(feed).slice(0, 12)}/${sha1(item.uri).slice(0, 16)}.${(
      extension || 'mp3'
    ).toLowerCase()}`,
    fp: null,
    tags,
    podcast: {
      podcast: feed,
      stream: item.uri,
      published: 0,
      image: item.cover,
      link: '',
    },
  };
}

// The room followed (one at a time): looked at each second

type Followed = {
  player: Player;
  address: string;
  size: number; // rooms in its group
  seen: Playing;
  uris: string[];
  seq: number;
  volume: number;
  muted: boolean;
  held: number;
  tell: (kind: string, message: any) => void;
  wake: () => void;
};
let now: Followed | null = null;

const positionOf = (seen: Playing) =>
  seen.position +
  (seen.state === 'PLAYING' ? (Date.now() - seen.at) / 1000 : 0);

function tellState(f: Followed) {
  const { seen } = f;
  f.tell('state', {
    device: f.player.dev,
    name: f.player.name,
    owner: f.player.dev,
    control: true,
    output: { device_id: f.player.dev, output_id: PREFIX + f.player.room },
    state: seen.state === 'PLAYING' ? 'playing' : 'paused',
    anchor: { pos: positionOf(seen), at: Date.now() / 1000 },
    duration: seen.duration || seen.item?.duration || 0,
    index: seen.track - 1,
    shuffle: false,
    repeat: false,
    volume: f.volume,
    muted: f.muted,
    track: seen.item
      ? {
          title: seen.item.title,
          artist: seen.item.artist,
          album: seen.item.album,
          duration: seen.duration || seen.item.duration,
        }
      : null,
    queue_seq: f.seq,
    waiting: '',
    by: f.player.by,
  });
}

// follow.ts watch: the room's events, as a player's; its stop
export function watchRoom(
  player: Player,
  tell: (kind: string, message: any) => void,
): () => void {
  const start = candidates.get(player.dev)!;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let missed = 0;
  let stopped = 0;
  let queueRead = 0;
  const f: Followed = {
    player,
    address: start.room.coordinator,
    size: start.room.group.length,
    seen: start.seen,
    uris: [],
    seq: 0,
    volume: 0.5,
    muted: false,
    held: 0,
    tell,
    wake: () => {},
  };
  now = f;
  const end = (why: string) => {
    console.log(`[rooms] ${player.name}: ${why}: no longer followed`);
    if (now === f && followed()?.player.dev === player.dev) {
      unfollow();
      left.delete(player.dev);
    }
  };

  const look = async () => {
    const seen = await playingOn(f.address);
    if (now !== f) {
      return;
    }
    if (!seen) {
      return end('plays something else now');
    }
    if (
      !sameAudio(f.uris[seen.track - 1], seen.uri) ||
      seen.total !== f.uris.length ||
      Date.now() - queueRead > QUEUE_AGAIN
    ) {
      const items = await queueOf(f.address);
      queueRead = Date.now();
      if (now !== f) {
        return;
      }
      if (items[seen.track - 1] && !items[seen.track - 1].uri) {
        items[seen.track - 1].uri = seen.uri;
      }
      const uris = items.map(item => item.uri);
      if (uris.join('\n') !== f.uris.join('\n')) {
        f.uris = uris;
        f.seq += 1;
        player.by = items.find(item => item.by)?.by || player.by;
        tell('queue', {
          queue: items.map(refOfItem),
          queue_seq: f.seq,
          index: seen.track - 1,
        });
      }
      if (seen.track > uris.length || !ours(seen, player.by)) {
        return end('plays something else now');
      }
    }
    const holding = Date.now() < f.held;
    if (!holding) {
      const [service, what] =
        f.size > 1
          ? ['GroupRenderingControl', 'Group']
          : ['RenderingControl', ''];
      const args: [string, string | number][] = [
        ['InstanceID', 0],
        ...(what ? [] : ([['Channel', 'Master']] as [string, string][])),
      ];
      const volume = Number(
        (await soap(f.address, service, `Get${what}Volume`, args))
          .CurrentVolume,
      );
      const muted =
        (await soap(f.address, service, `Get${what}Mute`, args)).CurrentMute ===
        '1';
      if (now !== f || Date.now() < f.held) {
        return;
      }
      f.volume = Number.isNaN(volume) ? f.volume : roomPosition(volume);
      f.muted = muted;
    }
    stopped = seen.state === 'STOPPED' && !holding ? stopped + 1 : 0;
    if (stopped >= LOST) {
      return end('stopped');
    }
    if (seen.state === 'TRANSITIONING') {
      seen.state = f.seen.state;
    }
    const counted = positionOf(f.seen);
    if (
      holding &&
      (seen.state !== f.seen.state || Math.abs(seen.position - counted) >= 5)
    ) {
      return; // (asked for something, not there yet)
    }
    // its whole seconds: as counted here while they agree
    if (
      seen.state === f.seen.state &&
      seen.track === f.seen.track &&
      counted - seen.position >= -0.2 &&
      counted - seen.position < 1.3
    ) {
      seen.position = counted;
      seen.at = Date.now();
    }
    f.seen = seen;
    tellState(f);
  };

  const tick = async () => {
    timer = null;
    try {
      await look();
      missed = 0;
    } catch (e: any) {
      missed += 1;
      if (missed === 1) {
        console.log(`[rooms] ${player.name}: ${e?.message || e}`);
      }
      if (missed >= LOST) {
        return end('not answering');
      }
    }
    if (now === f) {
      timer = setTimeout(tick, 1000);
    }
  };
  f.wake = () => {
    if (timer) {
      clearTimeout(timer);
      timer = setTimeout(tick, 400);
    }
  };
  tellState(f);
  tick();
  return () => {
    if (now === f) {
      now = null;
    }
    if (timer) {
      clearTimeout(timer);
    }
  };
}

// follow.ts command, for a room followed: done on it; null: it cannot by itself (the caller takes it over first)
export async function roomCommand(
  op: string,
  args: Record<string, any>,
): Promise<any | null> {
  const f = now;
  if (!f) {
    return { ok: false, error: 'not following' };
  }
  const ask = (action: string, ...more: [string, string | number][]) =>
    soap(f.address, 'AVTransport', action, [['InstanceID', 0], ...more]);
  const show = (change: Partial<Playing>) => {
    f.held = Date.now() + HELD;
    f.seen = {
      ...f.seen,
      position: positionOf(f.seen),
      at: Date.now(),
      ...change,
    };
    tellState(f);
    f.wake();
  };
  const what =
    op === 'toggle' ? (f.seen.state === 'PLAYING' ? 'pause' : 'play') : op;
  try {
    if (what === 'play') {
      await ask('Play', ['Speed', 1]);
      show({ state: 'PLAYING' });
    } else if (what === 'pause') {
      await ask('Pause');
      show({ state: 'PAUSED_PLAYBACK' });
    } else if (what === 'seek') {
      const position = Math.max(0, Number(args.pos) || 0);
      await ask('Seek', ['Unit', 'REL_TIME'], ['Target', clock(position)]);
      show({ position });
    } else if (what === 'next' || what === 'previous' || what === 'jump') {
      const track =
        what === 'jump'
          ? Number(args.position) + 1
          : what === 'next'
          ? f.seen.track + 1
          : positionOf(f.seen) > 3
          ? f.seen.track
          : Math.max(1, f.seen.track - 1);
      if (!(track > 0 && track <= f.uris.length)) {
        return { ok: false, error: 'the end of its queue' };
      }
      await ask('Seek', ['Unit', 'TRACK_NR'], ['Target', track]);
      if (f.seen.state !== 'PLAYING') {
        await ask('Play', ['Speed', 1]);
      }
      show({
        track,
        position: 0,
        duration: 0,
        uri: f.uris[track - 1],
        state: 'PLAYING',
        item: undefined,
      });
    } else if (what === 'volume' || what === 'mute') {
      const [service, group] =
        f.size > 1
          ? ['GroupRenderingControl', 'Group']
          : ['RenderingControl', ''];
      const to: [string, string | number][] = [
        ['InstanceID', 0],
        ...(group ? [] : ([['Channel', 'Master']] as [string, string][])),
      ];
      if (what === 'volume') {
        f.volume = Math.max(0, Math.min(1, Number(args.value) || 0));
        await soap(f.address, service, `Set${group}Volume`, [
          ...to,
          ['DesiredVolume', roomLevel(f.volume)],
        ]);
      } else {
        f.muted = !!args.muted;
        await soap(f.address, service, `Set${group}Mute`, [
          ...to,
          ['DesiredMute', f.muted ? 1 : 0],
        ]);
      }
      show({});
    } else {
      return null;
    }
  } catch (e: any) {
    console.warn(`[rooms] ${f.player.name}: ${op}: ${e?.message || e}`);
    return { ok: false, error: String(e?.message || e) };
  }
  return { ok: true };
}

// For the Info view (playingInfo.ts)
export function roomInfo(): [string, [string, string][]][] {
  if (!now) {
    return [];
  }
  return [
    [
      'The room',
      [
        ['Sonos', now.player.name],
        ['Started by', now.player.by || 'another AG CuteMusic'],
        ['Driven by', 'Nobody: the room goes on with its queue by itself'],
        ['Its queue', `${now.seen.track} of ${now.seen.total}`],
        ['Fetched by the room from', now.seen.uri],
      ],
    ],
  ];
}

// Looking for them

const candidates = new Map<string, { room: Room; seen: Playing }>();
const counts = new Map<string, number>();
const left = new Set<string>(); // left here by hand: not followed again till they stop
let timer: ReturnType<typeof setInterval> | null = null;
let looking = false;

// (follow.ts unfollow: by hand, or the room ended)
export const leftRoom = (dev: string) => left.add(dev);

async function idle(): Promise<boolean> {
  if (followed() || sonosPlaying()) {
    return false;
  }
  try {
    const { state } = await TrackPlayer.getPlaybackState();
    return ![State.Playing, State.Buffering, State.Loading].includes(
      state as State,
    );
  } catch {
    return true; // (not set up: nothing plays)
  }
}

export async function lookForRooms() {
  if (looking || !(await idle())) {
    return;
  }
  looking = true;
  try {
    await loadPodcasts();
    const rooms = await freshRooms();
    const alive = new Set<string>();
    let found: Player | null = null;
    for (const [head, members] of roomGroups(rooms)) {
      const room = rooms[head];
      const dev = DEV + room.uuid;
      const seen = await playingOn(room.coordinator).catch(() => undefined);
      if (seen === undefined) {
        continue;
      }
      if (!seen || seen.state !== 'PLAYING') {
        left.delete(dev);
        continue;
      }
      if (!ours(seen) || (await drivenBy(head))) {
        continue;
      }
      alive.add(dev);
      counts.set(dev, (counts.get(dev) || 0) + 1);
      if (counts.get(dev)! >= SEEN && !left.has(dev) && !found) {
        candidates.set(dev, { room, seen });
        found = {
          key: dev,
          dev,
          name: members.join(' + '),
          address: '',
          control: true,
          room: head,
          by: seen.item?.by || '',
        };
      }
    }
    [...counts.keys()].forEach(dev => alive.has(dev) || counts.delete(dev));
    if (found && (await idle())) {
      console.log(
        `[rooms] ${found.name} plays ${
          candidates.get(found.dev)!.seen.item?.title || '?'
        }${
          found.by ? `, started by ${found.by}` : ''
        }, driven by nobody: followed`,
      );
      await follow(found);
    }
  } catch (e: any) {
    console.warn(`[rooms] looking: ${e?.message || e}`);
  } finally {
    looking = false;
  }
}

export function startRooms(lan: boolean): () => void {
  if (!lan) {
    return () => {};
  }
  const begun = Date.now();
  timer = setInterval(() => {
    if (Date.now() - begun > START && AppState.currentState === 'active') {
      lookForRooms();
    }
  }, LOOK);
  return () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}
