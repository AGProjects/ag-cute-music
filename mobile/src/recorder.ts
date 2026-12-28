// The Recorder (the browser's Recorder tab, RecorderView.tsx): a microphone measured and recorded, the NoiseMeter
// module (Android: NoiseMeter.kt; iOS: modules/ag-noise-meter). Live: the level every 25 ms (RMS, peak, the spectrum in log spaced bands), read as
// a sound level meter does (Fast 125 ms, A or Z weighted, Leq, its minimum and maximum, when the maximum was). A
// recording: its audio (WAV), its levels (the 25 ms frames, for the VU meter played back; a Leq a second, for the
// graph), the reading's figures, its photos, under a name, in Recordings/<id>/ of the app's documents. While it is
// made, in Recordings/.recording-<id>/: its audio, and every KEEP seconds what is measured so far (keepTake), the
// native side making the audio good on the storage as often; one left there by a crash is saved at the next start
// (recoverRecordings).

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  DeviceEventEmitter,
  NativeEventEmitter,
  NativeModules,
  PermissionsAndroid,
  Platform,
} from 'react-native';
import {
  DocumentDirectoryPath,
  LibraryDirectoryPath,
  copyFile,
  exists,
  mkdir,
  moveFile,
  readDir,
  readFile,
  unlink,
  writeFile,
} from '@dr.pogodin/react-native-fs';
import AsyncStorage from '@react-native-async-storage/async-storage';
import TrackPlayer from 'react-native-track-player';

import { ui } from './log';
import type { Frame } from './levels';

const Native = NativeModules.NoiseMeter;
export const recorderAvailable = !!Native;
type Events = {
  addListener: (
    event: string,
    listener: (data: any) => void,
  ) => { remove: () => void };
};
const events: Events | null =
  Platform.OS === 'android'
    ? (DeviceEventEmitter as unknown as Events)
    : Native
    ? (new NativeEventEmitter(Native) as unknown as Events)
    : null;

// (iOS: under Library, out of the app's folder in Files: there only the audio, Documents/Recordings/<name>, which
// the library reads as the app folder's songs)
const IOS = Platform.OS === 'ios';
export const DIR = `${
  IOS && LibraryDirectoryPath ? LibraryDirectoryPath : DocumentDirectoryPath
}/Recordings`;
// a recording's audio on iOS: its library path (Recordings/<name>) in the app's folder
const audioPath = (r: Recording) => `${DocumentDirectoryPath}/${r.file}`;
// its audio as a URI, for what reads it (transcribe.ts)
export const audioUri = (r: Recording) =>
  IOS
    ? `file://${encodeURI(audioPath(r)).replace(/#/g, '%23')}` // (a # in its name)
    : `content://media/external/audio/media/${r.mediaId}`;
export const FRAME = 0.025; // s a level frame
const FAST = 0.125; // s: the Fast time weighting
const SETTLE = 1; // s after a start or a reset before the minimum and maximum are taken
export const FLOOR = -120;

export type Weighting = 'A' | 'Z';

// What the Recorder is for: what the microphone gives (Android's processing on for voice only), what is shown big,
// how it is saved (recorder.ts, RecorderView.tsx)
export type Profile = 'voice' | 'loudest' | 'quietest' | 'nature';
export const PROFILES: [Profile, string][] = [
  ['voice', 'Voice'],
  ['loudest', 'Loudest'],
  ['quietest', 'Quietest'],
  ['nature', 'Nature'],
];
export type Options = { profile: Profile; stereo: boolean; lowCut: boolean };
// how a profile's recordings are saved: voice AAC, nature 24 bit WAV (a quiet microphone's detail under 16 bits'
// -96 dBFS), the others 16 bit WAV
export type Format = 'wav' | 'wav24' | 'aac';
export const formatOf = (profile: Profile): Format =>
  profile === 'voice' ? 'aac' : profile === 'nature' ? 'wav24' : 'wav';
