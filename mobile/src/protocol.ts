// A library shared on the LAN by AG CuteMusic (cutemusic/sharing.py), over HTTP:
//   GET /info                 {name, id, app, version, tracks, endpoints?, public?}
//   GET /library              {name, id, public?, tracks: [{tags..., path: relative to its music folder}]}
//   GET /library?libraries=a,b  only those of its libraries (a server sharing several: /info libraries; their tracks'
//                             paths then <library>/<path>)
//                             public: its addresses away from home (App.tsx tries them when it is not on the LAN)
//   GET /file?path=<rel>      a file (ranges served); /file/<rel> on newer ones (AVPlayer goes by the extension)
//   GET /extras?path=<rel>    the .lrc/.txt of the same name and the images of its folder
//   GET /cover?path=<rel>     its cover as the player shows it (newer ones)
//   GET /lyrics?path=<rel>    its lyrics as the player reads them (newer ones)
//   GET /fileinfo?path=<rel>  {codec, rate, bits, channels, bitrate, size} (newer ones)
// Who this phone is to them (cutemusic/access.py): ?client=<id> on every URL (the players and <Image> fetch without
// our headers), and on fetch() the headers X-AGCuteMusic-Client-Id, -Client (its name), -Device (what it is). A
// library that refuses it answers 403 {error: 'access', message}: shown as the error.

import { NativeModules, Platform } from 'react-native';

import { episodeCover, episodeUrl, isPodcast } from './episodes';
import { isLocal, localLyrics, localUrl } from './local';
import { settings } from './settings';
import { savedCover, savedEntry, savedLyrics, savedUrl } from './saved';

export const SERVICE_TYPE = 'agcutemusic'; // _agcutemusic._tcp
export const PORT = 47100;
const TIMEOUT = 20000;

// This phone's id (made once, kept), its name and what it is
let clientId = '';
const ready: Promise<void> = (async () => {
  let id = await settings.get<string>('client/id', '');
  if (!id) {
    id = Array.from({ length: 16 }, () =>
      Math.floor(Math.random() * 16).toString(16),
    ).join('');
    settings.set('client/id', id);
  }
  clientId = id;
})();

// its name: which phone ("motorola razr 60 ultra": the maker once, Android's Model often has it already); what it
// is: the app and the system, the phone not repeated
const constants: any = Platform.constants || {};
function androidName(): string {
  const maker = String(constants.Manufacturer || '').trim();
  const model = String(constants.Model || '').trim() || 'Android phone';
  return maker && !model.toLowerCase().startsWith(maker.toLowerCase())
    ? `${maker} ${model}`
    : model;
}
export const deviceName = (): string =>
  Platform.OS === 'android'
    ? androidName()
    : constants.interfaceIdiom === 'pad'
    ? 'iPad'
    : 'iPhone';
export const deviceDescription = (): string =>
  Platform.OS === 'android'
    ? `AG CuteMusic mobile, Android ${constants.Release || Platform.Version}`
    : `AG CuteMusic mobile, iOS ${constants.osVersion || Platform.Version}`;

// This phone's id (its player's too, follow.ts and server.ts), once known
export const phoneId = () => clientId;

// Once this phone's id is known (withClient's URLs carry it)
export const clientReady = () => ready;

// A library's URL with this phone's id
export const withClient = (url: string): string =>
  clientId && !/[?&]client=/.test(url)
    ? `${url}${url.includes('?') ? '&' : '?'}client=${clientId}`
    : url;

