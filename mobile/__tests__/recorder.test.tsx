/**
 * The Recorder's recordings (src/recorder.ts): saved at once when stopped, kept while they are made, and saved at the
 * next start when a crash left them.
 *
 * @format
 */

import { NativeModules } from 'react-native';

const mockFiles = new Map<string, string>(); // (a folder: its path with '/' after it)
jest.mock('@dr.pogodin/react-native-fs', () => ({
  DocumentDirectoryPath: '/docs',
  LibraryDirectoryPath: '',
  exists: async (path: string) =>
    [...mockFiles.keys()].some(f => f === path || f.startsWith(`${path}/`)),
  mkdir: async (path: string) => {
    mockFiles.set(`${path}/`, '');
  },
  readFile: async (path: string) => {
    if (!mockFiles.has(path)) {
      throw new Error('ENOENT');
    }
    return mockFiles.get(path);
  },
  writeFile: async (path: string, text: string) => {
    mockFiles.set(path, text);
  },
  unlink: async (path: string) => {
    for (const f of [...mockFiles.keys()]) {
      if (f === path || f.startsWith(`${path}/`)) {
        mockFiles.delete(f);
      }
    }
  },
  moveFile: async (from: string, to: string) => {
    for (const [f, text] of [...mockFiles]) {
      if (f === from || f.startsWith(`${from}/`)) {
        mockFiles.delete(f);
        mockFiles.set(to + f.slice(from.length), text);
      }
    }
  },
  copyFile: async () => {},
  readDir: async (path: string) =>
    [
      ...new Set(
        [...mockFiles.keys()]
          .filter(f => f.startsWith(`${path}/`))
          .map(f => f.slice(path.length + 1).split('/')[0])
          .filter(Boolean),
      ),
    ].map(name => ({
      name,
      path: `${path}/${name}`,
      isDirectory: () => true,
      mtime: new Date(1797000000000),
    })),
}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: async () => null, setItem: async () => {} },
}));
jest.mock('react-native-track-player', () => ({
  __esModule: true,
  default: { getQueue: async () => [] },
}));

const published: any[] = [];
let publishFails = false;
const native = {
  record: async (path: string) => {
    mockFiles.set(path, 'sound');
    return { channels: 1, preroll: 2 };
  },
  recover: jest.fn(async (_path: string) => 12.5),
  publish: async (source: string, name: string, trim: number) => {
    if (publishFails) {
      throw new Error('no room');
    }
    published.push({ source, name, trim });
    mockFiles.delete(source);
    return { id: 7, path: `Recordings/AG CuteMusic/${name}` };
  },
  location: async () => ({ latitude: -34.5, longitude: -54.7, accuracy: 8 }),
  addListener: () => {},
  removeListeners: () => {},
};
(NativeModules as any).NoiseMeter = native;

type Recorder = typeof import('../src/recorder');
// the app started: nothing of the run before in memory, its files there
const start = (): Recorder => {
  jest.resetModules();
  (require('react-native').NativeModules as any).NoiseMeter = native;
  return require('../src/recorder');
};
const take = (more = {}): any => ({
  profile: 'voice',
  name: 'Memo 16:41',
  album: 'Monday, 21 December',
  pressed: 1797880000000,
  duration: 12,
  preroll: 2,
  frames: Array.from({ length: 480 }, (_, i) => -40 - (i % 10)),
  markers: [3],
  channels: 1,
  input: 'Bottom microphone',
  weighting: 'A',
  calibration: 0,
  ...more,
});
const left = () => [...mockFiles.keys()].filter(f => f.includes('.recording-'));