export type Input = { id: number; name: string; kind: string };
export const BOTH = -2; // the input of the phone's built-in microphones together, a channel each (NoiseMeter.kt)
// an output the input can be monitored on (a headset: never the phone's speaker); delayed: Bluetooth's
export type Output = { id: number; name: string; delayed: boolean };
export type Level = {
  rms: number;
  channels?: number[]; // each channel's RMS (dBFS)
  same?: boolean; // two channels that are one microphone twice (BOTH on a phone that gives no stereo)
  peak: number;
  bands: number[];
  low: number;
  high: number;
};

export type Recording = {
  version: 1;
  id: string;
  name: string; // the song's title in the library
  album: string; // its album there (a place, an occasion)
  started: number; // ms since 1970: its year there too
  duration: number; // s
  file: string; // the audio's path as the phone's library has it (Recordings/AG CuteMusic/<name>.wav)
  mediaId: number;
  input: string;
  weighting: Weighting;
  calibration: number; // dB SPL at 0 dBFS; 0: none (dBFS)
  frames: string; // base64: a byte a FRAME, -2 x the weighted level in dBFS
  seconds: number[]; // the Leq of each second, calibrated
  leq: number | null;
  min: number | null;
  max: number | null;
  maxAt: number | null; // s from the start
  l10: number | null;
  l50: number | null;
  l90: number | null;
  photos: string[]; // file names in its folder, the first the cover
  profile?: Profile; // (none: loudest, the first ones)
  markers?: number[]; // s from the start, marked while recording
  pressedAt?: number; // s from the start where Record was pressed (what was heard before it kept)
  artist?: string; // the user's name when saved (Settings…: Your name): its artist in the library
  channels?: number;
  place?: Place; // where it was made
  transcript?: string; // what is said in it: synced lines, an .lrc's (transcribe.ts)
  transcribing?: Transcribing; // asked of a nearby computer, not done yet
};
export type Place = {
  latitude: number;
  longitude: number;
  accuracy: number; // m
  altitude?: number;
};
export type Transcribing = { dev: string; name: string; job: string };

// What a recording is in the library (local.ts): its tags
export const RECORDER_ARTIST = 'Recorder'; // (no name given yet)
export const RECORDER_GENRE = 'My Memos';

export const unitOf = (weighting: Weighting, calibration: number) =>
  calibration ? `dB(${weighting})` : `dBFS (${weighting})`;

// The A curve's power gain at f (IEC 61672), 1 at 1 kHz
function aGain(f: number) {
  const f2 = f * f;
  const ra =
    (12194 ** 2 * f2 * f2) /
    ((f2 + 20.6 ** 2) *
      Math.sqrt((f2 + 107.7 ** 2) * (f2 + 737.9 ** 2)) *
      (f2 + 12194 ** 2));
  return (ra * 10 ** (2 / 20)) ** 2;
}

// dB to add to the flat level for the A weighted one: how much of the sound's power the A curve keeps
export function aCorrection(level: Level) {
  const { bands, low, high } = level;
  if (!bands?.length) {
    return 0;
  }
  const lo = Math.log2(low);
  const hi = Math.log2(high);
  let total = 0;
  let weighted = 0;
  bands.forEach((db, i) => {
    const power = 10 ** (db / 10);
    total += power;
    weighted +=
      power * aGain(2 ** (lo + ((hi - lo) * (i + 0.5)) / bands.length));
  });
  return total > 0 && weighted > 0 ? 10 * Math.log10(weighted / total) : 0;
}

// The level as a sound level meter shows it (dBFS: the calibration added by the reader)
export class Reading {
  power = 0;
  energy = 0;
  time = 0;
  low: number | null = null;
  high: number | null = null;
  highAt: number | null = null;
  seconds: number[] = []; // each second's Leq (dBFS)
  private second = 0;
  private secondTime = 0;

