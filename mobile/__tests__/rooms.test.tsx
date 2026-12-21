/**
 * A Sonos room going on by itself, followed (src/rooms.ts), with src/follow.ts, sonos.ts and server.ts as they are. The
 * room made here.
 *
 * @format
 */

import { Alert, NativeModules } from 'react-native';

const mockFiles = new Map<string, string>();
jest.mock('@dr.pogodin/react-native-fs', () => ({
  DocumentDirectoryPath: '/docs',
  exists: async (p: string) => mockFiles.has(p),
  appendFile: async (p: string, text: string) => {
    mockFiles.set(p, mockFiles.get(p)! + text);
  },
  stat: async (p: string) => ({ size: mockFiles.get(p)!.length }),
  read: async (p: string, length: number, at: number) =>
    mockFiles.get(p)!.slice(at, at + length),
  mkdir: async () => {},
  moveFile: async (a: string, b: string) => {
    mockFiles.set(b, mockFiles.get(a)!);
  },
  readFile: async (p: string) => {
    if (!mockFiles.has(p)) {
      throw new Error(`no ${p}`);
    }
    return mockFiles.get(p);
  },
  writeFile: async (p: string, text: string) => {
    mockFiles.set(p, text);
  },
  unlink: async () => {},
}));
let mockActive: any;
const mockStore = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: async (key: string) => mockStore.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      mockStore.set(key, value);
    },
  },
}));
const mockPlayer = {
  queue: [] as any[],
  index: 0,
  position: 0,
  state: 'paused',
};
jest.mock('react-native-track-player', () => ({
  __esModule: true,
  useActiveTrack: () => mockActive,
  useIsPlaying: () => ({}),
  useProgress: () => ({}),
  State: {
    Playing: 'playing',
    Paused: 'paused',
    Ended: 'ended',
    Buffering: 'buffering',
    Loading: 'loading',
  },
  Event: { PlaybackState: 'state', PlaybackActiveTrackChanged: 'track' },
  Capability: {},
  RepeatMode: {},
  AppKilledPlaybackBehavior: {},
  IOSCategory: {},
  default: {
    addEventListener: (event: string, listener: any) => {
      const before = (mockPlayer as any)[`on${event}`];
      (mockPlayer as any)[`on${event}`] = (e: any) => {
        before?.(e);
        listener(e);
      };
      return { remove: () => {} };
    },
    setupPlayer: async () => {},
    updateOptions: async () => {},
    setVolume: async () => {},
    getVolume: async () => 0.8,
    setRepeatMode: async () => {},
    reset: async () => {
      mockPlayer.queue = [];
      mockPlayer.index = 0;
      mockPlayer.position = 0;
    },
    add: async (items: any[]) => {
      mockPlayer.queue.push(...items);
    },
    skip: async (index: number) => {
      mockPlayer.index = index;
    },
    seekTo: async (at: number) => {
      mockPlayer.position = at;
    },
    play: async () => {
      mockPlayer.state = 'playing';
    },
    pause: async () => {
      mockPlayer.state = 'paused';
    },
    getQueue: async () => mockPlayer.queue,
    getActiveTrackIndex: async () =>
      mockPlayer.queue.length ? mockPlayer.index : undefined,
    getActiveTrack: async () => mockPlayer.queue[mockPlayer.index],
    getTrack: async (index: number) => mockPlayer.queue[index],
    getPlaybackState: async () => ({ state: mockPlayer.state }),
    getProgress: async () => ({ position: mockPlayer.position, duration: 0 }),
  },
}));
const mockBonjour: Record<string, (service: any) => void> = {};
jest.mock('react-native-zeroconf', () => ({
  __esModule: true,
  default: class {
    on(event: string, listener: any) {
      mockBonjour[event] = listener;
    }
    scan() {}
    stop() {}
    publishService() {}
    unpublishService() {}
    removeDeviceListeners() {}
  },
}));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    fetch: async () => ({ details: { ipAddress: '192.168.1.91' } }),
    addEventListener: () => () => {},
  },
}));
jest.mock('@react-native-community/slider', () => () => null);
jest.mock('react-native-svg', () => ({}));
jest.mock('react-native-safe-area-context', () => ({}));
jest.mock('../src/icons', () => ({ Icon: () => null }));
jest.mock('../src/network', () => ({
  lanNow: () => true,
  netNow: () => 'wifi 192.168.1.91',
  offLan: () => null,
  useLanTrouble: () => null,
  lanRefused: () => {},
  lanAddress: () => '192.168.1.91',
  startNetwork: () => {},
}));
const mockAnswers = new Map<number, (answer: [number, any]) => void>();
const mockLibrary: any = {};
(NativeModules as any).MediaLibrary = mockLibrary;
(NativeModules as any).PlayerServer = {
  start: async () => 47102,
  stop: async () => {},
  addListener: () => {},
  removeListeners: () => {},
  respond: (id: number, status: number, _type: string, text: string) =>
    mockAnswers.get(id)!([status, JSON.parse(text)]),
  respondFile: () => {},
  send: () => {},
  openStream: () => {},
};
afterAll(() => {
  stopServer();
});
let onRequest: (r: any) => void;
jest
  .spyOn(require('react-native').NativeEventEmitter.prototype, 'addListener')
  .mockImplementation(((event: string, listener: any) => {
    if (event === 'PlayerServerRequest') {
      onRequest = listener;
    }
    return { remove: () => {} };
  }) as any);

