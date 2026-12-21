// This phone's player on the LAN (doc/player-sync.md): the desktops' player service, here, so the desktops and the
// other phones can follow this one and control it (cutemusic/sync.py does the same on a computer). A server of the
// app's own (PlayerServer: android/.../PlayerServer.kt, modules/ag-player-server on iOS) on port 47102, LAN peers
// only, announced as _agcuteplayer._tcp:
//   GET /player/state     the state: what plays, where (anchor), the queue as refs, the volume
//   GET /player/events    SSE: 'state' on each change, 'queue' when the queue changed, both at once first
//   GET /player/levels    ?index=: the precomputed levels of a queued song (looked for around: levels.ts);
//                         ?ref=: of a song of this phone's own or saved here
//   GET /player/time      {now}: the followers' clock offset
//   GET /player/live      ?from=<frame>: the levels of what plays, those known so far (levels.ts liveLevels)
//   GET /player/podcasts  {dev, name, shows}: the podcasts subscribed to here, for another device to pick from
//                         (LanPodcasts.tsx); 403 unless shared (Settings…: Share my podcasts nearby)
//   GET /player/info      {sections}: what plays, in detail, for a follower's Info (playingInfo.ts)
//   GET /queue/<library>/file?path=  a song of this queue, for the player it is handed over to (the phone's own,
//                         a saved one: streamed from here by the native side; a LAN library's: from that library)
//   GET /player/position  where it is in its song, for those playing along (together.ts): answered by the native side
//                         (LeaderPosition.kt; its songs' names told here: leading), Android only
//   POST /player/command  with "Follow nearby players" on (this phone in the group): play/pause, next, previous,
//                         seek, volume, mute, songs played or queued (refs), the queue's edits, output: a Sonos
//                         room ("Sonos: <room>", the phone its remote) or '' (back to the phone)
// The phone chooses its own outputs itself (Android's switcher, AirPlay): those are refused.

import { AppState, NativeEventEmitter, NativeModules } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import Zeroconf from 'react-native-zeroconf';
import TrackPlayer, { Event, State } from 'react-native-track-player';

import {
  PLAYER_TYPE,
  Player,
  command as toFollowed,
  Ref,
  follow,
  followed,
  knownLibraries,
  unfollow,
  libraryById,
  players_ as foundPlayers,
  musicAppOnly,
  offeredUrl,
  reachable,
  setSource,
  setRoomTaker,
  setTakeOver,
  followedPosition,
  Followed,
  refOf,
} from './follow';
import { Action, showActions, updateActions } from './ActionSheet';
import { localOutputActions, showOutputPicker } from './output';
import { IconName } from './icons';
import { ui } from './log';
import { tellSearches } from './bonjour';
import { lanAddress, offLan } from './network';
import { foundLibrary } from './discovery';
import { isLocal, localCopy } from './local';
import { waitingNow } from './waiting';
import { hereLevels, liveLevels, rawLevels } from './levels';
import { isPodcast, podcastLibrary } from './episodes';
import { episodeOfRef } from './podcastRefs';
import { leaveAt, loadPodcasts, sharedShows } from './podcasts';
import { toldSections } from './playingInfo';
import {
  QueuedTrack,
  enqueueItems,
  libraryAt,
  libraryOf,
  next,
  original,
  playItems,
  previous,
  queuedOf,
  seek,
  setupPlayer,
} from './player';
import {
  Library,
  Track,
  clientReady,
  deviceName,
  displayTitle,
  phoneId,
  trackOf,
} from './protocol';
import { onSwitch, readSwitch, settings } from './settings';
import { gain, roomLevel, roomPosition } from './curve';
import {
  onTogether,
  ownDelay,
  playsAlong,
  showTogether,
  togetherCommand,
  togetherState,
} from './together';
import {
  PREFIX as SONOS,
  adoptRoom,
  Room,
  everywhere,
  freshRooms,
  groupAll,
  knownRoomVolume,
  readRoomVolume,
  setRoomVolume,
  roomGroups,
  sonosRooms,
  groupRoom,
  playHere,
  playOnRoom,
  releaseRoom,
  roomOf,
  setOwnAddress,
  chooseRoom,
  sameRoom,
  sonosDuration,
  sonosPause,
  sonosPlaying,
  sonosPosition,
  sonosResume,
  sonosRoom,
  sonosStatus,
  sonosSetMuted,
  sonosSetVolume,
  sonosToggle,
  sonosVolume,
} from './sonos';

const native = NativeModules.PlayerServer;
const PORT = 47102;
const KEEPALIVE = 15000;
const SEEK_JUMP = 1.0; // s off where it should be: a seek, told at once

let running = false;
let port = 0;
let control = false; // "Follow nearby players": this phone in the group, controlled by it
let seq = 0;
let queueSeq = 0;
let sentQueueSeq = 0;
let queueKey = '';
let refs: Ref[] = [];
let anchor = { pos: 0, at: 0, playing: false };
const streams = new Set<number>();
let zeroconf: Zeroconf | null = null;
let published = '';
const subscriptions: { remove: () => void }[] = [];
let keepalive: ReturnType<typeof setInterval> | null = null;
let poll: ReturnType<typeof setInterval> | null = null;
let lastPoll = '';
let switchHooked = false;
let lost = false; // the listener gone (iOS: the app suspended), listened again once the app is back

// The volume set by a follower: the amplifier shows it (Amp.tsx)
const volumeListeners = new Set<(volume: number, muted: boolean) => void>();
export function onRemoteVolume(
  listener: (volume: number, muted: boolean) => void,
) {
  volumeListeners.add(listener);
  return () => {
    volumeListeners.delete(listener);
  };
}

function onLan(address: string): boolean {
  const a = (address || '').replace(/^::ffff:/i, '').replace(/%.*$/, '');
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(a) || a === '::1') {
    return true;
  }
  const m = /^172\.(\d+)\./.exec(a);
  if (m && +m[1] >= 16 && +m[1] <= 31) {
    return true;
  }
  return /^(fe80|fc|fd)/i.test(a);
}

const TAGS = [
  'title',
  'artist',
  'albumartist',
  'album',
  'year',
  'track',
  'disc',
  'duration',
];
const tagsOf = (t?: Track) =>
  t
    ? Object.fromEntries(TAGS.map(k => [k, (t as any)[k]]).filter(([, v]) => v))
    : null;

function checkQueue(queue: QueuedTrack[]) {
  const key = queue.map(item => item.id).join('\n');
  if (key !== queueKey) {
    queueKey = key;
    refs = queue.map(item => refOf(libraryAt(item.library), item.source));
    queueSeq += 1;
  }
}