  add(db: number, dt: number) {
    const power = 10 ** (Math.max(FLOOR, db) / 10);
    this.power = this.power
      ? this.power + (power - this.power) * (1 - Math.exp(-dt / FAST))
      : power;
    this.energy += power * dt;
    this.time += dt;
    this.second += power * dt;
    this.secondTime += dt;
    if (this.secondTime >= 1) {
      this.seconds.push(10 * Math.log10(this.second / this.secondTime));
      this.second = this.secondTime = 0;
    }
    if (this.time > SETTLE) {
      const fast = this.fast;
      if (this.low === null || fast < this.low) {
        this.low = fast;
      }
      if (this.high === null || fast > this.high) {
        this.high = fast;
        this.highAt = this.time;
      }
    }
  }

  get fast() {
    return this.power > 0 ? 10 * Math.log10(this.power) : FLOOR;
  }

  get leq() {
    return this.energy > 0 && this.time
      ? 10 * Math.log10(this.energy / this.time)
      : null;
  }
}

// The level exceeded p % of the time (L10: the loud moments, L90: the background)
export function percentile(seconds: number[], p: number): number | null {
  if (!seconds.length) {
    return null;
  }
  const sorted = [...seconds].sort((a, b) => b - a);
  return sorted[
    Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  ];
}

// Settings: the input chosen, the weighting, each input's calibration, the reference recording
async function get<T>(key: string, fallback: T): Promise<T> {
  try {
    const value = await AsyncStorage.getItem(key);
    return value === null ? fallback : (JSON.parse(value) as T);
  } catch {
    return fallback;
  }
}
const put = (key: string, value: unknown) =>
  AsyncStorage.setItem(key, JSON.stringify(value)).catch(() => {});
export const recorderSettings = {
  input: () => get<string>('recorder/input', ''),
  setInput: (name: string) => put('recorder/input', name),
  // the output the input is heard on as it is measured (Monitor), by name; '' none
  monitor: () => get<string>('recorder/monitor', ''),
  setMonitor: (name: string) => put('recorder/monitor', name),
  weighting: () => get<Weighting>('recorder/weighting', 'A'),
  setWeighting: (w: Weighting) => put('recorder/weighting', w),
  calibrations: () => get<Record<string, number>>('recorder/calibrations', {}),
  setCalibrations: (c: Record<string, number>) =>
    put('recorder/calibrations', c),
  // the user's name: the recordings' artist in the library
  artist: () => get<string>('recorder/artist', ''),
  setArtist: (name: string) => put('recorder/artist', name.trim()),
  profile: () => get<Profile>('recorder/profile', 'loudest'),
  setProfile: (profile: Profile) => put('recorder/profile', profile),
  lowCut: () => get<boolean>('recorder/low_cut', false),
  // Do Not Disturb while recording (Android, once the app has its access)
  silence: () => get<boolean>('recorder/silence', false),
  setSilence: (on: boolean) => put('recorder/silence', on),
  setLowCut: (on: boolean) => put('recorder/low_cut', on),
  // where each recording is made saved with it, once the user has allowed the location
  place: () => get<boolean>('recorder/place', true),
  setPlace: (on: boolean) => put('recorder/place', on),
  // each input's lowest background seen (L90, dBFS): its own noise, near enough
  floors: () => get<Record<string, number>>('recorder/floors', {}),
  setFloors: (floors: Record<string, number>) => put('recorder/floors', floors),
  reference: () => get<string | null>('recorder/reference', null),
  setReference: (id: string | null) => put('recorder/reference', id),
};

async function microphonePermission() {
  if (Platform.OS !== 'android') {
    return true;
  }
  const permission = PermissionsAndroid.PERMISSIONS.RECORD_AUDIO;
  if (await PermissionsAndroid.check(permission)) {
    return true;
  }
  return (
    (await PermissionsAndroid.request(permission)) ===
    PermissionsAndroid.RESULTS.GRANTED
  );
}

// Where the phone is, for a recording's place (Settings…: Save the location); null: off, not allowed, not known
export async function whereNow(): Promise<Place | null> {
  try {
    return Native?.location && (await recorderSettings.place())
      ? await Native.location()
      : null;
  } catch {
    return null;
  }
}

