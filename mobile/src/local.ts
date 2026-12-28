// The phone's own audio, each source a Library like a LAN one; covers, lyrics and VU levels from the native module.
// Android (android/.../MediaLibrary.kt): every audio file its media index knows, made into sources (Music, Messenger
// audio, Recordings, Other audio; never the system's sounds), played from content:// URIs. iOS (modules/
// ag-media-library/ios/AGMediaLibrary.m): the Music app's songs on the device (with the user's leave), the app's own
// folder (On My iPhone > AG CuteMusic: copied in with Files or Finder) and a folder picked in Files; played from
// ipod-library:// and file:// URLs.

import {
  NativeModules,
  PermissionsAndroid,
  Platform,
  Share,
} from 'react-native';

import { albumArtist, displayTitle } from './protocol';
import type { Library, Track } from './protocol';
import type { Recording } from './recorder';
import {
  RECORDER_ARTIST,
  RECORDER_GENRE,
  audioUri,
  photoPath,
  recorderSettings,
  recordingAt,
  recordingsByPath,
} from './recorder';
import { settings } from './settings';

const native = NativeModules.MediaLibrary as
  | {
      tracks(folder: string): Promise<any[]>;
      cover(
        id: number | string,
        albumId: number | string,
        size: number,
      ): Promise<string | null>;
      lyrics(id: number | string): Promise<string | null>;
      levels(id: number | string, modified: number): Promise<string>;
      // Android only
      levelsSoFar?(
        id: number | string,
        modified: number,
        from: number,
      ): Promise<string | null>;
      share?(uri: string, mime: string, title: string): Promise<boolean>;
      // iOS only
      authorization?(ask: boolean): Promise<string>;
      folderName?(): Promise<string | null>;
      pickFolder?(): Promise<string | null>;
      forgetFolder?(): Promise<boolean>;
    }
  | undefined;

const IOS = Platform.OS === 'ios';
export const LOCAL = 'local'; // the local library's id and address
export const localAvailable = !!native;

// iOS: may the Music app's songs be read ("authorized", "denied", "restricted", "notDetermined"); ask: asked now
export async function musicAppAccess(ask: boolean): Promise<string> {
  return native?.authorization
    ? native.authorization(ask).catch(() => 'denied')
    : 'denied';
}

// iOS: the folder picked in Files (its name), picked again, forgotten
export const pickedFolder = async () =>
  (await native?.folderName?.().catch(() => null)) || null;
export async function pickFolder(): Promise<string | null> {
  const name = (await native?.pickFolder?.().catch(() => null)) || null;
  rowsCache = null;
  return name;
}
export async function forgetFolder() {
  await native?.forgetFolder?.().catch(() => false);
  rowsCache = null;
}

// Whether this phone's songs may be read: Android, its permission; iOS, always (its own folder and a folder picked
// need none; the Music app's songs are left out until allowed: musicAppAccess)
export async function permitted(ask: boolean): Promise<boolean> {
  if (IOS) {
    return !!native;
  }
  if (Platform.OS !== 'android') {
    return false;
  }
  const permission =
    Number(Platform.Version) >= 33
      ? PermissionsAndroid.PERMISSIONS.READ_MEDIA_AUDIO
      : PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE;
  if (await PermissionsAndroid.check(permission)) {
    return true;
  }
  return (
    ask &&
    (await PermissionsAndroid.request(permission)) ===
      PermissionsAndroid.RESULTS.GRANTED
  );
}

// The sources the phone's audio is sorted into (address: local, local:messages...)
export type Source =
  | 'music'
  | 'messages'
  | 'recordings'
  | 'other'
  | 'files'
  | 'folder';
export const SOURCES: [Source, string, string][] = IOS
  ? [
      ['music', 'Music app', 'songs on this device'],
      ['files', 'AG CuteMusic folder', 'On My iPhone › AG CuteMusic'],
      ['folder', 'Folder', 'a folder chosen in Files'],
    ]
  : [
      ['music', 'Music', 'This phone'],
      ['messages', 'Messenger audio', 'WhatsApp, Telegram, Signal…'],
      ['recordings', 'Recordings', 'the recorder, voice notes, calls'],
      ['other', 'Other audio', 'apps, podcasts, audiobooks, other files'],
    ];
// Where the Recorder's recordings are in the library: Android, This phone (with the music); iOS, in the app's
// folder (Documents/Recordings/: AGNoiseMeter.m publish) but shown with any of this device's sources, whatever
// their switches (AGMediaLibrary.m: a "recordings" source of their own, read always)
export const RECORDINGS_SOURCE: Source = 'music';

