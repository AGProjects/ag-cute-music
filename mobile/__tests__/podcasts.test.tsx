/**
 * Podcasts (src/podcasts.ts, src/PodcastsView.tsx) against feeds and pages made here: no network, no native side.
 *
 * @format
 */

import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';

let mockTrouble: string | null = null;
const mockFiles = new Map<string, string>();
const mockDownload = jest.fn();
const mockNow: any = { playing: false };
jest.mock('../src/now', () => ({ useNowPlaying: () => mockNow }));
jest.mock('../src/waiting', () => ({ useWaiting: () => null }));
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
    mockFiles.delete(a);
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
  unlink: async (p: string) => {
    if (!mockFiles.delete(p)) {
      throw new Error(`no ${p}`);
    }
  },
  downloadFile: (options: any) => mockDownload(options),
  stopDownload: () => {},
}));
const mockPlayer = { position: 0, seek: jest.fn() };
jest.mock('react-native-track-player', () => ({
  __esModule: true,
  default: {
    getProgress: async () => ({ position: mockPlayer.position, duration: 0 }),
    seekTo: (at: number) => mockPlayer.seek(at),
  },
}));
jest.mock('../src/network', () => ({
  lanNow: () => true,
  useLanTrouble: () => mockTrouble,
}));
const mockPlay = jest.fn();
jest.mock('../src/player', () => ({
  playTracks: (...args: any[]) => mockPlay(...args),
  enqueue: jest.fn(),
}));
const mockActions = jest.fn();
jest.mock('../src/ActionSheet', () => ({
  showActions: (...args: any[]) => mockActions(...args),
}));
jest.mock('../src/protocol', () => ({
  formatDuration: (s: number) => `${Math.floor(s / 60)} min`,
}));
jest.mock('../src/icons', () => ({ Icon: () => null }));
jest.mock('../src/LanPodcasts', () => ({ LanPodcasts: () => null })); // (lanPodcasts.test.tsx)

import { episodeUrl, isDownloaded } from '../src/episodes';
import * as podcasts from '../src/podcasts';
import { PodcastsView } from '../src/PodcastsView';

const FEED = 'https://feeds.test/show.xml';
const item = (
  guid: string,
  title: string,
  date: string,
  url: string,
  more = '',
) =>
  `<item><title>${title}</title><guid isPermaLink="false">${guid}</guid><pubDate>${date}</pubDate>${more}
   <enclosure url="${url}" length="1" type="audio/mpeg"/></item>`;
const OLD = item(
  'g1',
  'Old &amp; gold',
  'Tue, 08 Dec 2026 12:43:59 -0500',
  'https://cdn.test/a.m4a?x=1&amp;y=2',
  '<itunes:duration>1:07:44</itunes:duration>',
);
const MAN = item(
  'g2',
  '<![CDATA[The Man Behind The World’s Most Controversial Theory]]>',
  'Tue, 15 Dec 2026 21:04:43 GMT',
  'http://cdn.test/b',
  '<itunes:image href="https://img.test/ep.jpg"/><itunes:duration>6087</itunes:duration><description>&lt;p&gt;Hello &amp;amp; bye&lt;/p&gt;</description>',
);
const feed = (items: string) =>
  `<?xml version="1.0"?><rss><channel><image><url>https://img.test/rss.jpg</url><title>Picture</title></image>
  <title>The Test &amp; Show</title><itunes:author>Ann Host</itunes:author><itunes:image href="https://img.test/show.jpg"/>
  <description><![CDATA[<p>About <b>it</b></p>]]></description>${items}
  <item><title>No sound</title><guid>g3</guid></item>
  <item><title>Bad</title><enclosure url="file:///etc/passwd" type="audio/mpeg"/></item></channel></rss>`;