export type Track = {
  rel: string; // its path in the library: the key
  title: string;
  artist: string;
  albumartist: string;
  album: string;
  genres: string[];
  year: number;
  track: number;
  disc: number;
  duration: number;
  colors: string[];
  mediaId?: number | string; // the phone's own (local.ts): its id (Android: MediaStore's; iOS: m:, f:, p:...), album, time
  albumId?: number | string;
  modified?: number;
  url?: string; // (iOS) where it plays from: ipod-library://... or file://...
  // shown in another library than its own (this device's voice memos in a LAN library: App.tsx withMemos): its
  // own, where it is played, covered and referred to from
  origin?: Library;
  // a podcast's episode (podcasts.ts): its show's feed, its address, its picture, when it came out (ms), its notes
  podcast?: string;
  guid?: string; // its id in its feed ('': its address)
  stream?: string;
  image?: string;
  published?: number;
  description?: string;
  link?: string;
};

export type Library = {
  name: string;
  id: string;
  address: string; // http://host:port
  endpoints: string[];
  tracks: Track[];
  // on the LAN (the default), the phone's own (local.ts), saved from a LAN one (saved.ts), or the podcasts (episodes.ts)
  kind?: 'remote' | 'local' | 'saved' | 'podcast';
  public?: string[]; // its addresses away from home
  lan?: string; // reached through a public address: its address on the LAN
  lanUrls?: string[]; // its addresses on the LAN, as it tells them (once this phone is allowed)
  parts?: Part[]; // the libraries the server shares (several: chosen in Libraries; settings parts)
  write?: boolean; // the server lets this phone change its songs (tags, names: /info access write; POST /tags, /rename)
  savedFrom?: string; // a saved library: the id of the LAN library its songs come from
};

// The id under which a library's songs are saved on the phone (saved.ts): its own, or the one it was saved from
const savedId = (library: Library) =>
  library.kind === 'saved' ? library.savedFrom! : library.id;

export const albumArtist = (t: Track) =>
  t.albumartist || t.artist || 'Unknown artist';
export const displayTitle = (t: Track) =>
  t.title || (t.rel.split('/').pop() || t.rel).replace(/\.[^.]+$/, '');
export const extension = (rel: string) =>
  (rel.match(/\.[^./]+$/)?.[0] || '').toLowerCase();

// What the platform's player plays (AVPlayer, ExoPlayer); the others are shown dimmed and skipped
const PLAYABLE: Record<string, Set<string>> = {
  ios: new Set([
    '.mp3',
    '.m4a',
    '.mp4',
    '.aac',
    '.alac',
    '.wav',
    '.aif',
    '.aiff',
    '.flac',
  ]),
  android: new Set([
    '.mp3',
    '.m4a',
    '.mp4',
    '.aac',
    '.wav',
    '.flac',
    '.ogg',
    '.oga',
    '.opus',
  ]),
};
// (the phone's own: what its media index holds, Android plays)
export const playable = (t: Track) =>
  t.mediaId !== undefined ||
  (PLAYABLE[Platform.OS] || PLAYABLE.android).has(extension(t.rel));

// A library's track by its path (the views know the path)
const byRel = new WeakMap<Library, Map<string, Track>>();
export function trackOf(library: Library, rel: string): Track | undefined {
  let found = byRel.get(library);
  if (!found) {
    found = new Map(library.tracks.map(t => [t.rel, t]));
    byRel.set(library, found);
  }
  return found.get(rel);
}

// An address typed by hand (Libraries: Public servers): https:// when none is given (a server on the Internet,
// behind a TLS proxy or a tunnel; iOS allows plain http only on the LAN); its port as given, else https's 443 or
// the library's own 47100 for http://
export function normalizeAddress(text: string): string {
  let value = text.trim();
  if (!value) {
    return '';
  }
  if (!/^https?:\/\//i.test(value)) {
    value = 'https://' + value;
  }
  const match = value.match(/^(https?:\/\/)(\[[^\]]+\]|[^/:]+)(:\d+)?/i);
  if (!match) {
    return '';
  }
  const scheme = match[1].toLowerCase();
  return `${scheme}${match[2]}${
    match[3] || ':' + (scheme === 'https://' ? 443 : PORT)
  }`;
}

