/**
 * A memo written down on a nearby computer (src/transcribe.ts).
 *
 * @format
 */

const mockPlayers: any[] = [];
jest.mock('../src/follow', () => ({ players_: () => mockPlayers }));
let mockSaved: any = {};
jest.mock('../src/recorder', () => ({
  audioUri: () => 'content://media/external/audio/media/7',
  updateRecording: async (_: any, change: any) => {
    mockSaved = { ...mockSaved, ...change };
    return mockSaved;
  },
}));

import {
  plainText,
  resumeTranscribing,
  transcribe,
  transcribers,
} from '../src/transcribe';

const xps = { dev: 'x', name: 'ag-xps', address: 'http://192.168.1.67:47102' };
const memo: any = {
  id: 'a',
  name: 'Memo',
  file: 'Recordings/AG CuteMusic/Memo.m4a',
  duration: 60,
};
const jobs: any[] = [];
const sent: any[] = [];
let refuse = false;
(globalThis as any).fetch = async (url: string) => {
  if (url.includes('64')) {
    return { status: 404, json: async () => JSON.parse('<html>') };
  }
  const answer = url.includes('?id=') ? jobs.shift() : { ok: true };
  return { status: answer.ok ? 200 : 404, json: async () => answer };
};
(globalThis as any).XMLHttpRequest = class {
  upload: any = {};
  status = 200;
  responseText = '';
  onload: any;
  url = '';
  open(_: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  send(body: any) {
    sent.push([this.url, body]);
    this.responseText = JSON.stringify(
      refuse ? { ok: false, error: 'no room' } : { ok: true, id: 'j1' },
    );
    this.onload();
  }
};
const flush = async () => {
  for (let i = 0; i < 30; i++) {
    await Promise.resolve();
  }
};
const later = async () => {
  await flush();
  jest.advanceTimersByTime(2000);
  await flush();
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  mockSaved = { ...memo };
  sent.length = jobs.length = 0;
  refuse = false;
});
afterEach(() => jest.useRealTimers());

test('the computers that can: not the phones, the rooms, nor older versions', async () => {
  mockPlayers.push(
    xps,
    { ...xps, dev: 'p', phone: true },
    { ...xps, dev: 'r', room: 'Deck' },
    { ...xps, dev: 'old', address: 'http://192.168.1.64:47102' },
  );
  expect((await transcribers()).map(p => p.dev)).toEqual(['x']);
});

test('sent, asked about until done, its lines kept', async () => {
  jobs.push(
    { ok: true, state: 'running', seconds: 20 },
    { ok: true, state: 'done', lrc: '[00:01.00]Hello.\n[00:03.00]Bye.\n' },
  );
  transcribe(memo, xps as any);
  await later();
  expect(sent[0]).toEqual([
    'http://192.168.1.67:47102/player/transcribe?name=memo.m4a',
    { uri: 'content://media/external/audio/media/7' },
  ]);
  expect(mockSaved.transcribing).toMatchObject({ dev: 'x', job: 'j1' });
  await later();
  expect(mockSaved.transcribing).toBeUndefined();
  expect(plainText(mockSaved.transcript)).toBe('Hello.\nBye.');
});

test('the app opened again: asked about again; the computer started again: said', async () => {
  mockSaved.transcribing = { dev: 'x', name: 'ag-xps', job: 'j0' };
  jobs.push({ ok: false, error: 'not known here' });
  const { AppState } = require('react-native');
  AppState.currentState = 'active';
  resumeTranscribing([mockSaved]);
  await later();
  expect(mockSaved.transcribing).toBeUndefined();
  expect(mockSaved.transcript).toBeUndefined();
});

test('refused: nothing asked', async () => {
  refuse = true;
  transcribe(memo, xps as any);
  await later();
  expect(mockSaved.transcribing).toBeUndefined();
});
