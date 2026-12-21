/**
 * What was played last, in the player at start (src/player.ts): paused where it was, before its library is reached,
 * and when it is not; each library's queue still its own.
 *
 * @format
 */

const mockStore: Record<string, any> = {};
const mockPlayer = { queue: [] as any[], index: 0, position: 0, plays: 0 };
jest.mock('react-native-track-player', () => ({
  __esModule: true,
  AppKilledPlaybackBehavior: {},
  Capability: {},
  RepeatMode: {},
  State: {},
  useActiveTrack: () => undefined,
  useIsPlaying: () => ({}),
  default: {
    setupPlayer: async () => {},
    updateOptions: async () => {},
    setRepeatMode: async () => {},
    reset: async () =>
      Object.assign(mockPlayer, { queue: [], index: 0, position: 0 }),
    add: async (items: any[]) => {
      mockPlayer.queue = [...mockPlayer.queue, ...items];
    },
    skip: async (index: number) => {
      mockPlayer.index = index;
    },
    seekTo: async (position: number) => {
      mockPlayer.position = position;
    },
    play: async () => {
      mockPlayer.plays += 1;
    },
    getQueue: async () => mockPlayer.queue,
    getActiveTrackIndex: async () => mockPlayer.index,
    getProgress: async () => ({ position: mockPlayer.position }),
  },
}));
jest.mock('../src/settings', () => ({
  settings: {
    get: async (key: string, fallback: any) => mockStore[key] ?? fallback,
    set: async (key: string, value: any) => {
      mockStore[key] = value;
    },
    lastLibrary: async () => mockStore['library/last'] ?? null,
  },
}));
jest.mock('../src/local', () => ({
  isLocal: () => false,
  localCopy: async () => null,
  sameSong: () => false,
  sourceOf: (id: string) => (id.startsWith('local') ? 'music' : null),
}));
jest.mock('../src/episodes', () => ({
  PODCASTS: 'podcasts',
  isPodcast: () => false,
  keepEpisodes: () => {},
  podcastLibrary: { address: 'podcasts' },
}));
jest.mock('../src/protocol', () => ({
  clientReady: async () => {},
  withClient: (url: string) => url,
}));
jest.mock('../src/library', () => ({}));
jest.mock('../src/sonos', () => ({ sonosRoom: () => null }));
jest.mock('../src/follow', () => ({
  followed: () => null,
  rememberLibrary: () => {},
}));
jest.mock('../src/now', () => ({}));
jest.mock('../src/waiting', () => ({ playFailed: () => {} }));

const song = (title: string, library: string) => ({
  id: title,
  title,
  url: `http://${library}/${title}`,
  library: `http://${library}`,
});
const lib = (id: string): any => ({ id, name: id, address: `http://${id}` });
const titles = () => mockPlayer.queue.map(item => item.title);

function start(): typeof import('../src/player') {
  jest.resetModules();
  Object.assign(mockPlayer, { queue: [], index: 0, position: 0, plays: 0 });
  return require('../src/player');
}
beforeEach(() => {
  Object.keys(mockStore).forEach(key => delete mockStore[key]);
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

const LEFT = {
  items: [song('a', 'nas'), song('b', 'nas')],
  index: 1,
  position: 42,
};

test('shown paused before its library is reached, and left alone when it is', async () => {
  mockStore['library/last'] = { id: 'nas' }; // (kept by the version before: no last owner yet)
  mockStore['player/queue:nas'] = LEFT;
  const player = start();
  await player.restoreQueue();
  expect(titles()).toEqual(['a', 'b']);
  expect([mockPlayer.index, mockPlayer.position]).toEqual([1, 42]);
  mockPlayer.position = 50;
  await player.switchQueue(lib('nas'), true);
  expect(mockPlayer.position).toBe(50);
  expect(mockPlayer.plays).toBe(0);
});

test('its library not reached: kept with another shown, whose songs then have a queue of their own', async () => {
  mockStore['player/queue/last'] = 'nas';
  mockStore['player/queue:nas'] = LEFT;
  mockStore['player/queue:phone'] = {
    items: [song('p', 'phone')],
    index: 0,
    position: 0,
  };
  const player = start();
  await player.switchQueue(lib('phone'), true);
  expect(titles()).toEqual(['a', 'b']);
  await player.playItems([song('q', 'phone')] as any);
  await player.saveQueue();
  expect(mockStore['player/queue:nas'].items).toHaveLength(2);
  expect(mockStore['player/queue:phone'].items[0].title).toBe('q');
  expect(mockStore['player/queue/last']).toBe('phone');
});

test('another library chosen by the user: its own queue', async () => {
  mockStore['player/queue/last'] = 'nas';
  mockStore['player/queue:nas'] = LEFT;
  mockStore['player/queue:phone'] = {
    items: [song('p', 'phone')],
    index: 0,
    position: 0,
  };
  const player = start();
  await player.switchQueue(lib('nas'), true);
  await player.switchQueue(lib('phone'));
  expect(titles()).toEqual(['p']);
  await player.switchQueue(lib('nas'));
  expect(titles()).toEqual(['a', 'b']);
  expect(mockPlayer.index).toBe(1);
});

test('nothing played before: nothing shown', async () => {
  const player = start();
  expect(await player.hasQueue()).toBe(false);
});