let served = feed(OLD + MAN);
const asked: string[] = [];
const ID = '54BuQcoTWPcRVv1xO2lUKx';
const ONLY = 'Z'.repeat(22);
const answer = (text: string, status = 200, etag?: string) => ({
  ok: status === 200,
  status,
  text: async () => text,
  headers: { get: (name: string) => (name === 'etag' ? etag || null : null) },
});
beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  (globalThis as any).fetch = async (url: string, options: any) => {
    asked.push(url);
    const u = decodeURIComponent(url);
    if (url === FEED) {
      const tag = `"${served.length}"`;
      return options?.headers?.['If-None-Match'] === tag
        ? answer('', 304)
        : answer(served, 200, tag);
    }
    const only = u.includes(ONLY);
    if (u.includes('/oembed')) {
      return answer(
        JSON.stringify({
          title: only
            ? 'Secret'
            : "The Man Behind The World's Most Controversial Theory",
        }),
      );
    }
    if (u.includes('/embed/episode/')) {
      return answer(
        `<title>${
          only
            ? 'Secret - Closed Club'
            : 'The Man Behind The World&#x27;s Most Controversial Theory - The Test &amp; Show'
        } | Spotify</title>`,
      );
    }
    if (u.includes('/search')) {
      const show = {
        collectionName: 'The Test & Show',
        artistName: 'Ann Host',
        feedUrl: FEED,
        artworkUrl600: 'https://img.test/apple.jpg',
      };
      if (/Closed|Secret/.test(u)) {
        return answer('{"results":[]}');
      }
      return answer(
        JSON.stringify({
          results: u.includes('entity=podcastEpisode')
            ? [
                {
                  ...show,
                  trackName: 'Old & gold',
                  episodeUrl: 'https://cdn.test/a.m4a?x=1&y=2',
                  episodeGuid: 'g1',
                  trackTimeMillis: 4064000,
                  releaseDate: '2026-12-08T17:43:59Z',
                },
              ]
            : [show, { collectionName: 'Without a feed' }],
        }),
      );
    }
    return answer('', 404);
  };
});

test('a feed read', () => {
  const { show, episodes } = podcasts.parseFeed(served, FEED);
  expect(show).toMatchObject({
    title: 'The Test & Show',
    author: 'Ann Host',
    image: 'https://img.test/show.jpg',
    description: 'About it',
  });
  expect(episodes.map(e => e.title)).toEqual([
    'The Man Behind The World’s Most Controversial Theory',
    'Old & gold',
  ]);
  expect(episodes[0]).toMatchObject({
    image: 'https://img.test/ep.jpg',
    duration: 6087,
    description: 'Hello & bye',
    published: Date.UTC(2026, 11, 15, 21, 4, 43),
  });
  expect(episodes[0].rel).toMatch(/\.mp3$/);
  expect(episodes[1]).toMatchObject({
    image: 'https://img.test/show.jpg',
    duration: 4064,
    stream: 'https://cdn.test/a.m4a?x=1&y=2',
    published: Date.UTC(2026, 11, 8, 17, 43, 59),
  });
  expect(() => podcasts.parseFeed('<html></html>', FEED)).toThrow('feed');
});

test('a very long feed read without holding the app up, the same', async () => {
  const many = Array.from({ length: 3000 }, (_, i) =>
    item(
      `id-${i}`,
      `No. ${i} é`,
      new Date(Date.UTC(2011, 0, 1) + i * 1e8).toUTCString(),
      `https://cdn.test/${i}.mp3`,
      `<description><![CDATA[<p>${'words &amp; more '.repeat(
        150,
      )}</p>]]></description>`,
    ),
  ).join('');
  const long = feed(many + OLD);
  expect(long.length).toBeGreaterThan(7e6);
  let turns = 0;
  const timer = setInterval(() => (turns += 1), 1);
  const read = await podcasts.parseGently(long, FEED);
  clearInterval(timer);
  expect(read.episodes).toHaveLength(3001);
  expect(turns).toBeGreaterThan(1);
  expect(read).toEqual(podcasts.parseFeed(long, FEED));
  expect(read.episodes.find(e => e.guid === 'id-7')).toMatchObject({
    title: 'No. 7 é',
    stream: 'https://cdn.test/7.mp3',
  });
  // self-closed, missing and cut short: no harm
  expect(
    podcasts.parseFeed(
      '<rss><channel><title/><item><enclosure url="http://a/b.mp3"/></item><item><title>cut',
      FEED,
    ).episodes,
  ).toHaveLength(1);
});

test('a Spotify link found in the feed of its show; one only there told so', async () => {
  const found = await podcasts.findLink(
    `https://open.spotify.com/episode/${ID}?si=5b99`,
  );
  expect(found.show.title).toBe('The Test & Show');
  expect(found.episode?.title).toMatch(/^The Man/);
  await expect(
    podcasts.findLink(`spotify:episode:${ONLY}`),
  ).rejects.toBeInstanceOf(podcasts.OnlySpotify);
  expect(podcasts.alike('The Daily', 'The Daily Show')).toBeLessThan(0.85);
});

const words = (root: any): string =>
  root
    .findAll((n: any) => n.type === 'Text')
    .map((n: any) =>
      n.children.filter((c: any) => typeof c === 'string').join(''),
    )
    .join('\n');