beforeEach(() => {
  mockFiles.clear();
  published.length = 0;
  publishFails = false;
  native.recover.mockClear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

test('stopped: saved at once under its own name, nothing left behind', async () => {
  const recorder = start();
  await recorder.startRecording('aac');
  await recorder.keepTake(take());
  const saved = await recorder.saveTake(take());
  expect(published[0]).toMatchObject({ name: 'Memo 16 41.m4a', trim: 0 });
  expect(saved.pressedAt).toBe(2);
  expect(saved.started).toBe(1797880000000 - 2000);
  expect(left()).toEqual([]);
  expect([...mockFiles.keys()].some(f => f.includes('take-'))).toBe(false);
  expect(await recorder.loadRecordings()).toHaveLength(1);
  // renamed, and put in another album
  const renamed = await recorder.renameRecording(saved, 'Birds', 'The farm');
  expect(renamed).toMatchObject({ name: 'Birds', album: 'The farm' });
  expect((await recorder.loadRecordings())[0].name).toBe('Birds');
});

test('a Quietest take: what was heard before it left out', async () => {
  const recorder = start();
  await recorder.startRecording('wav');
  const saved = await recorder.saveTake(
    take({ profile: 'quietest', duration: 32 }),
  );
  expect(published[0].trim).toBe(2);
  expect(saved.duration).toBe(30);
  expect(saved.pressedAt).toBeUndefined();
});

test('a crash while recording: saved at the next start, as last kept', async () => {
  let recorder = start();
  await recorder.startRecording('aac');
  await recorder.keepTake(take({ markers: [] }));
  await new Promise<void>(r => setTimeout(() => r(), 5));
  await recorder.keepTake(take({ markers: [3, 9] }));
  // (being made: not taken for a crash's)
  expect(await recorder.recoverRecordings()).toBe(0);
  expect(native.recover).not.toHaveBeenCalled();

  recorder = start();
  expect(await recorder.recoverRecordings()).toBe(1);
  const [r] = await recorder.loadRecordings();
  expect(r.name).toBe('Memo 16:41 (recovered)');
  expect(r.duration).toBe(12.5);
  expect(r.markers).toEqual([3, 9]);
  expect(recorder.decodeFrames(r.frames)).toHaveLength(480);
  expect(r.max).toBeGreaterThan(-50);
  expect(left()).toEqual([]);
  expect(await recorder.recoverRecordings()).toBe(0);
});

test('the app gone while it was kept: the one before is good', async () => {
  let recorder = start();
  await recorder.startRecording('wav');
  await recorder.keepTake(take({ markers: [1] }));
  await new Promise<void>(r => setTimeout(() => r(), 5));
  await recorder.keepTake(take({ markers: [1, 2] }));
  const last = [...mockFiles].find(([, text]) => text.includes('[1,2]'))![0];
  mockFiles.set(last, mockFiles.get(last)!.slice(0, 50));
  recorder = start();
  expect(await recorder.recoverRecordings()).toBe(1);
  expect((await recorder.loadRecordings())[0].markers).toEqual([1]);
});

test('a crash before anything was kept: its audio alone', async () => {
  let recorder = start();
  await recorder.startRecording('wav');
  recorder = start();
  expect(await recorder.recoverRecordings()).toBe(1);
  expect((await recorder.loadRecordings())[0]).toMatchObject({
    name: 'Recording (recovered)',
    duration: 12.5,
    max: null,
  });
});

test('not saved, or not readable: left for the next start; empty: removed', async () => {
  let recorder = start();
  await recorder.startRecording('aac');
  publishFails = true;
  await expect(recorder.saveTake(take())).rejects.toThrow('no room');
  expect(left().length).toBeGreaterThan(0);
  publishFails = false;
  recorder = start();
  native.recover.mockRejectedValueOnce(new Error('no header'));
  expect(await recorder.recoverRecordings()).toBe(0);
  expect(left().length).toBeGreaterThan(0);
  recorder = start();
  native.recover.mockResolvedValueOnce(0);
  expect(await recorder.recoverRecordings()).toBe(0);
  expect(left()).toEqual([]);
});

test('another started while one is saved: its own', async () => {
  const recorder = start();
  await recorder.startRecording('aac');
  const saving = recorder.saveTake(take());
  await new Promise<void>(r => setTimeout(() => r(), 5));
  await recorder.startRecording('wav');
  await saving;
  const second = await recorder.saveTake(take({ name: 'Second' }));
  expect(published.map(p => p.name)).toEqual(['Memo 16 41.m4a', 'Second.wav']);
  expect(second.name).toBe('Second');
  expect(left()).toEqual([]);
});

test('where it was made: saved with it, or later; other changes meanwhile kept', async () => {
  const recorder = start();
  await recorder.startRecording('aac');
  const place = await recorder.whereNow();
  expect(place).toMatchObject({ latitude: -34.5 });
  const saved = await recorder.saveTake(take());
  await Promise.all([
    recorder.updateRecording(saved, { place: place! }),
    recorder.updateRecording(saved, { transcript: '[00:01.00]Hello' }),
    recorder.renameRecording(saved, 'Birds'),
  ]);
  expect((await recorder.loadRecordings())[0]).toMatchObject({
    name: 'Birds',
    place,
    transcript: '[00:01.00]Hello',
  });
});