// The library to show the recordings in (the Recorder's "In the library"): this device's one shown, else the
// first one on (iOS: Music app, AG CuteMusic folder, the folder picked), else This phone's music turned on
export async function recordingsLibrary(
  shown?: string | null,
  turnOn = true, // none on: This phone's music turned on; false: null
): Promise<{ address: string; name: string } | null> {
  const label = (source: Source) =>
    IOS ? SOURCES.find(([key]) => key === source)![1] : 'This phone';
  const current = shown ? sourceOf(shown) : null;
  if (current && (IOS || current === 'music')) {
    return { address: shown!, name: label(current) };
  }
  const off = await disabledSources();
  const candidates: Source[] = IOS ? ['music', 'files', 'folder'] : ['music'];
  let source = candidates.find(s => !off.includes(s));
  if (!source && !turnOn) {
    return null;
  }
  if (!source) {
    source = RECORDINGS_SOURCE;
    await setSourceEnabled(source, true);
  }
  return { address: sourceAddress(source), name: label(source) };
}
export const sourceAddress = (source: Source) =>
  source === 'music' ? LOCAL : `${LOCAL}:${source}`;
export const sourceOf = (address: string): Source | null => {
  if (address === LOCAL) {
    return 'music';
  }
  const source = address.startsWith(`${LOCAL}:`)
    ? address.slice(LOCAL.length + 1)
    : '';
  return SOURCES.some(([key]) => key === source) ? (source as Source) : null;
};

const MESSENGERS =
  /(^|\/)(WhatsApp|Telegram|Signal|Viber|Messenger)( [^/]*)?\//i;
const RECORDINGS =
  /^Recordings\/|(^|\/)(Call ?recordings?|Voice ?(notes|recorder|recordings?)|Sound ?recordings?)\//i;
const SYSTEM = /^(Notifications|Ringtones|Alarms)\//i;
const OWN_RECORDINGS = /(^|\/)AG CuteMusic\//; // Recordings/AG CuteMusic/, Music/Voice Recordings/AG CuteMusic/
const OTHER = /^(Android|Podcasts|Audiobooks)\//i;

// Where a file goes, by its path and what Android says it is (kinds); null: the system's sounds, nowhere. (iOS: the
// row says it: source)
function sourceOfRow(
  path: string,
  kinds: string[],
  source?: Source,
): Source | null {
  if (source) {
    return source;
  }
  if (
    SYSTEM.test(path) ||
    ['ringtone', 'notification', 'alarm'].some(k => kinds.includes(k))
  ) {
    return null;
  }
  if (MESSENGERS.test(path)) {
    return 'messages';
  }
  // the Recorder's (recorder.ts): with the phone's music, by their year, album and genre (My Memos)
  if (OWN_RECORDINGS.test(path)) {
    return 'music';
  }
  if (RECORDINGS.test(path) || kinds.includes('recording')) {
    return 'recordings';
  }
  if (kinds.includes('music') && !OTHER.test(path)) {
    return 'music';
  }
  return 'other';
}
export const isMusicPath = (path: string) =>
  sourceOfRow(path, ['music']) === 'music';

let rowsCache: { at: number; rows: any[] } | null = null;
// read again at the next load (a recording just saved)
export const forgetRows = () => {
  rowsCache = null;
};
async function allRows(): Promise<any[]> {
  if (rowsCache && Date.now() - rowsCache.at < 5000) {
    return rowsCache.rows;
  }
  // (iOS: the sources turned off not read at all: skip:music,folder)
  const off = IOS ? await disabledSources() : [];
  const rows = await native!.tracks(off.length ? `skip:${off.join(',')}` : '');
  rowsCache = { at: Date.now(), rows };
  return rows;
}

// This device's sources turned off (Libraries: each one's checkbox): neither read nor shown, never the default
export const disabledSources = async (): Promise<Source[]> =>
  (await settings.disabledSources()) as Source[];
export async function setSourceEnabled(source: Source, on: boolean) {
  const off = (await disabledSources()).filter(s => s !== source);
  await settings.setDisabledSources(on ? off : [...off, source]);
  rowsCache = null;
}

// How many files each source has (the Libraries sheet: only those with some)
export async function localCounts(): Promise<Record<Source, number> | null> {
  if (!native || !(await permitted(false))) {
    return null;
  }
  const counts: Record<Source, number> = {
    music: 0,
    messages: 0,
    recordings: 0,
    other: 0,
    files: 0,
    folder: 0,
  };
  for (const row of await allRows()) {
    const source = sourceOfRow(row.path, row.kinds || [], row.source);
    if (source) {
      counts[source]++;
    }
  }
  return counts;
}