const press = async (root: any, what: string) => {
  const node = root.findAll(
    (n: any) =>
      n.props.onPress &&
      (n.props.accessibilityLabel === what || words(n).includes(what)),
  );
  await act(async () => node[node.length - 1].props.onPress());
};

test('the tab: searched, subscribed, starred, played, kept', async () => {
  let tree: any;
  await act(async () => {
    tree = ReactTestRenderer.create(<PodcastsView />);
  });
  const root = tree.root;
  expect(words(root)).toContain('No shows yet');
  const type = async (text: string) => {
    const input = root.findAll((n: any) => n.props.onSubmitEditing)[0];
    await act(async () => input.props.onChangeText(text));
    await act(async () =>
      root
        .findAll((n: any) => n.props.onSubmitEditing)[0]
        .props.onSubmitEditing(),
    );
    await act(async () => {
      await new Promise<void>(r => setTimeout(() => r(), 20));
    });
  };
  await type('test');
  expect(words(root)).toContain('Subscribe');
  expect(words(root)).toContain('Old & gold');
  await type(`https://open.spotify.com/episode/${ID}`);
  expect(words(root)).toContain('found in the feed of The Test & Show');
  await press(root, 'Subscribe');
  expect(podcasts.myShows()).toHaveLength(1);
  await press(root, 'Star The Test & Show');
  expect(podcasts.myShows()[0].starred).toBe(true);
  await press(root, 'Back to my shows');
  expect(words(root)).toContain('★');

  const man = podcasts.episodesOf(FEED)![0];
  await press(root, 'The Man Behind');
  expect(mockPlay.mock.calls[0][1][0].rel).toBe(man.rel);

  // where it was left; played near its end
  await act(async () => podcasts.notePosition(man.rel, 8, 6087));
  expect(podcasts.leftAt(man.rel)).toBe(0);
  await act(async () => podcasts.notePosition(man.rel, 1800.4, 6087));
  expect(podcasts.leftAt(man.rel)).toBe(1800);
  mockPlayer.position = 0;
  await podcasts.goOn(man.rel);
  expect(mockPlayer.seek).toHaveBeenCalledWith(1800);
  await act(async () => podcasts.notePosition(man.rel, 6050, 6087));
  expect(podcasts.leftAt(man.rel)).toBe(0);
  expect(podcasts.isPlayed(man)).toBe(true);

  // an episode come out since: new; the star and the date of the subscription kept
  const since = podcasts.myShows()[0].since;
  const later = new Date(Date.now() + 60000).toUTCString();
  served = feed(
    OLD + MAN + item('g9', 'Fresh', later, 'https://cdn.test/c.mp3'),
  );
  await act(async () => podcasts.refreshPodcasts(true));
  expect(podcasts.episodesOf(FEED)!.filter(podcasts.isNew)).toHaveLength(1);
  expect(podcasts.myShows()[0]).toMatchObject({ starred: true, since });
  const before = asked.length;
  await act(async () => podcasts.refreshPodcasts(true)); // (304: nothing lost)
  expect(asked.length).toBe(before + 1);
  expect(podcasts.episodesOf(FEED)).toHaveLength(3);

  // downloaded, played from the phone; removed again
  mockDownload.mockImplementation((o: any) => {
    mockFiles.set(o.toFile, 'sound');
    return { jobId: 1, promise: Promise.resolve({ statusCode: 200 }) };
  });
  expect(episodeUrl(man.rel)).toBe(
    'http://cdn.test/b'.replace(
      'http:',
      require('react-native').Platform.OS === 'ios' ? 'https:' : 'http:',
    ),
  );
  await act(async () => {
    podcasts.download([man]);
    await new Promise<void>(r => setTimeout(() => r(), 20));
  });
  expect(isDownloaded(man.rel)).toBe(true);
  expect(episodeUrl(man.rel)).toBe(`file:///docs/.podcasts/files/${man.rel}`);
  await act(async () => podcasts.removeDownload(man));
  expect(isDownloaded(man.rel)).toBe(false);
  // one stopped does not hold the next; one failed told why
  const [, , old] = podcasts.episodesOf(FEED)!;
  mockDownload.mockImplementation((o: any) => ({
    jobId: 2,
    promise: o.fromUrl.includes('cdn.test/b')
      ? new Promise(() => {})
      : Promise.resolve({ statusCode: 404 }),
  }));
  await act(async () => {
    podcasts.download([man, old]);
    await new Promise<void>(r => setTimeout(() => r(), 20));
    await podcasts.removeDownload(man);
    await new Promise<void>(r => setTimeout(() => r(), 20));
  });
  expect(podcasts.downloading(old.rel)).toBeNull();
  expect(podcasts.downloadFailure(man.rel)).toBeUndefined();
  expect(podcasts.downloadFailure(old.rel)).toBe('HTTP 404');

  await new Promise<void>(r => setTimeout(() => r(), 50));
  const kept = JSON.parse(mockFiles.get('/docs/.podcasts/state.json')!);
  expect(kept.shows[0]).toMatchObject({ feed: FEED, starred: true });
  expect(kept.played[man.rel]).toBeTruthy();
  await act(async () => tree.unmount());
});