// The location permission, asked once: when the Recorder first opens, or when the setting is turned on (again)
export async function askPlace(again = false): Promise<boolean> {
  if (!Native?.location) {
    return false;
  }
  if (!again) {
    if (!(await recorderSettings.place()) || (await get(PLACE_ASKED, false))) {
      return false;
    }
  }
  put(PLACE_ASKED, true);
  if (Platform.OS !== 'android') {
    return Native.locationPermission();
  }
  // (Android 12+: both asked at once, the user may give the approximate one alone)
  const { ACCESS_FINE_LOCATION, ACCESS_COARSE_LOCATION } =
    PermissionsAndroid.PERMISSIONS;
  const answers = await PermissionsAndroid.requestMultiple([
    ACCESS_FINE_LOCATION,
    ACCESS_COARSE_LOCATION,
  ]);
  const given = Object.values(answers).includes(
    PermissionsAndroid.RESULTS.GRANTED,
  );
  ui('recorder location', given ? 'allowed' : 'not allowed');
  return given;
}
const PLACE_ASKED = 'recorder/place_asked';

// Do Not Disturb access (Android): given; asked for (Android's page for it, the user allows the app there)
export async function dndAllowed(): Promise<boolean> {
  return Native?.dndAllowed ? Native.dndAllowed() : false;
}
export function askDnd() {
  Native?.askDnd?.();
}

export async function listInputs(): Promise<Input[]> {
  return Native ? Native.inputs() : [];
}

export function useInputs(): Input[] {
  const [inputs, setInputs] = useState<Input[]>([]);
  useEffect(() => {
    if (!Native) {
      return;
    }
    listInputs()
      .then(setInputs)
      .catch(() => {});
    const sub = events!.addListener('NoiseMeterInputs', (e: any) =>
      setInputs(e.inputs || []),
    );
    return () => sub.remove();
  }, []);
  return inputs;
}

export function useOutputs(): Output[] {
  const [outputs, setOutputs] = useState<Output[]>([]);
  useEffect(() => {
    if (!Native?.outputs) {
      return;
    }
    Native.outputs()
      .then(setOutputs)
      .catch(() => {});
    const sub = events!.addListener('NoiseMeterInputs', (e: any) =>
      setOutputs(e.outputs || []),
    );
    return () => sub.remove();
  }, []);
  return outputs;
}

// What is measured heard on the output id as it comes (-1: not), while measuring: kept across starts
export function setMonitor(id: number, volume = 1) {
  Native?.monitor?.(id, volume);
}

type Live = {
  error: string | null;
  measuring: string | null; // the input measured, as Android routed it
  level: React.MutableRefObject<Level | null>; // the latest
  levelAt: React.MutableRefObject<number>;
  correction: React.MutableRefObject<number>; // the A weighting's, eased
  listeners: React.MutableRefObject<Set<(db: number, level: Level) => void>>; // each frame: its weighted dBFS
};