export async function loadLocal(address: string = LOCAL): Promise<Library> {
  if (!native) {
    throw new Error('This phone’s music is not available here yet');
  }
  if (!(await permitted(true))) {
    throw new Error(
      'AG CuteMusic may not read the music on this phone (Settings → Apps → AG CuteMusic → Permissions)',
    );
  }
  const source = sourceOf(address) || 'music';
  if ((await disabledSources()).includes(source)) {
    const [, label] = SOURCES.find(([key]) => key === source)!;
    throw new Error(`${label} is turned off (Libraries)`);
  }
  if (IOS && source === 'music') {
    await musicAppAccess(true); // (asked once: allowed, its songs are in the rows)
    rowsCache = null;
  }
  // (iOS: the Recorder's recordings with every source of this device: AGMediaLibrary.m reads them always)
  const rows = (await allRows()).filter(row => {
    const of = sourceOfRow(row.path, row.kinds || [], row.source);
    return of === source || (IOS && of === 'recordings');
  });
  // the Recorder's recordings (recorder.ts): their name, album and year as given there, whatever the file says
  const recordings = await recordingsByPath();
  const me = (await recorderSettings.artist()) || RECORDER_ARTIST;
  const tracks: Track[] = rows.map(row => {
    const recording = recordings.get(row.path);
    return recording
      ? {
          rel: row.path,
          title: recording.name,
          artist: recording.artist || me,
          albumartist: recording.artist || me,
          album: recording.album,
          genres: [RECORDER_GENRE],
          year: new Date(recording.started).getFullYear(),
          track: 0,
          disc: 0,
          duration: row.duration || recording.duration,
          colors: [],
          mediaId: row.id,
          albumId: row.albumId,
          modified: row.modified,
          url: row.url,
        }
      : {
          rel: row.path,
          title: row.title || '',
          artist: row.artist || '',
          albumartist: row.albumartist || '',
          album: row.album || '',
          genres: row.genre
            ? String(row.genre)
                .split(/\s*[;/]\s*/)
                .filter(Boolean)
            : [],
          year: row.year || 0,
          track: row.track || 0,
          disc: row.disc || 0,
          duration: row.duration || 0,
          colors: [],
          mediaId: row.id,
          albumId: row.albumId,
          modified: row.modified,
          url: row.url,
        };
  });
  const [, label] = SOURCES.find(([key]) => key === source)!;
  return {
    name: await sourceName(source, label),
    id: sourceAddress(source),
    address: sourceAddress(source),
    endpoints: [],
    tracks,
    kind: 'local',
  };
}

// A source's name as shown: Android's music "This phone"; iOS's picked folder its own name
async function sourceName(source: Source, label: string): Promise<string> {
  if (!IOS) {
    return source === 'music' ? 'This phone' : label;
  }
  if (source === 'folder') {
    return (await pickedFolder()) || label;
  }
  return label;
}

// The source to show at a first start, or after the library used last went away: Android, its music; iOS, the
// first with songs (the app's folder, a folder picked, the Music app's when allowed), else none (Libraries shown)
export async function defaultLocal(): Promise<{
  id: string;
  name: string;
  address: string;
} | null> {
  if (!native) {
    return null;
  }
  if (!IOS) {
    return (await disabledSources()).includes('music')
      ? null
      : { id: LOCAL, name: 'This phone', address: LOCAL };
  }
  const counts = await localCounts();
  const off = await disabledSources();
  for (const source of ['files', 'folder', 'music'] as Source[]) {
    if (counts && counts[source] > 0 && !off.includes(source)) {
      const [, label] = SOURCES.find(([key]) => key === source)!;
      const address = sourceAddress(source);
      return { id: address, name: await sourceName(source, label), address };
    }
  }
  return null;
}

export const isLocal = (library: Library | undefined | null) =>
  library?.kind === 'local';

// An audio file of the phone's handed to another app (the share sheet); null: it cannot be, as a file. file: its name
// or path, for its type
function shareAudio(
  url: string,
  file: string,
  title: string,
): Promise<unknown> | null {
  if (!IOS && native?.share) {
    const mime = /\.m4a$/i.test(file)
      ? 'audio/mp4'
      : /\.wav$/i.test(file)
      ? 'audio/x-wav'
      : 'audio/*';
    return native.share(url, mime, title);
  }
  return IOS && url.startsWith('file://') ? Share.share({ url, title }) : null;
}

// A recording's audio (the Recorder's Share)
export async function shareRecording(r: Recording) {
  const shared = shareAudio(audioUri(r), r.file, r.name);
  if (!shared) {
    throw new Error('its audio cannot be shared on this device');
  }
  await shared;
}

// A song handed to another app (the share sheet): the phone's own as its file, any other (a LAN library's, a saved
// one) as its title and artist
export async function shareTrack(library: Library | undefined, track: Track) {
  const title = displayTitle(track);
  if (track.podcast) {
    // an episode: its page, else its sound's address (the sheet's Copy has it too)
    const link = track.link || track.stream || track.podcast;
    return Share.share({
      message: `${title} — ${track.album}\n${link}`,
      title,
    });
  }
  const text = [title, albumArtist(track), track.album]
    .filter(Boolean)
    .join(' — ');
  if (library?.kind === 'local' && native) {
    const shared = shareAudio(localUrl(track), track.rel, title);
    if (shared) {
      return shared;
    }
  }
  return Share.share({ message: text, title });
}