// AG Projects' demo server (free music; on during App Store reviews): a server of its own, only in Libraries'
// Demo Cute Server section (while it answers), never kept among the known ones
export const DEMO_SERVER = 'https://rtunnels.dns-hosting.info:47443';
export const isDemoServer = (address?: string) =>
  !!address &&
  address.replace(/^https?:\/\//, '').replace(/\/+$/, '') ===
    DEMO_SERVER.replace(/^https?:\/\//, '');

// Whether an address is on a LAN: a private, link-local or loopback IP, or a local name (no dot, .local, .lan,
// .home...). A public IP or an Internet name is not: a server on the Internet has no LAN address for us (the LAN
// addresses it tells are its own interfaces, a VPN's)
export function isLanUrl(url?: string): boolean {
  const match = (url || '').match(/^https?:\/\/(\[[^\]]+\]|[^/:]+)/i);
  if (!match) {
    return false;
  }
  const host = match[1].toLowerCase();
  if (host.startsWith('[')) {
    const v6 = host.slice(1, -1);
    return v6 === '::1' || /^(fe[89ab]|fc|fd)/.test(v6);
  }
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return (
    !host.includes('.') || /\.(local|lan|home|internal|home\.arpa)$/.test(host)
  );
}

// A server's LAN address among those it tells: none when it tells a public one (a server on the Internet)
export const lanAddressOf = (urls?: string[]) =>
  urls?.length && urls.every(isLanUrl) ? urls[0] : undefined;

async function request(url: string, timeout = TIMEOUT): Promise<Response> {
  await ready;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(withClient(url), {
      signal: controller.signal,
      headers: {
        'X-AGCuteMusic-Client-Id': clientId,
        'X-AGCuteMusic-Client': encodeURIComponent(deviceName()),
        'X-AGCuteMusic-Device': encodeURIComponent(deviceDescription()),
      },
    });
    if (!response.ok) {
      if (response.status === 403) {
        // refused (cutemusic/access.py): its reason (approve it there)
        const refused = await response.json().catch(() => null);
        if (refused?.message) {
          const error = new Error(refused.message);
          error.name = 'AccessRefused';
          throw error;
        }
      }
      throw new Error(`${response.status} ${url}`);
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
}

const query = (address: string, endpoint: string, rel?: string) =>
  withClient(
    `${address}/${endpoint}` +
      (rel !== undefined ? `?path=${encodeURIComponent(rel)}` : ''),
  );

export async function info(address: string, timeout = 5000) {
  const response = await request(`${address}/info`, timeout);
  return (await response.json()) as {
    name: string;
    id: string;
    version: string;
    tracks: number;
    endpoints?: string[];
    public?: string[];
    lan?: string[];
    access?: Access;
    libraries?: Part[];
  };
}

// One of the libraries a server shares (server.ini: several, the phone choosing all or some)
// folder: where it is on the server (told to a device that may change its songs)
export type Part = { name: string; tracks: number; folder?: string };

// A song's file on its server (its libraries' folders told: write rights there), else its path as told
export function servedPath(library: Library, rel: string): string {
  const folders = (library.parts || []).filter(p => p.folder);
  if (folders.length === 1 && (library.parts || []).length === 1) {
    return `${folders[0].folder!.replace(/\/$/, '')}/${rel}`;
  }
  const slash = rel.indexOf('/');
  const part = folders.find(p => p.name === rel.slice(0, slash));
  return part && slash > 0
    ? `${part.folder!.replace(/\/$/, '')}/${rel.slice(slash + 1)}`
    : rel;
}

// The folder a set of songs shares (the deepest one), as a path in the library
export function commonFolder(rels: string[]): string {
  if (!rels.length) {
    return '';
  }
  let common = rels[0].split('/').slice(0, -1);
  for (const rel of rels.slice(1)) {
    const folders = rel.split('/').slice(0, -1);
    let i = 0;
    while (
      i < common.length &&
      i < folders.length &&
      common[i] === folders[i]
    ) {
      i++;
    }
    common = common.slice(0, i);
    if (!common.length) {
      break;
    }
  }
  return common.join('/');
}

// What a server tells this phone about itself now: its access, its libraries (undefined: no answer)
// What a server tells about itself now (Libraries: its access, its libraries, its summary); error: why it did not
// answer (it is then the only field)
export type About = {
  access?: Access;
  libraries: Part[];
  version?: string;
  tracks?: number;
  error?: string;
};
export const aboutOf = (address: string): Promise<About> =>
  info(address, 4000)
    .then(about => ({
      access: about.access,
      libraries: Array.isArray(about.libraries) ? about.libraries : [],
      version: typeof about.version === 'string' ? about.version : undefined,
      tracks: typeof about.tracks === 'number' ? about.tracks : undefined,
    }))
    .catch((e: any) => ({
      libraries: [],
      error: e?.name === 'AbortError' ? 'no answer' : String(e?.message || e),
    }));

// This phone's access to a library, as it tells it (cutemusic/sharing.py /info): approved, allowed (approval off),
// pending (waiting for ag-cute-music --approve number there), denied, revoked; undefined: an older one, or no answer
export type Access = {
  state: 'approved' | 'allowed' | 'pending' | 'denied' | 'revoked';
  number?: number | null;
  message?: string;
  write?: boolean; // may change the songs (ag-cute-music --write number there)
};
export const accessOf = (address: string): Promise<Access | undefined> =>
  info(address, 4000)
    .then(about => about.access)
    .catch(() => undefined);
export const accessAllowed = (access?: Access) =>
  !access || access.state === 'approved' || access.state === 'allowed';

const publicUrls = (value: any): string[] =>
  Array.isArray(value)
    ? value.filter(
        (url: any) => typeof url === 'string' && /^https?:\/\//.test(url),
      )
    : [];

function toTrack(entry: any): Track | null {
  const rel = typeof entry?.path === 'string' ? entry.path : '';
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
    return null;
  }
  return {
    rel,
    title: entry.title || '',
    artist: entry.artist || '',
    albumartist: entry.albumartist || '',
    album: entry.album || '',
    genres: Array.isArray(entry.genres) ? entry.genres : [],
    year: Number(entry.year) || 0,
    track: Number(entry.track) || 0,
    disc: Number(entry.disc) || 0,
    duration: Number(entry.duration) || 0,
    colors: Array.isArray(entry.colors) ? entry.colors : [],
  };
}

// A server's library: all it shares, or those of its libraries chosen (parts: their names)
export async function fetchLibrary(
  address: string,
  parts?: string[],
): Promise<Library> {
  const about = await info(address).catch(() => null);
  const response = await request(
    `${address}/library` +
      (parts?.length
        ? `?libraries=${parts.map(encodeURIComponent).join(',')}`
        : ''),
    60000,
  );
  const data = await response.json();
  const tracks = (data.tracks || []).map(toTrack).filter(Boolean) as Track[];
  return {
    name: data.name || about?.name || address,
    id: data.id || about?.id || address,
    address,
    endpoints: about?.endpoints || [],
    public: publicUrls(data.public || about?.public),
    lanUrls: publicUrls(data.lan || about?.lan),
    parts: Array.isArray(data.libraries) ? data.libraries : about?.libraries,
    write: !!about?.access?.write,
    tracks,
  };
}

// A song's tags or name changed on the server that has it (write rights there: cutemusic/sharing.py POST /tags,
// /rename): the song as it is now ({ok, track, path?}), else {ok: false, error} (read only: its message)
export type Changed = {
  ok: boolean;
  error?: string;
  track?: Track;
  path?: string;
  tracks?: { old: string; track: Track }[]; // /renamefolder: its songs, by their path before
};
async function post(
  address: string,
  endpoint: string,
  body: any,
): Promise<Changed> {
  await ready;
  try {
    const response = await fetch(withClient(`${address}${endpoint}`), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AGCuteMusic-Client-Id': clientId,
        'X-AGCuteMusic-Client': encodeURIComponent(deviceName()),
        'X-AGCuteMusic-Device': encodeURIComponent(deviceDescription()),
      },
      body: JSON.stringify(body),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok || !answer.ok) {
      return {
        ok: false,
        error: answer.message || answer.error || `HTTP ${response.status}`,
      };
    }
    return {
      ok: true,
      track: answer.track ? toTrack(answer.track) || undefined : undefined,
      path: answer.path,
      tracks: Array.isArray(answer.tracks)
        ? answer.tracks
            .map((t: any) => ({
              old: String(t?.old || ''),
              track: toTrack(t?.track),
            }))
            .filter((t: any) => t.old && t.track)
        : undefined,
    };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) };
  }
}
// changes: {title, artist, albumartist, album, genre ("a; b"), year, track, disc}: '' removes the tag
export const editTags = (
  library: Library,
  rel: string,
  changes: Record<string, string>,
) => post(library.address, '/tags', { ...changes, path: rel });
// the song moved to its music folder's Trash there (put back by hand; Empty Trash there deletes it), out of its library
export const trashSong = (library: Library, rel: string) =>
  post(library.address, '/trash', { path: rel });