const follow = require('../src/follow') as typeof import('../src/follow');
const { lookForRooms, sameAudio, given } =
  require('../src/rooms') as typeof import('../src/rooms');
const sonos = require('../src/sonos') as typeof import('../src/sonos');
const { startServer, stopServer, showDevices } =
  require('../src/server') as typeof import('../src/server');
const { playItems } =
  require('../src/player') as typeof import('../src/player');

const escape = (t: string) =>
  t
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const ONE = 'https://host.test/redirect/one.mp3?a=1&b=2';
const TWO = 'https://host.test/two.mp3';
const item = (uri: string, title: string) =>
  `<item id="-1"><dc:title>${title}</dc:title><dc:creator>Ann</dc:creator><upnp:album>Show</upnp:album><upnp:albumArtURI>https://host.test/c.jpg#cutemusic=ag-xps%20one</upnp:albumArtURI><res duration="0:15:00">${escape(
    uri,
  )}</res></item>`;
const room = {
  state: 'PLAYING',
  media: 'x-rincon-queue:R1#0',
  queue: [
    { uri: ONE, meta: item(ONE, 'First &amp; best') },
    { uri: TWO, meta: item(TWO, 'Second') },
  ],
  track: 1,
  at: 300,
  volume: 25,
  log: [] as string[],
};
const clock = (s: number) =>
  `0:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(
    2,
    '0',
  )}`;
