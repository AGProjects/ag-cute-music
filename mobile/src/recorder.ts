// The Recorder (the browser's Recorder tab, RecorderView.tsx): a microphone measured and recorded, Android's
// NoiseMeter module (NoiseMeter.kt). Live: the level every 25 ms (RMS, peak, the spectrum in log spaced bands), read as
// a sound level meter does (Fast 125 ms, A or Z weighted, Leq, its minimum and maximum, when the maximum was). A
// recording: its audio (WAV), its levels (the 25 ms frames, for the VU meter played back; a Leq a second, for the
// graph), the reading's figures, its photos, under a name, in Recordings/<id>/ of the app's documents.

import { useEffect, useRef, useState } from 'react';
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

export const DIR = `${DocumentDirectoryPath}/Recordings`;
export const FRAME = 0.025; // s a level frame
const FAST = 0.125; // s: the Fast time weighting
const SETTLE = 1; // s after a start or a reset before the minimum and maximum are taken
export const FLOOR = -120;

export type Weighting = 'A' | 'Z';
export type Input = { id: number; name: string; kind: string };
export type Level = {
  rms: number;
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
};

// What a recording is in the library (local.ts): its tags
export const RECORDER_ARTIST = 'Recorder';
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
  weighting: () => get<Weighting>('recorder/weighting', 'A'),
  setWeighting: (w: Weighting) => put('recorder/weighting', w),
  calibrations: () => get<Record<string, number>>('recorder/calibrations', {}),
  setCalibrations: (c: Record<string, number>) =>
    put('recorder/calibrations', c),
  album: () => get<string>('recorder/album', ''),
  setAlbum: (album: string) => put('recorder/album', album),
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

type Live = {
  error: string | null;
  measuring: string | null; // the input measured, as Android routed it
  level: React.MutableRefObject<Level | null>; // the latest
  levelAt: React.MutableRefObject<number>;
  correction: React.MutableRefObject<number>; // the A weighting's, eased
  listeners: React.MutableRefObject<Set<(db: number, level: Level) => void>>; // each frame: its weighted dBFS
};

// The microphone measured while active (the Recorder shown, the app in front, or recording): input's id (-1 the
// system's choice)
export function useLive(
  active: boolean,
  inputId: number,
  weighting: Weighting,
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
  const on = active && foreground;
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
        const started = await Native.start(inputId);
        if (live) {
          setError(null);
          setMeasuring(started?.name || null);
          ui(
            'recorder measuring',
            `${started?.name || 'default input'} ${started?.rate} Hz${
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
  }, [on, inputId]);
  return { error, measuring, level, levelAt, correction, listeners };
}

// For the VU meter (meter.ts useMeter): the latest frame, mono on both sides
export function liveFrame(live: Live, weighting: Weighting): Frame | null {
  const l = live.level.current;
  if (!l || Date.now() - live.levelAt.current > 300) {
    return null;
  }
  const db = l.rms + (weighting === 'A' ? live.correction.current : 0);
  return {
    rms: [db, db],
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

export async function startRecording(): Promise<string> {
  const folder = `${DIR}/.recording-${newId()}`;
  await mkdir(folder);
  await Native.record(`${folder}/audio.wav`);
  recordingDir = folder;
  return folder;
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

// Into the library under name, in album; the measurement kept here
export async function saveRecording(
  r: Omit<Recording, 'id' | 'version' | 'photos' | 'file' | 'mediaId'>,
): Promise<Recording> {
  const folder = recordingDir!;
  recordingDir = null;
  const published: { id: number; path: string } = await Native.publish(
    `${folder}/audio.wav`,
    `${fileName(r.name)}.wav`,
  );
  const recording: Recording = {
    ...r,
    version: 1,
    id: newId(),
    photos: [],
    file: published.path,
    mediaId: published.id,
  };
  await moveFile(folder, folderOf(recording));
  await writeRecording(recording);
  recorderSettings.setAlbum(recording.album);
  ui(
    'recording saved',
    `${recording.file} (${recording.album}): ${recording.duration.toFixed(
      0,
    )} s, MAX ${recording.max?.toFixed(1)}`,
  );
  return recording;
}

export async function discardRecording() {
  const folder = recordingDir;
  recordingDir = null;
  if (folder && (await exists(folder))) {
    await unlink(folder);
  }
}

export async function writeRecording(r: Recording) {
  await writeFile(`${folderOf(r)}/recording.json`, JSON.stringify(r), 'utf8');
  byPath = null;
  changed.forEach(listener => listener());
}

export async function addPhoto(r: Recording, uri: string): Promise<Recording> {
  const extension = (uri.match(/\.(\w+)$/)?.[1] || 'jpg').toLowerCase();
  const name = `photo-${Date.now()}.${extension}`;
  await copyFile(uri.replace(/^file:\/\//, ''), photoPath(r, name));
  const updated = { ...r, photos: [...r.photos, name] };
  await writeRecording(updated);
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