test("an open show's episodes searched", async () => {
  const other = 'https://feeds.test/many.xml';
  const many = Array.from({ length: 9 }, (_, i) =>
    item(
      `m${i}`,
      i === 4 ? 'Café talk with Élodie' : `No. ${i}`,
      'Tue, 08 Dec 2026 12:43:59 GMT',
      `https://cdn.test/m${i}.mp3`,
      i === 6 ? '<description>About elodie and tea</description>' : '',
    ),
  ).join('');
  podcasts.preview(podcasts.parseFeed(feed(many), other));
  let tree: any;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <PodcastsView
        reveal={{ track: podcasts.episodesOf(other)![0], seq: 1 }}
      />,
    );
    await new Promise<void>(r => setTimeout(() => r(), 20));
  });
  const root = tree.root;
  const field = () =>
    root.findAll(
      (n: any) =>
        n.props.onChangeText && /episodes of/.test(n.props.accessibilityLabel),
    )[0];
  expect(words(root)).toContain('9 episodes');
  await act(async () => field().props.onChangeText('ELODIE'));
  expect(words(root)).toContain('2 of 9');
  expect(words(root)).toContain('Café talk');
  expect(words(root)).not.toContain('No. 1');
  await act(async () => field().props.onChangeText('elodie cafe'));
  expect(words(root)).toContain('1 of 9');
  await act(async () => field().props.onChangeText('zzz'));
  expect(words(root)).toContain('0 of 9'); // (the field still there)
  await act(async () => tree.unmount());
});

test('what was kept is there in the next run', async () => {
  await jest.isolateModulesAsync(async () => {
    const again = require('../src/podcasts');
    await again.loadPodcasts();
    expect(again.myShows()[0]).toMatchObject({ feed: FEED, starred: true });
    expect(again.episodesOf(FEED)).toHaveLength(3);
  });
});

test("an open show's episodes by year", async () => {
  const other = 'https://feeds.test/years.xml';
  const many = [
    ['a', '20 Jun 2026'],
    ['b', '19 Jun 2026'],
    ['c', '20 Jun 2025'],
    ['d', '20 Jun 2023'],
  ]
    .map(([id, date]) =>
      item(
        `y${id}`,
        `Ep ${id}.`,
        `Sat, ${date} 12:00:00 GMT`,
        `https://cdn.test/y${id}.mp3`,
      ),
    )
    .join('');
  podcasts.preview(podcasts.parseFeed(feed(many), other));
  const all = podcasts.episodesOf(other)!;
  let tree: any;
  await act(async () => {
    tree = ReactTestRenderer.create(
      <PodcastsView reveal={{ track: all[2], seq: 1 }} />,
    );
    await new Promise<void>(r => setTimeout(() => r(), 20));
  });
  const root = tree.root;
  // the newest, and that of the episode shown
  expect(words(root)).toMatch(/2026.*Ep a\..*Ep b\..*2025.*Ep c\..*2023/s);
  expect(words(root)).not.toContain('Ep d.');
  await press(root, '2023, 1 episodes');
  expect(words(root)).toContain('Ep d.');
  expect(words(root)).toContain('Ep c.');
  await press(root, '2026, 2 episodes');
  expect(words(root)).not.toContain('Ep a.');
  expect(words(root)).toContain('Ep d.');
  await act(async () => tree.unmount());
});

test('the local network disabled: nothing of it offered', async () => {
  let tree: any;
  const draw = () =>
    act(async () => {
      tree = ReactTestRenderer.create(<PodcastsView />);
    });
  await draw();
  expect(words(tree.root)).toContain('Find nearby');
  await act(async () => tree.unmount());
  mockTrouble = 'denied';
  await draw();
  expect(words(tree.root)).not.toContain('Find nearby');
  await act(async () => tree.unmount());
  mockTrouble = null;
});