(globalThis as any).fetch = async (url: string, options: any) => {
  if (!String(url).startsWith('http://10.0.0.2:1400')) {
    throw new Error('not there');
  }
  const action = options.headers.SOAPACTION.match(/#(\w+)/)[1];
  const arg = (name: string) =>
    (
      options.body.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] || ''
    ).replace(/&amp;/g, '&');
  let out: Record<string, any> = {};
  if (!/^(Get|Browse)/.test(action)) {
    room.log.push(action);
  }
  const now = room.queue[room.track - 1];
  switch (action) {
    case 'GetZoneGroupState':
      out.ZoneGroupState = escape(
        '<ZoneGroup Coordinator="R1" ID="x"><ZoneGroupMember UUID="R1" ZoneName="Deck" Location="http://10.0.0.2:1400/x"/></ZoneGroup>',
      );
      break;
    case 'GetTransportInfo':
      out.CurrentTransportState = room.state;
      break;
    case 'GetMediaInfo':
      out = {
        CurrentURI: room.media,
        NrTracks: room.queue.length,
      };
      break;
    case 'GetPositionInfo':
      out = {
        Track: room.track,
        TrackURI: escape(now?.uri || ''),
        RelTime: clock(room.at),
        TrackDuration: '0:15:00',
        TrackMetaData: escape(`<DIDL-Lite>${now?.meta || ''}</DIDL-Lite>`),
      };
      break;
    case 'Browse':
      out = {
        Result: escape(
          `<DIDL-Lite>${room.queue.map(q => q.meta).join('')}</DIDL-Lite>`,
        ),
        TotalMatches: room.queue.length,
      };
      break;
    case 'GetVolume':
      out.CurrentVolume = room.volume;
      break;
    case 'GetMute':
      out.CurrentMute = 0;
      break;
    case 'Play':
      room.state = 'PLAYING';
      break;
    case 'Pause':
      room.state = 'PAUSED_PLAYBACK';
      break;
    case 'Seek':
      if (arg('Unit') === 'TRACK_NR') {
        room.track = Number(arg('Target'));
        room.at = 0;
      }
      break;
    case 'RemoveAllTracksFromQueue':
      room.queue = [];
      break;
    case 'SetAVTransportURI':
      room.media = arg('CurrentURI');
      room.track = 1;
      break;
    case 'AddURIToQueue':
      room.queue.splice(Number(arg('DesiredFirstTrackNumberEnqueued')) - 1, 0, {
        uri: arg('EnqueuedURI'),
        meta: '',
      });
      break;
  }
  const inner = Object.entries(out)
    .map(([k, v]) => `<${k}>${v}</${k}>`)
    .join('');
  return {
    ok: true,
    status: 200,
    text: async () =>
      `<u:${action}Response xmlns:u="x">${inner}</u:${action}Response>`,
    json: async () => ({}),
  };
};
const wait = (ms: number) =>
  new Promise<void>(resolve => setTimeout(() => resolve(), ms));
const until = async (what: () => any, ms = 4000) => {
  const end = Date.now() + ms;
  while (!what() && Date.now() < end) {
    await wait(30);
  }
  expect(!!what()).toBe(true);
};
const own = (id: string, url: string) =>
  ({
    id,
    url,
    title: id,
    rel: `${id}.mp3`,
    library: 'podcasts',
    source: { rel: `${id}.mp3`, title: id, genres: [] },
  } as any);

beforeAll(async () => {
  startServer(true);
  sonos.startSonos(true);
  await wait(50);
  mockBonjour.resolved?.({
    name: 'x',
    ipv4: ['10.0.0.2'],
    port: 1443,
    txt: {},
  });
  await until(() => sonos.sonosRooms().Deck);
});

test('addresses: the same audio, one given by a CuteMusic', () => {
  expect(sameAudio('http://h.x/a%20b.mp3?x=1', 'https://h.x/a b.mp3?x=1')).toBe(
    true,
  );
  expect(
    sameAudio(
      'http://n:1/file?path=a&client=1',
      'http://n:1/file?client=2&path=a',
    ),
  ).toBe(true);
  expect(sameAudio(ONE, TWO)).toBe(false);
  expect(given('http://192.168.1.5:47103/s/AbCdEfGhIjKlMnOp/a.mp3')).toBe(true);
  expect(given('http://192.168.1.5:47100/file?path=A%2Fb.mp3')).toBe(true);
  expect(given('https://host.test/file.mp3')).toBe(false);
});