async function ownVolume(): Promise<{ volume: number; muted: boolean }> {
  const set = await settings.get('player/volume', 0.8);
  let now = set;
  try {
    now = await TrackPlayer.getVolume();
  } catch {
    // (not set up)
  }
  return { volume: set, muted: now === 0 && set > 0 };
}

// What the native side needs to answer where this phone is (LeaderPosition.kt): which song each URL is, for the
// followers; this output's delay; whether a Sonos room plays instead
let toldLeading = '';
function leading(queue: QueuedTrack[], index: number) {
  if (!native?.leading) {
    return;
  }
  const from = Math.max(0, index - 3);
  const songs = Object.fromEntries(
    queue
      .slice(from, index + 20)
      .map((item, i) => [
        String(item.url),
        [refs[from + i]?.library_id, refs[from + i]?.rel],
      ]),
  );
  const json = JSON.stringify({
    by: ownDelay(),
    sonos: !!sonosRoom(),
    songs,
  });
  if (json !== toldLeading) {
    toldLeading = json;
    native.leading(json);
  }
}

async function snapshot(outputs = false) {
  let queue: QueuedTrack[] = [];
  let index: number | undefined;
  let playback: State | undefined;
  let position = 0;
  let duration = 0;
  try {
    queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
    index = await TrackPlayer.getActiveTrackIndex();
    playback = (await TrackPlayer.getPlaybackState()).state;
    ({ position, duration } = await TrackPlayer.getProgress());
  } catch {
    // (not set up yet: nothing queued)
  }
  checkQueue(queue);
  leading(queue, index ?? 0);
  const current = index !== undefined ? queue[index] : undefined;
  const room = sonosRoom(); // (a Sonos room plays: its state and position, sonos.ts)
  if (room) {
    position = sonosPosition();
    duration = sonosDuration() || duration;
  }
  const playing = room ? sonosPlaying() : playback === State.Playing;
  const now = Date.now() / 1000;
  anchor = { pos: position, at: now, playing };
  const dev = phoneId();
  const own = await ownVolume();
  const volume =
    room && sonosVolume() !== null ? roomPosition(sonosVolume()!) : own.volume;
  const muted = room ? false : own.muted;
  return {
    seq,
    device: dev,
    name: deviceName(),
    control,
    owner: followed()?.player.dev || dev, // (following: whose music it is, its followers follow that one)
    output: { device_id: dev, output_id: room ? SONOS + room : '' },
    state: playing ? 'playing' : queue.length ? 'paused' : 'stopped',
    anchor: { pos: position, at: now },
    duration: duration || current?.duration || 0,
    index: index ?? -1,
    shuffle: false,
    repeat: false,
    volume,
    muted,
    track: tagsOf(current?.source),
    queue_seq: queueSeq,
    queue: refs,
    together: togetherState(),
    waiting: await waitingNow(),
    ...(outputs ? { outputs: [], kinds: {} } : {}),
  };
}

const event = (kind: string, data: any) =>
  `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;

// Kept reachable with the screen off (Android: PlayerServer.kt keepAwake, the Wi-Fi and the CPU): while this phone
// plays, or drives a Sonos room, with control from the LAN on; and a while after a pause, to be resumed from there
const PAUSED_AWAKE = 600; // s
let awake: 'no' | 'playing' | 'paused' = 'no';
async function stayReachable() {
  if (!native?.keepAwake) {
    return;
  }
  let playing = false;
  try {
    playing = sonosRoom()
      ? sonosPlaying()
      : (await TrackPlayer.getPlaybackState()).state === State.Playing;
  } catch {
    // (not set up)
  }
  const wanted =
    !running || !control
      ? 'no'
      : playing
      ? 'playing'
      : awake === 'no'
      ? 'no'
      : 'paused';
  if (wanted === awake) {
    return;
  }
  awake = wanted;
  native.keepAwake(
    wanted === 'playing' ? -1 : wanted === 'paused' ? PAUSED_AWAKE : 0,
  );
  console.log(
    `[server] ${
      wanted === 'playing'
        ? 'kept reachable with the screen off while playing'
        : wanted === 'paused'
        ? `paused: kept reachable ${PAUSED_AWAKE / 60} minutes more`
        : 'no longer kept reachable with the screen off'
    }`,
  );
}

// Something changed: seq raised, the followers told (the queue when it changed)
async function publish() {
  stayReachable();
  seq += 1;
  if (!streams.size) {
    return;
  }
  const state = await snapshot();
  const { queue, ...rest } = state;
  let text = event('state', rest);
  if (state.queue_seq !== sentQueueSeq) {
    sentQueueSeq = state.queue_seq;
    text += event('queue', {
      seq: state.seq,
      queue_seq: state.queue_seq,
      queue,
      index: state.index,
    });
  }
  for (const id of streams) {
    native.send(id, text);
  }
}

const MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
};
const mimeOf = (rel: string) =>
  MIME[(rel.split('.').pop() || '').toLowerCase()] ||
  'application/octet-stream';

// The handoff: this queue played by another player (on one of its outputs) from where it is; the songs only here
// fetched from this phone (/queue/.../file); this phone then paused, following it
// This phone's player as the others reach it (its Wi-Fi address), null when not on a LAN or not serving
export async function ownAddress(): Promise<string | null> {
  const net: any = await NetInfo.fetch();
  const ip = net?.details?.ipAddress || lanAddress(); // (behind a VPN: not told)
  return ip && port ? `http://${ip}:${port}` : null;
}

