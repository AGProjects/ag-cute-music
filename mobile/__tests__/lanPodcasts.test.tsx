/**
 * Podcasts between the devices on the LAN: shared and picked (src/LanPodcasts.tsx), moved from one player to another
 * (src/podcastRefs.ts, server.ts, follow.ts), told in Info (src/playingInfo.ts). The native side made here.
 *
 * @format
 */

import React from 'react';
import { NativeModules } from 'react-native';
import ReactTestRenderer, { act } from 'react-test-renderer';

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
  State: { Playing: 'playing', Paused: 'paused', Ended: 'ended' },
  Event: {},
  Capability: {},
  RepeatMode: {},
  AppKilledPlaybackBehavior: {},
  IOSCategory: {},
  default: {
    addEventListener: () => ({ remove: () => {} }),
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
jest.mock('../src/sonos', () => ({
  PREFIX: 'Sonos: ',
  sonosRoom: () => null,
  sonosPlaying: () => false,
  sonosVolume: () => null,
  roomOf: () => null,
  sameRoom: () => false,
  releaseRoom: async () => {},
  setOwnAddress: () => {},
  useSonos: () => ({ room: null, playing: false }),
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
  follow.startFollowing(false);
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

// (required, not imported: after the native side above is there)
const { PODCASTS, podcastLibrary } =
  require('../src/episodes') as typeof import('../src/episodes');
const follow = require('../src/follow') as typeof import('../src/follow');
const { LanPodcasts } =
  require('../src/LanPodcasts') as typeof import('../src/LanPodcasts');
const { InfoView } =
  require('../src/InfoView') as typeof import('../src/InfoView');
const { playTracks, queuedOf } =
  require('../src/player') as typeof import('../src/player');
const { infoSections, toldSections } =
  require('../src/playingInfo') as typeof import('../src/playingInfo');
const { episodeOfRef, episodeRef, sha1 } =
  require('../src/podcastRefs') as typeof import('../src/podcastRefs');
const podcasts = require('../src/podcasts') as typeof import('../src/podcasts');
const { startServer, stopServer } =
  require('../src/server') as typeof import('../src/server');
const { setFollowLan, setSharePodcasts } =
  require('../src/settings') as typeof import('../src/settings');

const FEED = 'https://feeds.test/show.xml';
// (what the desktop makes of this feed, cutemusic/sync.py ref: its names of the episodes are these)
const XML = `<?xml version="1.0"?><rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Café &amp; Show</title><itunes:author>Ann</itunes:author><link>https://s.test/</link><itunes:image href="https://s.test/c.png"/>
<item><title>With id</title><guid isPermaLink="false"> abc-é&amp;1 </guid><pubDate>Tue, 08 Dec 2026 17:43:59 GMT</pubDate><itunes:duration>15:00</itunes:duration><link>https://s.test/e1</link><enclosure url="https://cdn.test/a.m4a?x=1&amp;y=2" type="audio/x-m4a"/></item>
<item><title>CDATA id</title><guid><![CDATA[https://s.test/?p=2&z]]></guid><pubDate>Wed, 09 Dec 2026 17:43:59 GMT</pubDate><enclosure url="https://cdn.test/play/123/episode" type="audio/mpeg"/></item>
<item><title>No id</title><pubDate>Thu, 10 Dec 2026 17:43:59 GMT</pubDate><enclosure url="https://cdn.test/c.mp3" type="audio/mpeg"/></item>
</channel></rss>`;
const DESKTOP: [string, string, number][] = [
  ['No id', '5f4a520dce7b/b78116630b141482.mp3', 1796924639],
  ['CDATA id', '5f4a520dce7b/c45da52a35630f6b.mp3', 1796838239],
  ['With id', '5f4a520dce7b/274a0175c66dda1d.m4a', 1796751839],
];
const MAC = 'http://192.168.1.65:47102';

const asked: [string, any][] = [];
let macShares: any = { status: 403 };
const answer = (text: string, status = 200) => ({
  ok: status === 200,
  status,
  url: '',
  text: async () => text,
  json: async () => JSON.parse(text),
  headers: {
    get: (name: string) =>
      name === 'content-length'
        ? '14400000'
        : name === 'content-type'
        ? 'audio/mp4'
        : null,
  },
});
beforeAll(async () => {
  (globalThis as any).XMLHttpRequest = class {
    open() {}
    setRequestHeader() {}
    send() {}
    abort() {}
  };
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  (globalThis as any).fetch = async (url: string, options: any) => {
    asked.push([url, options]);
    if (url === `${MAC}/player/podcasts`) {
      return answer(JSON.stringify(macShares), macShares.status || 200);
    }
    if (url === `${MAC}/player/info`) {
      return answer('{"sections": [["Format", [["Codec", "MP3 CBR"]]]]}');
    }
    if (url === `${MAC}/player/command`) {
      return answer('{"ok": true}');
    }
    if (url.startsWith('https://feeds.test/')) {
      return url.includes('broken') ? answer('', 500) : answer(XML);
    }
    return answer('{}', options?.method === 'HEAD' ? 200 : 404);
  };
  await startServer(true);
});

let ids = 0;
const ask = (path: string, body?: any, remote = '192.168.1.65') =>
  new Promise<[number, any]>(resolve => {
    const id = ++ids;
    mockAnswers.set(id, resolve);
    onRequest({
      id,
      method: body ? 'POST' : 'GET',
      path,
      body: body ? JSON.stringify(body) : '',
      remote,
    });
  });
const wait = (ms = 20) => new Promise<void>(r => setTimeout(() => r(), ms));

test('episodes named as the desktop names them, both ways', () => {
  expect(sha1('abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
  expect(sha1('')).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
  expect(sha1('é'.repeat(60))).toBe('9c9f6209ef5ceefeee8c5c9e8df3d4d6995bbd9b');
  const { episodes } = podcasts.parseFeed(XML, FEED);
  DESKTOP.forEach(([title, rel, published], i) => {
    const ref = follow.refOf(podcastLibrary, episodes[i]);
    expect(ref.tags!.title).toBe(title);
    expect(ref).toMatchObject({
      library_id: 'podcast-feeds',
      rel,
      podcast: { podcast: FEED, stream: episodes[i].stream, published },
    });
    // not read here: made of the ref; its sound's address the feed's
    expect(episodeOfRef(ref)).toMatchObject({ title, podcast: FEED });
    expect(episodeOfRef(ref)!.stream).toBe(episodes[i].stream);
  });
  const ref = episodeRef(episodes[0]);
  expect(
    episodeOfRef({
      ...ref,
      podcast: { ...ref.podcast, stream: 'file:///etc/passwd' },
    }),
  ).toBeUndefined();
  expect(episodeOfRef({ library_id: 'x', rel: 'a/b.mp3' })).toBeUndefined();
  // a song's ref as ever
  expect(
    follow.refOf(
      {
        id: 'nas',
        name: 'NAS',
        address: 'http://n',
        endpoints: [],
        tracks: [],
      },
      { ...episodes[0], podcast: undefined, stream: undefined, rel: 'A/x.mp3' },
    ),
  ).toMatchObject({ library_id: 'nas', rel: 'A/x.mp3' });
});

test('its podcasts told only when shared', async () => {
  await podcasts.subscribe({
    feed: FEED,
    title: 'Café & Show',
    author: 'Ann',
    image: '',
    description: '',
    link: '',
  });
  podcasts.star(FEED, true);
  expect((await ask('/player/podcasts'))[0]).toBe(403);
  setSharePodcasts(true);
  const [status, told] = await ask('/player/podcasts');
  expect(status).toBe(200);
  expect(told.shows).toEqual([
    {
      feed: FEED,
      title: 'Café & Show',
      author: 'Ann',
      image: 'https://s.test/c.png',
    },
  ]);
  expect((await ask('/player/podcasts', undefined, '8.8.8.8'))[0]).toBe(403);
});

test('an episode moved here from a computer: streamed from its own address, where it was', async () => {
  const { episodes } = podcasts.parseFeed(XML, FEED);
  const refs = episodes.map(e => follow.refOf(podcastLibrary, e));
  const transfer = {
    op: 'transfer',
    refs,
    index: 2,
    pos: 300,
    playing: true,
    source: MAC,
    from_name: 'AG14Pro',
  };
  expect((await ask('/player/command', transfer))[0]).toBe(403); // (control not allowed)
  setFollowLan(true);
  // (left elsewhere on this phone before)
  const rel = podcasts.episodesOf(FEED)![2].rel;
  podcasts.notePosition(rel, 700, 900);
  const [status, told] = await ask('/player/command', transfer);
  expect([status, told]).toEqual([200, { ok: true, missing: 0 }]);
  expect(mockPlayer.queue[mockPlayer.index]).toMatchObject({
    title: 'With id',
    url: 'https://cdn.test/a.m4a?x=1&y=2',
    library: PODCASTS,
    rel,
  });
  expect([mockPlayer.position, mockPlayer.state]).toEqual([300, 'playing']);
  expect(podcasts.leftAt(rel)).toBe(300); // (goOn: there, not at 700)
  // told back to its followers by the same names; what plays, in detail
  const [, state] = await ask('/player/state');
  expect(state.queue.map((r: any) => r.rel)).toEqual(DESKTOP.map(d => d[1]));
  const [, info] = await ask('/player/info');
  const text = JSON.stringify(info);
  expect(text).toContain('streamed from the Internet');
  expect(text).toContain('https://cdn.test/a.m4a?x=1&y=2');
  expect(text).toContain('about 128 kbit/s');
  expect((await toldSections()).map(s => s[0])).toEqual([
    'Music',
    'Format',
    'Playback',
  ]);
});

declare function btoa(data: string): string;

test('its levels told to its followers while they are worked out', async () => {
  const item = mockPlayer.queue[mockPlayer.index];
  const { rawLevels } =
    require('../src/levels') as typeof import('../src/levels');
  const bytes = (...b: number[]) => btoa(String.fromCharCode(...b));
  expect((await ask('/player/live?from=0'))[1]).toEqual({});
  let finish: (text: string) => void;
  let told = 0;
  const part = {
    interval: 50,
    frames: 3,
    rms: bytes(1, 2, 3, 4, 5, 6),
    peak: bytes(6, 5, 4, 3, 2, 1),
    bands: 0,
    low: 0,
    high: 0,
    spectrum: '',
  };
  Object.assign(mockLibrary, {
    levelsOf: () => new Promise<string>(r => (finish = r)),
    levelsOfSoFar: async () => (told++ ? null : JSON.stringify(part)),
    levels: () => new Promise<string>(r => (finish = r)),
  });
  require('react-native').Platform.OS = 'android';
  const whole = rawLevels(item);
  await wait(600);
  expect((await ask('/player/live?from=1'))[1]).toEqual({
    song: DESKTOP[2][1],
    interval: 50,
    first: 1,
    rms: bytes(3, 4, 5, 6),
    peak: bytes(4, 3, 2, 1),
  });
  finish!(JSON.stringify(part));
  expect((await whole).frames).toBe(3);
});

test('an episode played on the player followed', async () => {
  follow.startFollowing(true);
  await wait();
  mockBonjour.resolved?.({
    name: 'AG14Pro (mac1)',
    host: 'mac.local',
    ipv4: ['192.168.1.65'],
    port: 47102,
    txt: { dev: 'mac1', name: 'AG14Pro', control: '1' },
  });
  const player = follow.players_()[0];
  expect(player).toMatchObject({ name: 'AG14Pro', address: MAC });
  await follow.follow(player);
  asked.length = 0;
  await playTracks(podcastLibrary, [podcasts.episodesOf(FEED)![0]], 0, false);
  const sent = asked.find(([url]) => url === `${MAC}/player/command`)!;
  const body = JSON.parse(sent[1].body);
  expect(body).toMatchObject({ op: 'play_tracks', index: 0 });
  expect(body.refs[0]).toMatchObject({
    library_id: 'podcast-feeds',
    rel: DESKTOP[0][1],
  });
  // shown as this phone knows it
  const shown = follow.followedTrack(body.refs[0], 0)!;
  expect(shown).toMatchObject({ title: 'No id', library: PODCASTS });
  expect(shown.artwork).toBe('https://s.test/c.png');
  const told = await infoSections(shown);
  expect(told.map(s => s[0])[0]).toBe('Following another player');
  expect(told[1]).toEqual(['Format, on AG14Pro', [['Codec', 'MP3 CBR']]]);
  expect(
    (await infoSections(queuedOf(podcastLibrary, shown.source))).length,
  ).toBe(3);
});

const words = (root: any): string =>
  root
    .findAll((n: any) => n.type === 'Text')
    .map((n: any) =>
      n.children.filter((c: any) => typeof c === 'string').join(''),
    )
    .join('\n');
test('Info shown', async () => {
  const track = queuedOf(podcastLibrary, podcasts.episodesOf(FEED)![2]);
  follow.unfollow();
  mockActive = track;
  let tree: any;
  await act(async () => {
    tree = ReactTestRenderer.create(<InfoView onClose={() => {}} />);
    await wait(60);
  });
  const text = words(tree.root);
  expect(text).toContain('With id');
  expect(text).toContain('https://cdn.test/a.m4a?x=1&y=2');
  expect(text).toContain('AAC');
  expect(text).toContain('Share…');
  await act(async () => tree.unmount());
});

const press = async (root: any, what: string) => {
  const nodes = root.findAll(
    (n: any) =>
      n.props.onPress &&
      !n.props.disabled &&
      (n.props.accessibilityLabel === what || words(n).includes(what)),
  );
  expect(nodes.length).toBeGreaterThan(0);
  await act(async () => {
    await nodes[nodes.length - 1].props.onPress();
    await wait(60);
  });
};

test("another device's podcasts picked", async () => {
  jest.useFakeTimers({
    doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'nextTick'],
  });
  let tree: any;
  await act(async () => {
    tree = ReactTestRenderer.create(<LanPodcasts onClose={() => {}} />);
    await wait();
  });
  expect(words(tree.root)).toContain('Not sharing: AG14Pro');
  macShares = {
    shows: [
      { feed: `${FEED}/`, title: 'Mine already', author: '' },
      { feed: 'https://feeds.test/two.xml', title: 'Two', author: 'Bob' },
      { feed: 'https://feeds.test/broken.xml', title: 'Broken' },
      { feed: 'javascript:alert(1)', title: 'Bad' },
    ],
  };
  await act(async () => {
    jest.advanceTimersByTime(4100); // (looked at again by itself)
    await wait();
  });
  const text = words(tree.root);
  expect(text).toContain('AG14PRO: 3 PODCASTS');
  expect(text).toContain('Subscribed');
  expect(text).not.toContain('Bad');
  await press(tree.root, 'Select all');
  expect(words(tree.root)).toContain('Subscribe (2)');
  await press(tree.root, 'Subscribe (2)');
  expect(podcasts.subscribed('https://feeds.test/two.xml')).toBeTruthy();
  expect(podcasts.subscribed('https://feeds.test/broken.xml')).toBeFalsy();
  expect(words(tree.root)).toContain(
    'Subscribed to 1 podcast. Could not be read: Broken',
  );
  expect(words(tree.root)).toContain('Subscribe (1)'); // (still ticked)
  await act(async () => tree.unmount());
  jest.useRealTimers();
});