test('followed when nobody drives it, controlled, its queue shown; left as it is', async () => {
  await lookForRooms();
  expect(follow.followed()).toBeNull(); // (one look is not enough)
  await lookForRooms();
  await until(() => follow.followed()?.queue.length === 2);
  const f = follow.followed()!;
  expect([f.player.name, f.player.by, f.playing, f.index]).toEqual([
    'Deck',
    'ag-xps one',
    true,
    0,
  ]);
  expect(Math.round(follow.followedPosition())).toBeGreaterThanOrEqual(300);
  expect(f.state.volume).toBeCloseTo(0.5, 2);
  const shown = follow.followedTrack(f.queue[0], 0)!;
  expect([shown.title, shown.source!.stream]).toEqual(['First & best', ONE]);
  expect(room.log).toEqual([]);

  // the Output devices sheet: the room ticked, though no player drives it
  const sheets = require('../src/ActionSheet');
  const shownSheet = jest
    .spyOn(sheets, 'showActions')
    .mockImplementation(() => {});
  await showDevices();
  const ticked = (shownSheet.mock.calls[0][1] as any[]).filter(a => a.checked);
  expect(ticked.map(a => [a.section, a.text])).toEqual([
    ['Sonos · playing', 'Deck'],
  ]);
  shownSheet.mockRestore();

  await follow.command('toggle');
  expect(room.state).toBe('PAUSED_PLAYBACK');
  expect(follow.followed()!.playing).toBe(false);
  await follow.command('toggle');
  await follow.command('next');
  expect([room.track, follow.followed()!.index]).toEqual([2, 1]);
  expect((await follow.command('next')).ok).toBe(false);
  await follow.command('previous');
  room.at = 10;

  follow.unfollow();
  room.log = [];
  await lookForRooms();
  await lookForRooms();
  await lookForRooms();
  expect(follow.followed()).toBeNull(); // (left by hand: not again till it stops)
  expect([room.state, room.log]).toEqual(['PLAYING', []]);
  room.state = 'STOPPED';
  await lookForRooms();
  room.state = 'PLAYING';
});

test('off the LAN: no longer followed, songs played here; back on it, followed again', async () => {
  await lookForRooms();
  await lookForRooms();
  await until(() => follow.followed()?.queue.length === 2);
  room.log = [];
  follow.startFollowing(false);
  expect(follow.followed()).toBeNull();
  await playItems([own('here', 'https://host.test/here.mp3')], 0);
  expect([mockPlayer.state, mockPlayer.queue.length]).toEqual(['playing', 1]);
  expect(room.log).toEqual([]);
  mockPlayer.state = 'paused';
  await lookForRooms();
  await until(() => follow.followed()?.queue.length === 2);
  follow.startFollowing(false);
});

test('a song added: its queue taken over, the room going on', async () => {
  await lookForRooms();
  await lookForRooms();
  await until(() => follow.followed()?.queue.length === 2);
  room.log = [];
  const answer = await follow.command('enqueue', {
    refs: [follow.followed()!.queue[1]],
    next_up: false,
  });
  expect(answer.ok).toBe(true);
  expect(follow.followed()).toBeNull();
  expect(sonos.sonosRoom()).toBe('Deck');
  await until(() => sonos.sonosPlaying());
  await until(() => room.queue.length === 3);
  expect(
    room.log.filter(a => /Stop|Pause|RemoveAll|^Play|SetAV/.test(a)),
  ).toEqual([]);
  expect(room.state).toBe('PLAYING');
});

test('Spotify there: not followed, not paused; replaced only when asked', async () => {
  // (put in the room's queue while this phone drives it)
  room.queue[room.track - 1] = { uri: 'x-sonos-spotify:abc', meta: '' };
  await until(() => !sonos.sonosPlaying());
  room.media = 'x-sonos-vli:R1,spotify:abc';
  room.log = [];
  await lookForRooms();
  await lookForRooms();
  await lookForRooms();
  expect(follow.followed()).toBeNull();
  const asked = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await playItems([own('mine', 'https://host.test/mine.mp3')], 0);
  await (mockPlayer as any).onstate({ state: 'playing' });
  await until(() => asked.mock.calls.length);
  expect(asked.mock.calls[0][1]).toBe('Deck is playing Spotify. Replace it?');
  expect(room.log).not.toContain('RemoveAllTracksFromQueue');
  (asked.mock.calls[0][2] as any)[1].onPress();
  await until(() => room.queue[0]?.uri.includes('mine.mp3'));
  await sonos.releaseRoom(false);
});