export async function handoff(target: Player, output: string) {
  // (the phone's own copies: the target fetches them from their library)
  const all = ((await TrackPlayer.getQueue()) as QueuedTrack[]).map(original);
  const active = await TrackPlayer.getActiveTrackIndex();
  if (!all.length || active === undefined) {
    return;
  }
  // (the Music app's songs left out: no file for the target to fetch; from the next one when it plays one)
  const kept = reachable(all, item => item.url as string, active);
  if (!kept.list.length) {
    musicAppOnly();
    return;
  }
  const queue = kept.list;
  const index = kept.index ?? 0;
  // (on a Sonos room: the room's, the phone's own player is paused)
  const room = sonosRoom();
  const here = room
    ? sonosPosition()
    : (await TrackPlayer.getProgress()).position;
  const position = kept.moved ? 0 : here;
  const playing = room
    ? sonosPlaying()
    : (await TrackPlayer.getPlaybackState()).state === State.Playing;
  const source = await ownAddress();
  if (!source) {
    console.warn('[server] handoff: no address on the LAN');
    return;
  }
  const sent = Date.now();
  const command = {
    op: 'transfer',
    refs: queue.map(item => refOf(libraryAt(item.library), item.source)),
    index,
    pos: position,
    playing,
    output,
    source,
    from_dev: phoneId(),
    from_name: deviceName(),
  };
  ui(
    'handoff',
    `${target.name} ${output || 'default output'}: ${
      queue.length
    } songs at ${Math.round(position)}s, ${queue[index].url}`,
  );
  try {
    command.pos = position + (playing ? (Date.now() - sent) / 1000 : 0);
    const response = await fetch(`${target.address}/player/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
    });
    const answer = await response
      .json()
      .catch(() => ({ ok: false, error: response.status }));
    if (!answer.ok) {
      console.warn(`[server] not moved to ${target.name}: ${answer.error}`);
      showActions(
        `Not moved to ${target.name}`,
        [{ text: 'OK', onPress: () => {} }],
        String(answer.error),
      );
      return;
    }
    console.log(`[server] handed over to ${target.name}`);
    await releaseRoom(); // (the room stopped: the music is there now)
    await TrackPlayer.pause();
    follow(target);
  } catch (e: any) {
    console.warn(`[server] handoff to ${target.name}: ${e?.message || e}`);
  }
}

// Output devices… (the menu): the device sheet (showDevices)
export const chooseHandoff = () => showDevices();

function reply(id: number, status: number, data: any) {
  native.respond(id, status, 'application/json', JSON.stringify(data));
}

// A song as its ref's tags tell it
function trackOfRef(item: Ref): Track {
  const t: any = item.tags || {};
  return {
    rel: item.rel || '',
    title: t.title || '',
    artist: t.artist || '',
    albumartist: t.albumartist || '',
    album: t.album || '',
    genres: t.genres || [],
    year: t.year || 0,
    track: t.track || 0,
    disc: t.disc || 0,
    duration: t.duration || 0,
    colors: [],
  };
}

// A library on the LAN this phone has not read since it started: enough of it to play its songs (their files,
// covers and levels), until it is read; undefined: not known where it is
function unread(id: string, told?: string): Library | undefined {
  const found = foundLibrary(id);
  const known = libraryById(id);
  const address = known?.address || found?.address || told || '';
  const host = address.match(/^https?:\/\/(\[[^\]]+\]|[^/:]+)/)?.[1] || '';
  if (
    (known && known.kind && known.kind !== 'remote') ||
    (!known && !onLan(host.replace(/^\[|\]$/g, '')))
  ) {
    return undefined;
  }
  return (
    known || {
      name: found?.name || host,
      id,
      address,
      endpoints: ['file', 'file/', 'cover', 'levels', 'extras', 'lyrics'],
      tracks: [],
    }
  );
}

// Songs sent by a follower (refs): this phone's, by their library and path, else the same song by its tags
// A song only on the player that sent it (a handoff's source): streamed from its player port, as its tags tell it
function streamed(item: Ref, source: string): QueuedTrack {
  const t: any = item.tags || {};
  const rel = item.rel || '';
  const track: Track = {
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
    colors: [],
  };
  const url = `${source.replace(/\/$/, '')}/queue/${encodeURIComponent(
    item.library_id,
  )}/file?path=${encodeURIComponent(rel)}`;
  return {
    id: `${source}|${item.library_id}|${rel}`,
    url,
    title: displayTitle(track),
    artist: track.artist || track.albumartist,
    album: (track.album || '') + (track.year ? ` (${track.year})` : ''),
    duration: track.duration || undefined,
    rel,
    library: '',
    source: track,
  } as QueuedTrack;
}

// A song this phone cannot get, made of its ref's tags: shown, never played here (a Sonos room taken over plays
// it from where it is: the phone only its remote)
function shownOnly(item: Ref): QueuedTrack {
  const tags: any = item.tags || {};
  const source: Track = {
    rel: item.rel || '',
    title: tags.title || '',
    artist: tags.artist || '',
    albumartist: tags.albumartist || '',
    album: tags.album || '',
    genres: tags.genres || [],
    year: tags.year || 0,
    track: tags.track || 0,
    disc: tags.disc || 0,
    duration: tags.duration || 0,
  } as Track;
  return {
    id: `shown:${item.library_id}|${item.rel}`,
    url: `shown:${item.rel || ''}`,
    title: displayTitle(source),
    artist: source.artist || source.albumartist,
    album: source.album,
    duration: source.duration || undefined,
    rel: source.rel,
    library: '',
    source,
  };
}

// own: only this phone's songs wanted (levels.ts hereLevels). addresses: where the sender's libraries are, by id
async function resolve(
  items: Ref[],
  source?: string,
  shown = false,
  own = false,
  addresses: Record<string, string> = {},
): Promise<{ found: QueuedTrack[]; kept: boolean[] }> {
  const found: QueuedTrack[] = [];
  const kept: boolean[] = [];
  const fold = (text: any) =>
    String(text || '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .join(' ');
  if ((items || []).some(item => item?.podcast)) {
    await loadPodcasts();
  }
  for (const item of items || []) {
    const episode = episodeOfRef(item);
    if (episode) {
      kept.push(true); // (a podcast's: streamed from its own address, or its download here)
      found.push(queuedOf(podcastLibrary, episode));
      continue;
    }
    let library: Library | undefined = item?.library_id
      ? libraryById(item.library_id)
      : undefined;
    let track: Track | undefined =
      library && item.rel ? trackOf(library, item.rel) : undefined;
    if (!track && Array.isArray(item?.fp)) {
      const [artist, album, disc, number, title, length] = item.fp;
      for (const candidate of knownLibraries()) {
        track = candidate.tracks.find(
          t =>
            fold(t.album) === album &&
            fold(t.title) === title &&
            fold(t.albumartist || t.artist) === artist &&
            (t.disc || 0) === disc &&
            (t.track || 0) === number &&
            (!length || !t.duration || Math.abs(t.duration - length) <= 2),
        );
        if (track) {
          library = candidate;
          break;
        }
      }
    }
    if (own && library && !isLocal(library)) {
      library = track = undefined; // (this phone's copy wanted, when it has one)
    }
    // a library not loaded in this run: its song played from it all the same, at the address Bonjour or the sender
    // tells (this phone's own copy then, when it has one: player.ts fromHere); else this phone's own copy
    if (!(track && library) && item?.library_id && item.rel && !own) {
      library = unread(item.library_id, addresses[item.library_id]);
      track = library ? trackOfRef(item) : undefined;
    }
    if (!(track && library) && item && !shown) {
      const copy = await localCopy(trackOfRef(item)).catch(() => null);
      if (copy) {
        ({ library, track } = copy);
      }
    }
    if (track && library) {
      kept.push(true);
      found.push(queuedOf(library, track));
    } else if (source && item?.library_id && item.rel) {
      kept.push(true); // (fetched from the player handing over, as it comes)
      found.push(streamed(item, source));
    } else if (shown && item) {
      kept.push(true); // (a Sonos room taken over: shown only)
      found.push(shownOnly(item));
    } else {
      kept.push(false);
    }
  }
  return { found, kept };
}

// A song played on another player (the history's), to play again: on the player followed, as it named it; here, from
// where this phone gets it (its library, its own copy)
export async function playPlayed(
  ref: Ref,
  on: string,
  how: 'play' | 'next' | 'end',
) {
  if (followed()) {
    await (how === 'play'
      ? toFollowed('play_tracks', { refs: [ref], index: 0 })
      : toFollowed('enqueue', { refs: [ref], next_up: how === 'next' }));
    return;
  }
  const { found } = await resolve([ref]);
  if (!found.length) {
    showActions(
      ref.tags?.title || 'This song',
      [{ text: 'OK', onPress: () => {} }],
      `Played on ${on}: not found on this phone nor in a nearby library`,
    );
    return;
  }
  await (how === 'play'
    ? playItems(found)
    : enqueueItems(found, how === 'next'));
}

// transfer: another player's queue played here from where it was (the songs not here streamed from it); this
// phone no longer following (the music is here now)
async function transfer(body: any, who: string): Promise<[number, any]> {
  const refs: Ref[] = Array.isArray(body.refs) ? body.refs : [];
  const index = Number.isInteger(body.index) ? body.index : 0;
  if (!refs.length || index < 0 || index >= refs.length) {
    return [400, { ok: false, error: 'nothing to play' }];
  }
  const { found, kept } = await resolve(
    refs,
    body.source || undefined,
    !!body.shown,
    false,
    body.libraries,
  );
  if (!kept[index]) {
    const title = refs[index]?.tags?.title || 'the song playing';
    return [400, { ok: false, error: `${deviceName()} cannot get ${title}` }];
  }
  const start = kept.slice(0, index).filter(Boolean).length;
  const position = Math.max(0, Number(body.pos) || 0);
  console.log(
    `[server] ${body.from_name || who} hands over ${found.length} songs, from ${
      body.source || 'nowhere'
    }, at ${Math.round(position)}s: ${found[start].title}, ${found[start].url}`,
  );
  if (isPodcast(libraryOf(found[start]))) {
    leaveAt(found[start].rel, position); // (else it would go on from where this phone left it)
  }
  unfollow();
  try {
    await setupPlayer();
    await TrackPlayer.reset();
    await TrackPlayer.add(found);
    if (start > 0) {
      await TrackPlayer.skip(start);
    }
    if (position > 0.5) {
      await TrackPlayer.seekTo(position);
    }
    if (body.playing) {
      await TrackPlayer.play();
    } else {
      await TrackPlayer.pause();
    }
  } catch (e: any) {
    return [400, { ok: false, error: String(e?.message || e) }];
  }
  await publish();
  return [200, { ok: true, missing: kept.filter(k => !k).length }];
}

// The player followed gone (follow.ts): its queue here, where it was (transfer, as if it had handed over); it
// played on a Sonos room: the phone that room's remote, the room going on as it is (sonos.ts adoptRoom); else
// left paused here (its music stopped with it)
async function takeOver(f: Followed) {
  const output = f.state?.output?.output_id || '';
  const room = roomOf(output);
  const position = followedPosition();
  const [status, answer] = await transfer(
    {
      refs: f.queue,
      index: f.index,
      pos: position,
      playing: false,
      from_name: f.player.name,
      shown: !!room, // (on a room: every song kept, those not here shown only)
    },
    'take over',
  );
  if (status !== 200) {
    console.warn(`[server] taking over ${f.player.name}: ${answer?.error}`);
    unfollow();
    return;
  }
  if (room) {
    await adoptRoom(room, position, f.state?.state === 'playing');
  }
}
setTakeOver(takeOver);

// A Sonos room going on by itself was followed (rooms.ts), and asked for what it cannot do: driven from here from now
// on, its queue this phone's (other songs played: only the room), then done as asked of this phone
setRoomTaker(async (f, op, args) => {
  const room = f.player.room!;
  if (op === 'output' && sameRoom(roomOf(args.output), room)) {
    return { ok: true };
  }
  if (op === 'play_tracks') {
    unfollow();
    await chooseRoom(room);
  } else {
    await takeOver(f);
  }
  if (followed() || !sonosRoom()) {
    return { ok: false, error: `${room}: not taken over` };
  }
  console.log(`[server] ${f.player.name}: driven from here now`);
  if (op === 'handoff' && args.target === phoneId()) {
    await playHere();
    return { ok: true };
  }
  const [, answer] = await command({ ...args, op }, 'here', true);
  return answer;
});

async function reorder(order: number[]) {
  const queue = await TrackPlayer.getQueue();
  const wanted = order.map(p => queue[p].id);
  const now = queue.map(item => item.id);
  for (let i = 0; i < wanted.length; i++) {
    const at = now.indexOf(wanted[i]);
    if (at !== i) {
      await TrackPlayer.move(at, i);
      now.splice(i, 0, ...now.splice(at, 1));
    }
  }
}

async function command(
  body: any,
  who: string,
  own = false,
): Promise<[number, any]> {
  if (!control && !own) {
    return [403, { ok: false, error: 'control from the LAN not allowed' }];
  }
  const op = body?.op;
  if (op === 'transfer') {
    return transfer(body, who);
  }
  if (op === 'together') {
    console.log(`[server] ${who}: together ${JSON.stringify(body)}`);
    const answer = await togetherCommand(body);
    return [answer.ok ? 200 : 400, answer];
  }
  const f = followed();
  if (f) {
    return [
      400,
      { ok: false, error: `${deviceName()} follows ${f.player.name}` },
    ];
  }
  console.log(`[server] ${who}: ${op}`);
  try {
    switch (op) {
      case 'toggle': {
        if (sonosRoom()) {
          await sonosToggle();
          break;
        }
        const { state } = await TrackPlayer.getPlaybackState();
        await (state === State.Playing
          ? TrackPlayer.pause()
          : TrackPlayer.play());
        break;
      }
      case 'play':
        await (sonosRoom() ? sonosResume() : TrackPlayer.play());
        break;
      case 'pause':
        await (sonosRoom() ? sonosPause() : TrackPlayer.pause());
        break;
      case 'next':
        await next();
        break;
      case 'previous':
        await previous();
        break;
      case 'seek':
        await seek(Math.max(0, Number(body.pos) || 0));
        break;
      case 'volume': {
        const v = Math.max(0, Math.min(1, Number(body.value)));
        if (Number.isNaN(v)) {
          return [400, { ok: false, error: 'volume: no value' }];
        }
        if (sonosRoom()) {
          sonosSetVolume(v);
        } else {
          await settings.set('player/volume', v);
          await TrackPlayer.setVolume(gain(v));
        }
        volumeListeners.forEach(listener => listener(v, false));
        break;
      }
      case 'mute': {
        if (sonosRoom()) {
          sonosSetMuted(!!body.muted);
          break;
        }
        const v = await settings.get('player/volume', 0.8);
        await TrackPlayer.setVolume(body.muted ? 0 : gain(v));
        volumeListeners.forEach(listener => listener(v, !!body.muted));
        break;
      }
      case 'output': {
        const name = String(body.output || '');
        const wanted = roomOf(name);
        if (wanted) {
          const rooms = sonosRooms()[wanted]
            ? sonosRooms()
            : await freshRooms();
          if (!rooms[wanted]) {
            return [
              400,
              {
                ok: false,
                error: `${deviceName()} does not find the Sonos room ${wanted}`,
              },
            ];
          }
          const now = sonosRoom();
          // (its group played on already, through whichever of its rooms: nothing to do)
          if (!now || !rooms[now]?.group.includes(wanted)) {
            // (answered at once, the room takes its time: followers see it in the state)
            playOnRoom(wanted)
              .catch((e: any) =>
                console.warn(`[server] ${name}: ${e?.message || e}`),
              )
              .then(publish);
          }
          break;
        }
        if (name) {
          return [
            400,
            { ok: false, error: `${deviceName()} chooses its output itself` },
          ];
        }
        await playHere(); // ('': from the Sonos room, where it was; not on one: nothing)
        break;
      }
      case 'handoff': {
        const target = foundPlayers().find(p => p.dev === body.target);
        if (!target) {
          return [
            400,
            { ok: false, error: `${deviceName()} does not see that player` },
          ];
        }
        handoff(target, String(body.output || ''));
        return [200, { ok: true }];
      }
      case 'play_tracks':
      case 'enqueue':
      case 'play_now': {
        const { found, kept } = await resolve(
          body.refs,
          body.source || undefined,
          false,
          false,
          body.libraries,
        );
        const missing = kept.filter(k => !k).length;
        if (!found.length) {
          return [
            400,
            { ok: false, error: `not available on ${deviceName()}`, missing },
          ];
        }
        if (op === 'play_tracks') {
          const index = Number.isInteger(body.index) ? body.index : 0;
          const start = Math.min(
            kept.slice(0, Math.max(0, index)).filter(Boolean).length,
            found.length - 1,
          );
          await playItems(found, start);
        } else if (op === 'enqueue') {
          await enqueueItems(found, !!body.next_up);
        } else {
          await enqueueItems(found, true);
          await TrackPlayer.skipToNext();
          await TrackPlayer.play();
        }
        await publish();
        return [200, { ok: true, missing }];
      }
      case 'jump':
      case 'remove':
      case 'reorder': {
        const queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
        checkQueue(queue);
        if (!own && body.base_seq !== queueSeq) {
          await publish();
          return [
            400,
            { ok: false, error: 'the queue changed meanwhile: try again' },
          ];
        }
        const count = queue.length;
        if (op === 'jump') {
          const position = Number(body.position);
          if (
            !Number.isInteger(position) ||
            position < 0 ||
            position >= count
          ) {
            return [
              400,
              { ok: false, error: 'jump: not a position of the queue' },
            ];
          }
          await TrackPlayer.skip(position);
          await TrackPlayer.play();
        } else if (op === 'remove') {
          const positions = [
            ...new Set<number>((body.positions || []).map(Number)),
          ]
            .filter(p => Number.isInteger(p) && p >= 0 && p < count)
            .sort((a, b) => b - a);
          if (positions.length) {
            await TrackPlayer.remove(positions);
          }
        } else {
          const order = (body.order || []).map(Number);
          if (
            [...order].sort((a: number, b: number) => a - b).join() !==
            [...Array(count).keys()].join()
          ) {
            return [
              400,
              { ok: false, error: 'reorder: not a position of the queue' },
            ];
          }
          await reorder(order);
        }
        break;
      }
      default:
        return [400, { ok: false, error: `unknown command ${op}` }];
    }
  } catch (e: any) {
    return [400, { ok: false, error: String(e?.message || e) }];
  }
  await publish();
  return [200, { ok: true }];
}

async function request(r: {
  id: number;
  method: string;
  path: string;
  body: string;
  remote: string;
}) {
  if (!onLan(r.remote)) {
    reply(r.id, 403, { error: 'LAN only' });
    return;
  }
  const [path, query = ''] = r.path.split('?');
  const args = Object.fromEntries(
    query
      .split('&')
      .filter(Boolean)
      .map(pair =>
        pair
          .split('=')
          .map(part => decodeURIComponent(part.replace(/\+/g, ' '))),
      ),
  );
  try {
    if (r.method === 'POST' && path === '/player/command') {
      let body: any = {};
      try {
        body = JSON.parse(r.body || '{}');
      } catch {
        reply(r.id, 400, { ok: false, error: 'not JSON' });
        return;
      }
      const [status, answer] = await command(body, r.remote);
      reply(r.id, status, answer);
    } else if (path.startsWith('/queue/') && path.endsWith('/extras')) {
      reply(r.id, 200, []);
    } else if (
      path.startsWith('/queue/') &&
      (path.endsWith('/file') || path.endsWith('/levels'))
    ) {
      // a song of this queue, for the player it was handed over to: its file, or its precomputed levels (as a
      // library's /levels: the player asks the song's source for them, cutemusic/sync.py)
      const levels = path.endsWith('/levels');
      const library = decodeURIComponent(
        path.slice(
          '/queue/'.length,
          levels ? -'/levels'.length : -'/file'.length,
        ),
      );
      const queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
      const item = queue.find(q => {
        const ref = refOf(libraryAt(q.library), q.source);
        return ref.library_id === library && ref.rel === args.path;
      });
      if (levels) {
        const data = item ? await rawLevels(item) : null;
        if (data) {
          native.respond(r.id, 200, 'application/json', JSON.stringify(data));
        } else {
          console.log(
            `[server] ${r.remote} asks the levels of ${args.path}: ${
              item ? 'none here' : `not in the queue (${queue.length} songs)`
            }`,
          );
          reply(r.id, 404, { error: 'no levels' });
        }
        return;
      }
      // (a song of the queue, else one of this phone's sent to the player it follows: offered)
      const url = item
        ? String(item.url || '')
        : offeredUrl(library, args.path) || '';
      if (url && !/^https?:/.test(url)) {
        console.log(`[server] ${r.remote} fetches ${args.path}: ${url}`);
        native.respondFile(r.id, url, mimeOf(args.path));
      } else {
        console.warn(
          `[server] ${r.remote} fetches ${args.path} of library ${library}: ${
            url
              ? `not a file here (${url})`
              : `not in the queue (${queue.length} songs: ${queue
                  .slice(0, 3)
                  .map(q => refOf(libraryAt(q.library), q.source))
                  .map(ref => `${ref.library_id}:${ref.rel}`)
                  .join(', ')}…) nor offered`
          }`,
        );
        reply(r.id, 404, { error: 'not here' });
      }
    } else if (path === '/player/podcasts') {
      if (await readSwitch('podcasts/share', false)) {
        console.log(`[server] ${r.remote} reads this phone's podcasts`);
        reply(r.id, 200, {
          dev: phoneId(),
          name: deviceName(),
          shows: await sharedShows(),
        });
      } else {
        reply(r.id, 403, { error: 'podcasts not shared' });
      }
    } else if (path === '/player/live') {
      const item = (await TrackPlayer.getActiveTrack()) as
        | QueuedTrack
        | undefined;
      const told =
        item && !followed()
          ? await liveLevels(item, Math.max(0, Math.floor(+args.from) || 0))
          : null;
      reply(
        r.id,
        200,
        told
          ? {
              song: refOf(libraryAt(item!.library), item!.source).rel,
              ...told,
            }
          : {},
      );
    } else if (path === '/player/info') {
      reply(r.id, 200, { sections: await toldSections() });
    } else if (path === '/player/time') {
      reply(r.id, 200, { now: Date.now() / 1000 });
    } else if (path === '/player/state') {
      reply(r.id, 200, await snapshot(true));
    } else if (path === '/player/events') {
      const state = await snapshot();
      const { queue, ...rest } = state;
      native.openStream(r.id);
      streams.add(r.id);
      native.send(
        r.id,
        event('state', rest) +
          event('queue', {
            seq: state.seq,
            queue_seq: state.queue_seq,
            queue,
            index: state.index,
          }),
      );
      sentQueueSeq = Math.max(sentQueueSeq, state.queue_seq);
      console.log(`[server] ${r.remote} follows this phone`);
      watching();
    } else if (path === '/player/levels') {
      const queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
      const index = Number(args.index);
      const item = Number.isInteger(index) ? queue[index] : undefined;
      // (ref: another player looking for a song's levels around: this phone's own, or saved here)
      const asked = args.ref
        ? (await resolve([JSON.parse(args.ref)], undefined, false, true))
            .found[0]
        : null;
      const data = asked
        ? await hereLevels(asked)
        : item
        ? await rawLevels(item)
        : null;
      if (data) {
        native.respond(r.id, 200, 'application/json', JSON.stringify(data));
      } else {
        reply(r.id, 404, { error: 'no levels' });
      }
    } else {
      reply(r.id, 404, { error: 'not found' });
    }
  } catch (e: any) {
    reply(r.id, 500, { error: String(e?.message || e) });
  }
}