// The microphone measured while active and the app in front, or while keep (recording: the screen off too, the
// service keeping the app running): input's id (-1 the system's choice), as the profile wants it (options)
export function useLive(
  active: boolean,
  inputId: number,
  weighting: Weighting,
  options: Options,
  keep: boolean,
): Live {
  const [error, setError] = useState<string | null>(null);
  const [measuring, setMeasuring] = useState<string | null>(null);
  const level = useRef<Level | null>(null);
  const levelAt = useRef(0);
  const correction = useRef(0);
  const listeners = useRef(new Set<(db: number, level: Level) => void>());
  const w = useRef(weighting);
  w.current = weighting;
  const [foreground, setForeground] = useState(
    AppState.currentState === 'active',
  );
  useEffect(() => {
    const sub = AppState.addEventListener('change', s =>
      setForeground(s === 'active'),
    );
    return () => sub.remove();
  }, []);
  const on = active && (foreground || keep);
  const wanted = JSON.stringify(options);
  useEffect(() => {
    if (!Native || !on) {
      return;
    }
    let live = true;
    const sub = events!.addListener('NoiseMeterLevels', (e: Level) => {
      const fresh = Date.now() - levelAt.current > 500;
      const c = aCorrection(e);
      correction.current = fresh
        ? c
        : correction.current + (c - correction.current) * 0.1;
      level.current = e;
      levelAt.current = Date.now();
      const db = e.rms + (w.current === 'A' ? correction.current : 0);
      listeners.current.forEach(listener => listener(db, e));
    });
    (async () => {
      if (!(await microphonePermission())) {
        live &&
          setError(
            'No microphone permission (Android settings: Apps, AG CuteMusic, Permissions)',
          );
        return;
      }
      try {
        const started = await Native.start(inputId, JSON.parse(wanted));
        if (live) {
          setError(null);
          setMeasuring(started?.name || null);
          ui(
            'recorder measuring',
            `${started?.name || 'default input'} ${started?.rate} Hz ${
              started?.channels
            } channel(s) ${wanted}${
              started?.unprocessed ? ' unprocessed' : ''
            }`,
          );
        }
      } catch (e: any) {
        live && setError(e?.message || String(e));
      }
    })();
    return () => {
      live = false;
      sub.remove();
      Native.stop();
      level.current = null;
      setMeasuring(null);
    };
  }, [on, inputId, wanted]);
  // (the same object while nothing in it changes: a new one each render would restart the meters' animation,
  // useMeter, with no time passed: rising, never falling)
  return useMemo(
    () => ({ error, measuring, level, levelAt, correction, listeners }),
    [error, measuring, level, levelAt, correction, listeners],
  );
}

// For the VU meter (meter.ts useMeter): the latest frame, mono on both sides
export function liveFrame(live: Live, weighting: Weighting): Frame | null {
  const l = live.level.current;
  if (!l || Date.now() - live.levelAt.current > 300) {
    return null;
  }
  const a = weighting === 'A' ? live.correction.current : 0;
  const db = l.rms + a;
  const each = l.channels?.length === 2 ? l.channels.map(v => v + a) : null;
  return {
    rms: each ? [each[0], each[1]] : [db, db],
    peak: [l.peak, l.peak],
    spectrum: l.bands,
    low: l.low,
    high: l.high,
  };
}

// Recordings

const newId = () => new Date().toISOString().replace(/[:.]/g, '-');
export const folderOf = (r: Recording | string) =>
  `${DIR}/${typeof r === 'string' ? r : r.id}`;
export const photoPath = (r: Recording, photo: string) =>
  `${folderOf(r)}/${photo}`;

let recordingDir: string | null = null;
let recordingFile = 'audio.wav';
const inUse = new Set<string>(); // the folders being recorded or saved now: not a crash's

export const KEEP = 10; // s between two times what is measured so far is kept

// A recording as measured: what is needed with its audio to save it
export type Take = {
  profile: Profile;
  name: string;
  album: string;
  artist?: string;
  pressed: number; // ms since 1970: when Record was pressed
  duration: number; // s, of its audio
  preroll: number; // s of what was heard before Record, at its audio's start (Quietest: not in its frames)
  frames: number[]; // the weighted level each FRAME, dBFS
  markers: number[];
  channels: number;
  input: string;
  weighting: Weighting;
  calibration: number;
  place?: Place;
};
const asKept = (take: Take) => ({ ...take, frames: encodeFrames(take.frames) });

// What is measured so far, beside its audio: into two files in turn, one of them always whole
let keptIn = 0;
export async function keepTake(take: Take, folder = recordingDir) {
  if (!folder) {
    return;
  }
  keptIn = 1 - keptIn;
  await writeFile(
    `${folder}/take-${keptIn}.json`,
    JSON.stringify({ at: Date.now(), ...asKept(take) }),
    'utf8',
  );
}

async function keptTake(folder: string): Promise<Take | null> {
  let best: any = null;
  for (const n of [0, 1]) {
    try {
      const read = JSON.parse(
        await readFile(`${folder}/take-${n}.json`, 'utf8'),
      );
      if (!best || read.at > best.at) {
        best = read;
      }
    } catch {
      // (not there, or the app gone while it was written: the other one)
    }
  }
  return best && { ...best, frames: Array.from(decodeFrames(best.frames)) };
}