// name: the file's new name in its folder (its extension kept)
export const renameSong = (library: Library, rel: string, name: string) =>
  post(library.address, '/rename', { path: rel, name });
// name: the new name of the folder of the song at rel, where it is (not the library's own folder)
export const renameFolder = (library: Library, rel: string, name: string) =>
  post(library.address, '/renamefolder', { path: rel, name });

export function fileUrl(library: Library, rel: string): string {
  if (isLocal(library)) {
    const track = trackOf(library, rel);
    return track ? localUrl(track) : '';
  }
  if (isPodcast(library)) {
    return episodeUrl(rel);
  }
  // saved on the phone: played from there (the saved library's songs, and a LAN library's saved ones)
  const saved = savedUrl(savedId(library), rel);
  if (saved || library.kind === 'saved') {
    return saved || '';
  }
  if (library.endpoints.includes('file/')) {
    return withClient(
      `${library.address}/file/${rel
        .split('/')
        .map(encodeURIComponent)
        .join('/')}`,
    );
  }
  return query(library.address, 'file', rel);
}

export const coverUrl = (library: Library, rel: string) =>
  isPodcast(library)
    ? episodeCover(rel)
    : savedCover(savedId(library), rel) ||
      (library.endpoints.includes('cover')
        ? query(library.address, 'cover', rel)
        : null);