// While followed: the queue and the volume looked at each second (what the player's events do not tell)
function watching() {
  if (streams.size && !poll) {
    poll = setInterval(async () => {
      let queue: QueuedTrack[] = [];
      try {
        queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
      } catch {
        return;
      }
      const { volume, muted } = await ownVolume();
      const key = `${queue
        .map(item => item.id)
        .join(
          '\n',
        )}|${volume}|${muted}|${control}|${sonosRoom()}|${sonosPlaying()}|${sonosStatus()}|${sonosVolume()}`;
      if (key !== lastPoll) {
        lastPoll = key;
        publish();
      }
    }, 1000);
  } else if (!streams.size && poll) {
    clearInterval(poll);
    poll = null;
  }
}

// Bonjour's answer, or 'late' when it does not come
const answered = <T>(promise: Promise<T>): Promise<T | 'late'> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<'late'>(resolve => {
      timer = setTimeout(() => resolve('late'), 10000);
    }),
  ]).finally(() => clearTimeout(timer));
};

// Announced one at a time, and told so once the system says it is (it may refuse, or change the name: taken); refused,
// tried again
let announcing: Promise<void> = Promise.resolve();
let announceAgain: ReturnType<typeof setTimeout> | null = null;
function announce() {
  announcing = announcing.then(announceNow);
}