// format: 'wav', 'wav24' (24 bit) or 'aac' (an .m4a): its channels, as measured, and how much of what was heard
// before it was written first (s: the native pre-roll, up to 30 s)
export async function startRecording(
  format: Format,
): Promise<{ channels: number; preroll: number }> {
  const folder = `${DIR}/.recording-${newId()}`;
  inUse.add(folder);
  await mkdir(folder);
  recordingFile = format === 'aac' ? 'audio.m4a' : 'audio.wav';
  const started = await Native.record(
    `${folder}/${recordingFile}`,
    format,
    await recorderSettings.silence(),
  );
  recordingDir = folder;
  return { channels: started?.channels || 1, preroll: started?.preroll || 0 };
}

export async function stopRecording(): Promise<number> {
  return Native.stopRecording();
}

// (a name as a file's: no slashes nor what Android refuses)
const fileName = (name: string) =>
  name
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Recording';

// The recording just stopped into the library, under its name and album (renamed there when the user wants: nothing is
// asked first); the measurement kept here. reading: as it was measured live, else made of its frames
export async function saveTake(
  take: Take,
  reading?: Reading,
): Promise<Recording> {
  const folder = recordingDir!;
  const file = recordingFile;
  recordingDir = null; // (another may start while this one is saved)
  try {
    await keepTake(take, folder).catch(() => {}); // (the app gone while it is saved: saved at the next start)
    return await publishTake(folder, file, take, reading);
  } finally {
    inUse.delete(folder);
  }
}

async function publishTake(
  folder: string,
  file: string,
  take: Take,
  reading?: Reading,
): Promise<Recording> {
  // a Quietest take: measured from the press, what was heard before it left out of its audio
  const trim = take.profile === 'quietest' ? take.preroll : 0;
  let r = reading;
  if (!r) {
    r = new Reading();
    take.frames.forEach(db => r!.add(db, FRAME));
  }
  const cal = (v: number | null) => (v === null ? null : v + take.calibration);
  const seconds = r.seconds.map(v => v + take.calibration);
  const published: { id: number; path: string } = await Native.publish(
    `${folder}/${file}`,
    `${fileName(take.name)}${file.slice(file.lastIndexOf('.'))}`,
    trim,
  );
  const recording: Recording = {
    version: 1,
    id: newId(),
    name: take.name,
    album: take.album,
    started: take.pressed - (trim ? 0 : take.preroll * 1000),
    duration: Math.max(0, take.duration - trim),
    file: published.path,
    mediaId: published.id,
    input: take.input,
    weighting: take.weighting,
    calibration: take.calibration,
    frames: encodeFrames(take.frames),
    seconds,
    leq: cal(r.leq),
    min: cal(r.low),
    max: cal(r.high),
    maxAt: r.highAt,
    l10: percentile(seconds, 10),
    l50: percentile(seconds, 50),
    l90: percentile(seconds, 90),
    photos: [],
    profile: take.profile,
    markers: take.markers,
    artist: take.artist || undefined,
    pressedAt: trim ? undefined : take.preroll || undefined,
    channels: take.channels,
    place: take.place,
  };
  await moveFile(folder, folderOf(recording));
  await writeRecording(recording);
  for (const n of [0, 1]) {
    await unlink(`${folderOf(recording)}/take-${n}.json`).catch(() => {});
  }
  ui(
    'recording saved',
    `${recording.file} (${recording.album}): ${recording.duration.toFixed(
      0,
    )} s, MAX ${recording.max?.toFixed(1)}`,
  );
  return recording;
}