export async function extras(library: Library, rel: string): Promise<string[]> {
  try {
    return (await (
      await request(query(library.address, 'extras', rel))
    ).json()) as string[];
  } catch {
    return [];
  }
}

const COVER_NAMES = [
  'cover',
  'folder',
  'front',
  'album',
  'albumart',
  'albumartsmall',
];
const IMAGE = /\.(jpe?g|png|webp|bmp|gif)$/i;

// An older library (no /cover): cover.jpg and the like in the song's folder, else its only image
export async function folderCover(
  library: Library,
  rel: string,
): Promise<string | null> {
  if (isPodcast(library)) {
    return null;
  }
  const folder = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  const images = (await extras(library, rel)).filter(
    path =>
      IMAGE.test(path) &&
      (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '') ===
        folder,
  );
  const stem = (path: string) =>
    (path.split('/').pop() || '').replace(/\.[^.]+$/, '').toLowerCase();
  const found = COVER_NAMES.map(name =>
    images.find(path => stem(path) === name),
  ).find(Boolean);
  const chosen = found || (images.length === 1 ? images[0] : null);
  return chosen ? query(library.address, 'file', chosen) : null;
}

export async function lyrics(
  library: Library,
  rel: string,
): Promise<string | null> {
  if (isPodcast(library)) {
    return null;
  }
  if (isLocal(library)) {
    const track = trackOf(library, rel);
    return track ? localLyrics(track) : null;
  }
  if (savedEntry(savedId(library), rel) || library.kind === 'saved') {
    return savedLyrics(savedId(library), rel);
  }
  if (library.endpoints.includes('lyrics')) {
    try {
      return await (
        await request(query(library.address, 'lyrics', rel))
      ).text();
    } catch {
      return null;
    }
  }
  const sidecar = (await extras(library, rel)).find(path =>
    /\.(lrc|txt)$/i.test(path),
  );
  if (!sidecar) {
    return null;
  }
  try {
    return await (
      await request(query(library.address, 'file', sidecar))
    ).text();
  } catch {
    return null;
  }
}