async function announceNow() {
  const bonjour = zeroconf;
  if (!bonjour || !port) {
    return;
  }
  if (announceAgain) {
    clearTimeout(announceAgain);
    announceAgain = null;
  }
  const dev = phoneId();
  const name = `${deviceName()} (${dev})`;
  if (published) {
    const before = published;
    published = '';
    try {
      await answered(Promise.resolve(bonjour.unpublishService(before)));
    } catch {
      // (gone already)
    }
  }
  if (zeroconf !== bonjour) {
    return; // (stopped meanwhile)
  }
  const allowed = control;
  try {
    const told: any = await answered(
      Promise.resolve(
        bonjour.publishService({
          type: PLAYER_TYPE,
          protocol: 'tcp',
          domain: 'local.',
          name,
          port,
          txt: {
            dev,
            name: deviceName(),
            control: allowed ? '1' : '0',
            version: 'mobile',
          },
        } as any),
      ),
    );
    const as = told?.name || name;
    if (zeroconf !== bonjour) {
      Promise.resolve(bonjour.unpublishService(as)).catch(() => {});
      return;
    }
    published = as;
    if (told === 'late') {
      console.warn(
        `[server] Bonjour: "${name}" (_${PLAYER_TYPE}._tcp) not confirmed as announced in 10 s: others may not see this player`,
      );
      return;
    }
    console.log(
      `[server] player announced as "${as}" (_${PLAYER_TYPE}._tcp), ${
        (await ownAddress()) || `port ${port}, no address`
      }, control from the LAN ${allowed ? 'allowed' : 'not allowed'}`,
    );
  } catch (e: any) {
    console.warn(
      `[server] cannot announce the player: ${
        e?.message || e
      }: others do not see it; again in 10 s`,
    );
    if (zeroconf === bonjour) {
      announceAgain = setTimeout(announce, 10000);
    }
  }
}