// The phone's own copy of a song of another library (the same tags, its length within 2 s): played instead when
// this phone is the output (player.ts), no Wi-Fi then. From the sources read without asking (Android: when allowed;
// iOS: its folders only, the Music app's songs no file another player could fetch when handed over), read again
// after a minute.
type Copies = Map<string, { library: Library; track: Track }[]>;
const foldText = (text: any) =>
  String(text || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
const copyKey = (t: Track) =>
  [
    foldText(t.albumartist || t.artist),
    foldText(t.album),
    t.disc || 0,
    t.track || 0,
    foldText(t.title),
  ].join('\u0000');
let copies: { at: number; index: Promise<Copies> } | null = null;
async function readCopies(): Promise<Copies> {
  const index: Copies = new Map();
  if (!native || !(await permitted(false))) {
    return index;
  }
  const off = await disabledSources();
  const sources: Source[] = IOS ? ['files', 'folder'] : ['music'];
  for (const source of sources.filter(s => !off.includes(s))) {
    try {
      const library = await loadLocal(sourceAddress(source));
      for (const track of library.tracks) {
        if (track.album && track.title) {
          const key = copyKey(track);
          index.set(key, [...(index.get(key) || []), { library, track }]);
        }
      }
    } catch {}
  }
  return index;
}
// Whether two songs are the same (their tags, as localCopy matches them; their length within 2 s)
export const sameSong = (a: Track, b: Track) =>
  !!a.album &&
  !!a.title &&
  copyKey(a) === copyKey(b) &&
  (!a.duration || !b.duration || Math.abs(a.duration - b.duration) <= 2);

export async function localCopy(
  t: Track,
): Promise<{ library: Library; track: Track } | null> {
  if (!t.album || !t.title) {
    return null;
  }
  if (!copies || Date.now() - copies.at > 60000) {
    copies = { at: Date.now(), index: readCopies() };
  }
  const found = (await copies.index).get(copyKey(t)) || [];
  return (
    found.find(
      ({ track }) =>
        !t.duration ||
        !track.duration ||
        Math.abs(track.duration - t.duration) <= 2,
    ) || null
  );
}

export function localUrl(track: Track) {
  return track.url || `content://media/external/audio/media/${track.mediaId}`;
}

export async function localCover(
  track: Track,
  size: number,
): Promise<string | null> {
  // a recording's: its first photo (where it was made)
  const recording = recordingAt(track.rel);
  if (recording?.photos.length) {
    return `file://${photoPath(recording, recording.photos[0])}`;
  }
  // songs shared from other apps (SharedAudio.kt): each its own picture (a video's frame), not their folder's
  // "album" (one for all of them): asked by the song
  const shared = !IOS && track.rel.startsWith('Music/AG CuteMusic/Shared/');
  return native && track.mediaId
    ? native
        .cover(
          track.mediaId,
          shared ? 0 : track.albumId || (IOS ? '' : 0),
          Math.round(size),
        )
        .catch(() => null)
    : null;
}

export async function localLyrics(track: Track): Promise<string | null> {
  // (a memo written down: its transcript, transcribe.ts)
  const said = (await recordingsByPath().catch(() => null))?.get(
    track.rel,
  )?.transcript;
  if (said) {
    return said;
  }
  return native && track.mediaId
    ? native.lyrics(track.mediaId).catch(() => null)
    : null;
}

// (throws why they could not be worked out: levels.ts tells it). soFar: given the frames worked out since the last
// time, every SO_FAR ms while it goes on (Android): the meters start with the first ones
const SO_FAR = 400;
export async function localLevels(
  track: Track,
  soFar?: (part: any) => void,
): Promise<any> {
  if (!native || !track.mediaId) {
    throw new Error('no file of this phone');
  }
  const { mediaId, modified = 0 } = track;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  let from = 0;
  const look = async () => {
    try {
      const text = await native.levelsSoFar!(mediaId, modified, from);
      const part = text ? JSON.parse(text) : null;
      if (!done && part?.frames) {
        from += part.frames;
        soFar!(part);
      }
    } catch {}
    if (!done) {
      timer = setTimeout(look, SO_FAR);
    }
  };
  if (soFar && native.levelsSoFar) {
    timer = setTimeout(look, SO_FAR);
  }
  try {
    return JSON.parse(await native.levels(mediaId, modified));
  } finally {
    done = true;
    clearTimeout(timer);
  }
}
