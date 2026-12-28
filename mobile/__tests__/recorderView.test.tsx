/**
 * The Recorder's view (src/RecorderView.tsx): what plays paused before anything is measured; Stop saves, nothing
 * asked; the buttons under each recording.
 *
 * @format
 */

import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';

const mockOrder: string[] = [];
let mockList: any[] = [];
const mockRecorder: any = {};
jest.mock('react-native-track-player', () => ({
  __esModule: true,
  State: { Playing: 'playing', Buffering: 'buffering' },
  default: {
    getPlaybackState: async () => ({ state: 'playing' }),
    pause: async () => {
      mockOrder.push('paused');
    },
  },
}));
jest.mock('react-native-image-picker', () => ({}));
jest.mock('react-native-svg', () => {
  const none = () => null;
  return {
    __esModule: true,
    default: none,
    Defs: none,
    Line: none,
    LinearGradient: none,
    Rect: none,
    Stop: none,
    Text: none,
  };
});
const mockActions = jest.fn();
jest.mock('../src/ActionSheet', () => ({
  showActions: (...args: any[]) => mockActions(...args),
}));
jest.mock('../src/CuteView', () => {
  const { Text } = require('react-native');
  return { ViewHeader: ({ title }: any) => <Text>{title}</Text> };
});
const mockShare = jest.fn(async (_: any) => {});
jest.mock('../src/local', () => ({
  forgetRows: () => {},
  shareRecording: (r: any) => mockShare(r),
}));
jest.mock('../src/meter', () => ({ useMeter: () => ({ rms: [], peaks: [] }) }));
jest.mock('../src/VUMeter', () => ({ VUMeter: () => null }));
jest.mock('../src/sonos', () => ({
  sonosRoom: () => 'Deck',
  sonosPlaying: () => true,
  sonosPause: async () => {
    mockOrder.push('room paused');
  },
}));
const mockTranscribe = jest.fn();
jest.mock('../src/transcribe', () => ({
  plainText: (text: string) => text,
  resumeTranscribing: () => {},
  transcribe: (...args: any[]) => mockTranscribe(...args),
  transcribers: async () => [{ dev: 'x', name: 'ag-xps' }],
  useTranscribing: () => new Map(),
}));
jest.mock('../src/recorder', () => {
  const live = {
    error: null,
    measuring: 'Bottom microphone',
    level: { current: null },
    levelAt: { current: 0 },
    correction: { current: 0 },
    listeners: { current: new Set() },
  };
  return Object.assign(mockRecorder, {
    FRAME: 0.025,
    KEEP: 10,
    BOTH: -2,
    PROFILES: [['voice', 'Voice']],
    Reading: class {
      time = 3;
      seconds = [];
      high = null;
      low = null;
      add() {}
    },
    recorderAvailable: true,
    recorderSettings: {
      profile: async () => 'voice',
      input: async () => '',
      monitor: async () => '',
      weighting: async () => 'A',
      calibrations: async () => ({}),
      floors: async () => ({}),
      lowCut: async () => false,
      reference: async () => null,
      artist: async () => 'Adi',
    },
    askPlace: async () => true,
    whereNow: async () => ({ latitude: 1, longitude: 2, accuracy: 3 }),
    updateRecording: jest.fn(async () => {}),
    dayOf: () => 'Monday, 21 December',
    encodeFrames: () => '',
    formatOf: () => 'aac',
    freeSpace: async () => 0,
    liveFrame: () => null,
    percentile: () => null,
    photoPath: () => '',
    playback: { stop: () => {}, onEnded: () => () => {} },
    renameRecording: jest.fn(async () => {}),
    deleteRecording: jest.fn(async () => {}),
    keepTake: jest.fn(async () => {}),
    saveTake: jest.fn(async (take: any) => ({ ...take, id: 'new' })),
    startRecording: jest.fn(async () => ({ channels: 1, preroll: 0 })),
    stopRecording: jest.fn(async () => 12),
    unitOf: () => 'dB',
    setMonitor: () => {},
    useInputs: () => [],
    useOutputs: () => [],
    useLive: (active: boolean) => {
      if (active) {
        mockOrder.push('measured');
      }
      return live;
    },
    useRecordings: () => mockList,
  });
});

const { RecorderView } =
  require('../src/RecorderView') as typeof import('../src/RecorderView');

const memo = {
  id: 'a',
  name: 'Birds',
  album: 'The farm',
  started: 1797880000000,
  duration: 12,
  photos: [],
  profile: 'voice',
  maxAt: null,
  l90: null,
};
let tree: any;
const button = (label: string) =>
  tree.root.findAll(
    (n: any) =>
      typeof n.props.onPress === 'function' &&
      n.findAll((c: any) => c.props.children === label).length > 0,
  );
const press = async (label: string) => {
  const found = button(label);
  await act(async () => {
    found[found.length - 1].props.onPress();
  });
};
beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  mockOrder.length = 0;
  mockList = [memo];
  await act(async () => {
    tree = ReactTestRenderer.create(<RecorderView onClose={() => {}} />);
  });
});
afterEach(async () => {
  await act(async () => tree.unmount());
});

test('what plays is paused first, then measured', () => {
  expect(mockOrder.slice(0, 3)).toEqual(['room paused', 'paused', 'measured']);
});

test('Record, Stop: saved, nothing asked', async () => {
  await press('Record');
  expect(mockRecorder.startRecording).toHaveBeenCalled();
  const stop = tree.root.findAll(
    (n: any) =>
      n.props.accessibilityLabel === 'Stop' &&
      typeof n.props.onPress === 'function',
  )[0];
  await act(async () => stop.props.onPress());
  expect(mockRecorder.saveTake.mock.calls[0][0]).toMatchObject({
    album: 'Monday, 21 December',
    artist: 'Adi',
    duration: 12,
    place: { latitude: 1 },
  });
  expect(mockActions).not.toHaveBeenCalled();
});

test('under a recording: Share, its audio', async () => {
  await press('Share');
  expect(mockShare).toHaveBeenCalledWith(memo);
});

test('under a recording: Rename, Transcribe, Delete', async () => {
  await press('Transcribe');
  expect(mockTranscribe.mock.calls[0][1].name).toBe('ag-xps');
  await press('Delete');
  expect(mockRecorder.deleteRecording).not.toHaveBeenCalled(); // (asked first)
  await act(async () => mockActions.mock.calls[0][1][0].onPress());
  expect(mockRecorder.deleteRecording).toHaveBeenCalled();
  await press('Rename');
  const fields = tree.root.findAll((n: any) => n.props.onChangeText);
  await act(async () => fields[0].props.onChangeText('Owls'));
  await press('Rename');
  expect(mockRecorder.renameRecording.mock.calls[0].slice(1)).toEqual([
    'Owls',
    'The farm',
  ]);
});