// Started on the LAN (App.tsx), stopped off it
export async function startServer(lan: boolean) {
  if (!native) {
    return; // (an older build: no server)
  }
  if (!lan) {
    stopServer();
    return;
  }
  if (running) {
    return;
  }
  running = true;
  await clientReady();
  control = await readSwitch('sync/follow', false);
  try {
    port = await native.start(PORT);
  } catch (e: any) {
    console.warn(`[server] cannot start: ${e?.message || e}`);
    running = false;
    return;
  }
  console.log(`[server] player service on port ${port} (LAN only)`);
  setSource(ownAddress); // (the phone's songs sent to a player followed: fetched from here)
  setOwnAddress(ownAddress); // (and to a Sonos room: sonos.ts)
  const emitter = new NativeEventEmitter(native);
  subscriptions.push(
    emitter.addListener('PlayerServerRequest', (r: any) => {
      request(r);
    }),
    emitter.addListener('PlayerServerLost', (e: any) => {
      console.log(`[server] player service lost its listener (${e?.error})`);
      lost = true;
      streams.clear(); // (the followers' streams went with it: they come back)
      watching();
      if (AppState.currentState === 'active') {
        relisten('lost');
      }
    }),
    AppState.addEventListener('change', state => {
      if (state === 'active' && lost) {
        relisten('back');
      }
    }),
    emitter.addListener('PlayerServerClosed', (closed: any) => {
      if (streams.delete(closed.id)) {
        console.log('[server] a follower left');
        watching();
      }
    }),
    { remove: onTogether(() => publish()) }, // (its status, its delay: the others' labels and panels)
    TrackPlayer.addEventListener(Event.PlaybackState, () => publish()),
    TrackPlayer.addEventListener(Event.PlaybackActiveTrackChanged, () =>
      publish(),
    ),
    TrackPlayer.addEventListener(Event.PlaybackQueueEnded, () => publish()),
    TrackPlayer.addEventListener(
      Event.PlaybackProgressUpdated,
      ({ position }) => {
        const expected = anchor.playing
          ? anchor.pos + (Date.now() / 1000 - anchor.at)
          : anchor.pos;
        if (streams.size && Math.abs(position - expected) > SEEK_JUMP) {
          publish();
        }
      },
    ),
  );
  stayReachable();
  keepalive = setInterval(() => {
    streams.forEach(id => native.send(id, ': keepalive\n\n'));
    stayReachable(); // (a Sonos room started or paused from elsewhere)
  }, KEEPALIVE);
  if (!switchHooked) {
    switchHooked = true;
    onSwitch('sync/follow', on => {
      control = on;
      if (running) {
        announce();
        publish();
      }
    });
  }
  try {
    zeroconf = new Zeroconf();
    announce();
  } catch (e: any) {
    console.warn(`[server] no Bonjour: ${e?.message || e}`);
  }
}