// At start (App.tsx): the recordings a crash left unsaved, saved as they were when last kept, their audio whole; how
// many. One that cannot be read is left where it is; one with no sound in it removed
export async function recoverRecordings(): Promise<number> {
  if (!Native?.recover || !(await exists(DIR))) {
    return 0;
  }
  let saved = 0;
  for (const entry of await readDir(DIR)) {
    const folder = `${DIR}/${entry.name}`;
    if (!entry.name.startsWith('.recording-') || inUse.has(folder)) {
      continue;
    }
    inUse.add(folder);
    try {
      const aac =
        (await exists(`${folder}/audio.m4a`)) ||
        (await exists(`${folder}/audio.aac`));
      const file = aac ? 'audio.m4a' : 'audio.wav';
      const sound = aac || (await exists(`${folder}/${file}`));
      const duration: number = sound
        ? await Native.recover(`${folder}/${file}`)
        : 0;
      if (!duration) {
        ui('recording not recovered', `${entry.name}: nothing in it`);
        await unlink(folder);
        continue;
      }
      const pressed = entry.mtime?.getTime() || Date.now();
      const take: Take = (await keptTake(folder)) || {
        // (before its first keeping, or of an older version: its audio alone)
        profile: aac ? 'voice' : 'loudest',
        name: 'Recording',
        album: dayOf(pressed),
        pressed,
        duration,
        preroll: 0,
        frames: [],
        markers: [],
        channels: 1,
        input: '',
        weighting: 'A',
        calibration: 0,
      };
      await publishTake(folder, file, {
        ...take,
        duration,
        name: `${take.name} (recovered)`,
      });
      saved += 1;
    } catch (e: any) {
      ui('recording not recovered', `${entry.name}: ${e?.message || e}`);
    } finally {
      inUse.delete(folder);
    }
  }
  return saved;
}

// a recording's album: the day it was made ("Friday, 11 December"; its year is the library's year)
export const dayOf = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });

// A recording deleted: its audio off the phone (Android: MediaStore, the row this app made; iOS: its file in the
// app's folder) and its folder (levels, photos)
export async function deleteRecording(r: Recording) {
  const media = NativeModules.MediaLibrary;
  if (IOS) {
    if (r.file && (await exists(audioPath(r)))) {
      await unlink(audioPath(r));
    }
  } else if (r.mediaId && media?.delete) {
    try {
      await media.delete(Number(r.mediaId));
    } catch (e: any) {
      ui('recording not deleted', `${r.file}: ${e?.message || e}`);
      throw e;
    }
  }
  const folder = folderOf(r);
  if (await exists(folder)) {
    await unlink(folder);
  }
  ui('recording deleted', `${r.name} (${r.file})`);
  byPath = null;
  changed.forEach(listener => listener());
}

// A recording renamed: its title in the library (both); on iOS its file too (Files shows it), unless it is queued
// now (the player holds its path: the file left as it is, the title alone changed)
// (album: put in another one too)
export async function renameRecording(
  r: Recording,
  name: string,
  inAlbum = r.album,
): Promise<Recording> {
  const wanted = name.trim() || r.name;
  const album = inAlbum.trim() || r.album;
  if (wanted === r.name && album === r.album) {
    return r;
  }
  let file = r.file;
  if (IOS && r.file && wanted !== r.name) {
    const queued = (
      (await TrackPlayer.getQueue().catch(() => [])) as any[]
    ).some(t => t.rel === r.file);
    const extension = r.file.slice(r.file.lastIndexOf('.'));
    const folder = r.file.slice(0, r.file.lastIndexOf('/') + 1);
    let candidate = `${folder}${fileName(wanted)}${extension}`;
    for (
      let n = 2;
      candidate !== r.file &&
      (await exists(`${DocumentDirectoryPath}/${candidate}`));
      n++
    ) {
      candidate = `${folder}${fileName(wanted)} ${n}${extension}`;
    }
    if (queued) {
      ui('recording renamed', `${r.file}: queued, its file kept`);
    } else if (candidate !== r.file && (await exists(audioPath(r)))) {
      await moveFile(audioPath(r), `${DocumentDirectoryPath}/${candidate}`);
      file = candidate;
    }
  }
  const renamed = await updateRecording(r, { name: wanted, album, file });
  ui('recording renamed', `“${r.name}” → “${wanted}”, in ${album} (${file})`);
  return renamed;
}