// A file's technical data (cutemusic/library.py file_details): the phone's own and saved songs read on the
// phone (MediaLibrary.kt, Android; AGMediaLibrary.m, iOS), a LAN library's from it (/fileinfo); null when not known
export type FileInfo = {
  codec: string;
  rate: number;
  bits: number;
  channels: number;
  bitrate: number;
  size: number;
};

export async function fileInfo(
  library: Library,
  rel: string,
): Promise<FileInfo | null> {
  const url = fileUrl(library, rel);
  const native = NativeModules.MediaLibrary;
  if (/^(content|file|ipod-library):/.test(url)) {
    return native?.info ? native.info(url).catch(() => null) : null;
  }
  if (isPodcast(library)) {
    return null; // (streamed: nothing told of it but its kind)
  }
  // (asked even when /info did not list it: a library updated since it was opened has it; an older one says 404)
  try {
    return (await (
      await request(query(library.address, 'fileinfo', rel))
    ).json()) as FileInfo;
  } catch {
    return null;
  }
}

// One line, as the desktop's (visuals.file_info): "FLAC · 44.1 kHz / 16-bit · stereo · 912 kbit/s · 28.4 MB"
export function formatFileInfo(info: FileInfo): string {
  const parts = [info.codec];
  if (info.rate) {
    parts.push(
      `${+(info.rate / 1000).toFixed(3)} kHz${
        info.bits ? ` / ${info.bits}-bit` : ''
      }`,
    );
  }
  if (info.channels) {
    parts.push(
      info.channels === 1
        ? 'mono'
        : info.channels === 2
        ? 'stereo'
        : `${info.channels} channels`,
    );
  }
  if (info.bitrate) {
    parts.push(`${Math.round(info.bitrate / 1000)} kbit/s`);
  }
  if (info.size) {
    parts.push(
      info.size >= 1e6
        ? `${(info.size / 1e6).toFixed(1)} MB`
        : `${Math.max(1, Math.round(info.size / 1e3))} KB`,
    );
  }
  return parts.join(' \u00b7 ');
}

// [(seconds, line)] of a synced .lrc, or null when it has no time stamps (library.py parse_lrc)
export function parseLrc(text: string): [number, string][] | null {
  const stamp = /\[(\d+):(\d+(?:[.:]\d+)?)\]/g;
  const lines: [number, string][] = [];
  for (const raw of text.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(stamp)];
    if (!stamps.length) {
      continue;
    }
    const words = raw.replace(stamp, '').trim();
    for (const [, minutes, seconds] of stamps) {
      lines.push([
        Number(minutes) * 60 + Number(seconds.replace(':', '.')),
        words,
      ]);
    }
  }
  return lines.length ? lines.sort((a, b) => a[0] - b[0]) : null;
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0));
  const mm = String(Math.floor(s / 60) % 60).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return s >= 3600
    ? `${Math.floor(s / 3600)}:${mm}:${ss}`
    : `${Math.floor(s / 60)}:${ss}`;
}