// The listener made again (iOS takes a suspended app's away, AGPlayerServer.m PlayerServerLost): the same port if it
// can, announced again either way
async function relisten(why: string) {
  if (!running || !lost) {
    return;
  }
  lost = false;
  try {
    const again = await native.start(PORT);
    console.log(
      `[server] player service listening again on port ${again} (${why})${
        again !== port ? `, was ${port}` : ''
      }`,
    );
    port = again;
    announce();
  } catch (e: any) {
    lost = true;
    console.warn(`[server] cannot listen again: ${e?.message || e}`);
  }
}

export function stopServer() {
  if (!running) {
    return;
  }
  running = false;
  lost = false;
  subscriptions.splice(0).forEach(s => s.remove());
  if (keepalive) {
    clearInterval(keepalive);
    keepalive = null;
  }
  if (poll) {
    clearInterval(poll);
    poll = null;
  }
  streams.clear();
  if (announceAgain) {
    clearTimeout(announceAgain);
    announceAgain = null;
  }
  if (zeroconf && published) {
    Promise.resolve(zeroconf.unpublishService(published)).catch(() => {}); // (gone)
  }
  published = '';
  zeroconf = null;
  native.stop();
  stayReachable();
  console.log('[server] player service stopped');
}

// The devices and their outputs (the OUTPUT button, Output devices…): a section per device, its outputs under it, the
// one in use ticked, the device playing named so; the Sonos rooms once, in a section of their own (the rooms this
// phone finds, and those the players list): chosen, the player playing now plays there (this phone: it is the
// room's remote, sonos.ts; the player followed: its output).
// The list scrolled to the one in use (ActionSheet). Chosen: this phone's own (its system's picker); the player
// followed: its output; another player: the music moved there (a handoff: from here, or asked of the player
// followed); nothing playing anywhere: that player's output only.
// an output's kind (the player's /player/state kinds) -> its icon in the sheet
const KIND_ICONS: Record<string, IconName> = {
  bluetooth: 'bluetooth',
  usb: 'usb',
  headset: 'headset',
  laptop: 'laptop',
  wave: 'wave',
  speaker: 'speaker',
};

// Shown at once from what is known (each player's state as last read, the rooms as last found), then read again
// and the sheet made anew while it is open (Android; iOS's own sheet cannot change once shown: the next time).
const lastStates = new Map<string, any>(); // dev: its /player/state as last read (null: not reachable)

export async function showDevices() {
  tellSearches();
  const list = foundPlayers();
  const known = list.map(player => ({
    player,
    state: lastStates.has(player.dev) ? lastStates.get(player.dev) : undefined,
  }));
  const first = await devicesSheet(known, sonosRooms());
  showActions('Output devices', first.actions, first.message, {
    collapsible: true,
  });
  const read = await Promise.all(
    list.map(async player => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2000);
        const state = await (
          await fetch(`${player.address}/player/state`, {
            signal: controller.signal,
          })
        ).json();
        clearTimeout(timer);
        lastStates.set(player.dev, state);
        return { player, state };
      } catch {
        lastStates.set(player.dev, null);
        return { player, state: null };
      }
    }),
  );
  const rooms = await freshRooms();
  const fresh = await devicesSheet(read, rooms);
  updateActions('Output devices', fresh.actions, fresh.message, {
    collapsible: true,
  });
}