export async function writeRecording(r: Recording) {
  await writeFile(`${folderOf(r)}/recording.json`, JSON.stringify(r), 'utf8');
  byPath = null;
  changed.forEach(listener => listener());
}

// Something of a recording changed, whatever else changed meanwhile (its place or its transcript come later): one at a
// time, onto what is written
let updating: Promise<unknown> = Promise.resolve();
export function updateRecording(
  r: Recording,
  change: Partial<Recording> | ((now: Recording) => Partial<Recording>),
): Promise<Recording> {
  const next = updating.then(async () => {
    const now: Recording = JSON.parse(
      await readFile(`${folderOf(r)}/recording.json`, 'utf8'),
    );
    const updated = {
      ...now,
      ...(typeof change === 'function' ? change(now) : change),
    };
    await writeRecording(updated);
    return updated;
  });
  updating = next.catch(() => {});
  return next;
}

export async function addPhoto(r: Recording, uri: string): Promise<Recording> {
  const extension = (uri.match(/\.(\w+)$/)?.[1] || 'jpg').toLowerCase();
  const name = `photo-${Date.now()}.${extension}`;
  await copyFile(uri.replace(/^file:\/\//, ''), photoPath(r, name));
  const updated = await updateRecording(r, now => ({
    photos: [...now.photos, name],
  }));
  ui('recording photo', `${r.name}: ${name}`);
  return updated;
}

const changed = new Set<() => void>();

export async function loadRecordings(): Promise<Recording[]> {
  if (!(await exists(DIR))) {
    return [];
  }
  const found: Recording[] = [];
  for (const entry of await readDir(DIR)) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) {
      continue;
    }
    try {
      found.push(
        JSON.parse(await readFile(`${entry.path}/recording.json`, 'utf8')),
      );
    } catch {}
  }
  return found.sort((a, b) => b.started - a.started);
}

export function useRecordings(): Recording[] {
  const [list, setList] = useState<Recording[]>([]);
  useEffect(() => {
    const load = () =>
      loadRecordings()
        .then(setList)
        .catch(() => {});
    load();
    changed.add(load);
    return () => {
      changed.delete(load);
    };
  }, []);
  return list;
}

// The recordings by their path in the phone's library (local.ts: their tags, their covers)
let byPath: Map<string, Recording> | null = null;
export async function recordingsByPath(): Promise<Map<string, Recording>> {
  if (!byPath) {
    byPath = new Map(
      (await loadRecordings().catch(() => [])).map(r => [r.file, r]),
    );
  }
  return byPath;
}
export const recordingAt = (path: string) => byPath?.get(path) || null;

// the frames: a byte each, -2 x dBFS
declare function btoa(data: string): string;
declare function atob(data: string): string;
export function encodeFrames(values: number[]): string {
  let text = '';
  for (const v of values) {
    text += String.fromCharCode(Math.max(0, Math.min(255, Math.round(-v * 2))));
  }
  return btoa(text);
}
export function decodeFrames(data: string): Float32Array {
  const text = atob(data || '');
  const values = new Float32Array(text.length);
  for (let i = 0; i < text.length; i++) {
    values[i] = -text.charCodeAt(i) / 2;
  }
  return values;
}

// Free room for recordings (bytes)
export const freeSpace = (): Promise<number> =>
  Native ? Native.freeSpace() : Promise.resolve(0);

// A recording played back where it is in the library (Android's MediaPlayer, iOS's AVAudioPlayer: not the music's
// player)
export const playback = {
  play: (r: Recording, from = 0): Promise<number> =>
    Native.play(IOS ? audioPath(r) : audioUri(r), from),
  pause: () => Native.pause(),
  stop: () => Native.stopPlayback(),
  position: (): Promise<number> => Native.position(),
  onEnded: (listener: () => void) => {
    const sub = events!.addListener(
      'NoiseMeterPlayback',
      (e: any) => e?.state === 'ended' && listener(),
    );
    return () => sub.remove();
  },
};