// state: a player's as read; null: not reachable; undefined: not read yet
async function devicesSheet(
  read: { player: Player; state: any }[],
  rooms: Record<string, Room>,
): Promise<{ actions: Action[]; message?: string }> {
  const f = followed();
  const list = read.map(r => r.player);
  let queued = false;
  try {
    queued = (await TrackPlayer.getQueue()).length > 0;
  } catch {
    // (not set up)
  }
  const room = sonosRoom();
  const actions: Action[] = [];
  if (list.length) {
    actions.push({
      text: 'Multiple rooms…',
      icon: 'speaker',
      onPress: showTogether,
    });
  }
  const roomNames = Object.keys(rooms);
  // following: the room the player followed plays on, or the room itself, going on with nobody driving it (rooms.ts:
  // not in the players' list)
  let roomPlaying: string | null = f?.player.room || null;
  // this phone: playing here, its outputs listed (Android; open as the one in use), else one choice
  const phoneHeader =
    deviceName() + (f || room ? '' : queued ? ' · playing here' : '');
  const local = f || room ? null : await localOutputActions();
  if (local?.length) {
    local.forEach((action, i) =>
      actions.push({ ...action, section: i === 0 ? phoneHeader : undefined }),
    );
  } else {
    actions.push({
      section: phoneHeader,
      text: f || room ? 'Play here…' : 'Choose its output…',
      onPress: () => {
        if (room && !f) {
          playHere(); // (from the Sonos room, where it was)
        } else if (f) {
          // the followed player's music moved to this phone (it hands over: transfer, above)
          toFollowed('handoff', { target: phoneId(), output: '' });
        } else {
          showOutputPicker();
        }
      },
    });
  }
  for (const { player, state } of read) {
    const playing = f?.player.dev === player.dev;
    const header =
      player.name +
      (playing ? ' · playing' : '') +
      (player.control ? '' : ' · no control');
    if (state === null) {
      continue; // not reachable (a phone asleep, an app closed): not listed
    }
    if (!state) {
      actions.push({
        section: header,
        text: 'Reading its outputs…',
        onPress: () => {},
      });
      continue;
    }
    const current = state.output?.output_id || '';
    // (its Sonos rooms: in the Sonos section)
    const outputs: string[] = (state.outputs || []).filter(
      (name: string) => !roomOf(name),
    );
    (state.outputs || []).forEach((name: string) => {
      const r = roomOf(name);
      if (r && !roomNames.includes(r)) {
        roomNames.push(r);
      }
    });
    if (roomOf(current)) {
      roomPlaying = roomPlaying || (playing ? roomOf(current) : null);
    }
    const kinds: Record<string, string> = state.kinds || {};
    ['', ...outputs].forEach((name, i) =>
      actions.push({
        section: i === 0 ? header : undefined,
        text: name || 'System default',
        icon: name ? KIND_ICONS[kinds[name]] || 'speaker' : 'default',
        checked: name === current && (playing || state.state === 'playing'),
        onPress: () => {
          if (!player.control) {
            showActions(
              player.name,
              [{ text: 'OK', onPress: () => {} }],
              'It does not allow control by nearby devices',
            );
          } else if (playing) {
            toFollowed('output', { output: name });
          } else if (f) {
            toFollowed('handoff', { target: player.dev, output: name });
          } else if (queued) {
            handoff(player, name);
          } else {
            fetch(`${player.address}/player/command`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ op: 'output', output: name }),
            }).catch(() => {});
          }
        },
      }),
    );
  }
  // the Sonos rooms
  const playingRoom = f ? roomPlaying : room;
  const sonosHeader = playingRoom ? 'Sonos · playing' : 'Sonos';
  // a group once ("Living Room + Bedroom", played through its first); rooms only the players know: one each
  const groups: [string, string[]][] = [
    ...roomGroups(rooms),
    ...roomNames
      .filter(name => !rooms[name])
      .map(name => [name, [name]] as [string, string[]]),
  ].sort((a, b) => a[0].localeCompare(b[0]));
  // all the rooms as one group, played on: the room played on now (or the first group's) and every other
  const all = Object.keys(rooms).length > 1;
  if (all) {
    const allNow = !!playingRoom && !!rooms[playingRoom] && everywhere(rooms);
    actions.push({
      section: sonosHeader,
      text: 'All rooms',
      icon: 'speaker',
      checked: allNow,
      onPress: () => {
        const fail = (e: any) =>
          showActions(
            'All rooms',
            [{ text: 'OK', onPress: () => {} }],
            String(e?.message || e),
          );
        if (playingRoom && rooms[playingRoom]) {
          groupAll(playingRoom, !allNow).catch(fail);
          return;
        }
        const head = roomGroups(rooms)[0][0];
        if (f) {
          toFollowed('output', { output: SONOS + head });
        } else {
          playOnRoom(head);
        }
        groupAll(head, true).catch(fail);
      },
    });
  }
  groups.forEach(([head, members], i) => {
    const playingIt = !!playingRoom && members.includes(playingRoom);
    actions.push({
      section: i === 0 && !all ? sonosHeader : undefined,
      text: members.join(' + '),
      icon: 'speaker',
      checked: playingIt,
      onPress: () => {
        if (playingIt) {
          return; // (played on already, through whichever of its rooms)
        }
        if (f) {
          toFollowed('output', { output: SONOS + head });
        } else {
          playOnRoom(head);
        }
      },
    });
  });
  // each room's own volume, in the group played on (the play bar's: the group's)
  if (
    playingRoom &&
    rooms[playingRoom] &&
    rooms[playingRoom].group.length > 1
  ) {
    rooms[playingRoom].group.forEach((name, i) => {
      const known = () => {
        const v = knownRoomVolume(name);
        return v === null ? null : roomPosition(v);
      };
      actions.push({
        section: i === 0 ? 'Volume per room' : undefined,
        sliderTitle: 'Volume per room',
        text: name,
        onPress: () => {},
        slider: {
          value: known,
          load: () =>
            readRoomVolume(name).then(
              v => roomPosition(v),
              (e: any) => {
                console.log(`[sonos] ${name}: volume: ${e?.message || e}`);
                return known();
              },
            ),
          onChange: position => setRoomVolume(name, roomLevel(position)),
          onDone: position =>
            ui('sonos room volume', `${name} ${roomLevel(position)}`),
        },
      });
    });
  }
  // the other rooms, to play with the one playing (a Sonos group: in sync); on a room the phone found only
  if (playingRoom && rooms[playingRoom]) {
    const others = Object.keys(rooms)
      .filter(name => name !== playingRoom)
      .sort((a, b) => a.localeCompare(b));
    others.forEach((name, i) => {
      const grouped = rooms[playingRoom].group.includes(name);
      actions.push({
        section: i === 0 ? `Also play on (with ${playingRoom})` : undefined,
        text: grouped ? `${name} · grouped` : name,
        icon: 'speaker',
        checked: grouped,
        onPress: () => {
          groupRoom(name, playingRoom, !grouped).catch((e: any) =>
            showActions(
              name,
              [{ text: 'OK', onPress: () => {} }],
              String(e?.message || e),
            ),
          );
        },
      });
    });
  }
  return {
    actions,
    message:
      read.some(r => r.state !== null) || roomNames.length
        ? undefined
        : offLan() || 'No other player nearby',
  };
}
