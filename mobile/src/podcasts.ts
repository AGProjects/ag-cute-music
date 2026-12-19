// Podcasts, as the desktop's (cutemusic/podcasts.py): shows found by name in Apple's directory (its Search API: no
// key), by a link to Spotify or Apple Podcasts, or by their feed's address; subscribed to, starred, their RSS feeds
// read from where they are published. A Spotify link only names a thing: its page tells the episode's title and its
// show's, then the show is looked for in the directory and the episode in the show's feed; what Spotify alone
// publishes has no feed (OnlySpotify).
//
// An episode is a Track of podcastLibrary (episodes.ts): streamed from its address, or downloaded and played from
// the phone. Kept in the app's documents, .podcasts/: state.json (the shows, what was played and where each episode
// was left, what is downloaded), episodes/<show>.jsonl (a show's, as last read), files/<rel>.

import { useEffect, useState } from 'react';
import { AppState, NativeModules, Platform } from 'react-native';
import TrackPlayer from 'react-native-track-player';
import {
  appendFile,
  downloadFile,
  exists,
  mkdir,
  moveFile,
  read as readPiece,
  readFile,
  stat,
  stopDownload,
  unlink,
  writeFile,
} from '@dr.pogodin/react-native-fs';

import {
  PODCASTS_ROOT,
  episodeFile,
  episodeFileId,
  episodeUrl,
  isDownloaded,
  keepEpisodes,
  secure,
  setDownloaded,
} from './episodes';
import { ui } from './log';
import { lanNow } from './network';
import type { Track } from './protocol';

export type Show = {
  feed: string;
  title: string;
  author: string;
  image: string;
  description: string;
  link: string;
  starred?: boolean;
  since?: number; // ms: subscribed to (those published after are new)
  newest?: number; // ms: its last episode's
  etag?: string;
  modified?: string;
};
export type ReadShow = { show: Show; episodes: Track[] };

const APPLE = 'https://itunes.apple.com';
const SPOTIFY = 'https://open.spotify.com';
const TIMEOUT = 25000;
const REFRESH = 3600000; // ms between two looks at the feeds
const EDGE = 15; // s from the start: no place kept
const FINISHED = 60; // s from its end: an episode played
const POSITIONS = 500; // kept
const PLAYED = 5000;

// A Spotify link whose show or episode is not in the open directory; link: its page there
export class OnlySpotify extends Error {
  link: string;
  constructor(message: string, link: string) {
    super(message);
    this.link = link;
  }
}

// Reading

async function get(url: string, headers?: Record<string, string>) {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`not a web address: ${url.slice(0, 80)}`);
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT);
  try {
    const response = await fetch(secure(url), {
      headers,
      signal: abort.signal,
    });
    const text = response.ok ? await response.text() : '';
    if (!response.ok && response.status !== 304) {
      throw new Error(`HTTP ${response.status}`);
    }
    return { text, response };
  } catch (e: any) {
    throw abort.signal.aborted ? new Error('no answer') : e;
  } finally {
    clearTimeout(timer);
  }
}
const getJson = async (url: string) => JSON.parse((await get(url)).text);
const query = (args: Record<string, string | number>) =>
  Object.entries(args)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&');

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  middot: '·',
};
const unescape = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, name: string) => {
    if (name[0] === '#') {
      const code = /^#x/i.test(name)
        ? parseInt(name.slice(2), 16)
        : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return NAMED[name.toLowerCase()] ?? all;
  });

// The XML read by searching for its tags (indexOf): no regular expression over more than a few hundred characters. On
// a feed of 14 MB (2500 episodes) the phone's JavaScript engine took more than a minute with them.

// A description's text (HTML in most feeds), without its tags; of its beginning only
const plain = (text: string) =>
  unescape(
    text
      .slice(0, 4000)
      .replace(/<(br|\/p|\/li|\/div)\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();

// What an XML element holds: CDATA as it is, the rest unescaped; its first most characters
const plainly = (text: string) => (text.includes('&') ? unescape(text) : text);
function content(xml: string, most = 100000): string {
  let found = '';
  for (let at = 0; at < xml.length && found.length < most; ) {
    const open = xml.indexOf('<![CDATA[', at);
    if (open < 0) {
      found += plainly(xml.slice(at, at + most));
      break;
    }
    found += plainly(xml.slice(at, Math.min(open, at + most)));
    const close = xml.indexOf(']]>', open);
    const end = close < 0 ? xml.length : close;
    found += xml.slice(open + 9, Math.min(end, open + 9 + most));
    at = end + 3;
  }
  return found.trim();
}

// Where <name ...> begins from at on, -1: nowhere (not <names>)
function tagAt(xml: string, name: string, at = 0): number {
  for (;;) {
    at = xml.indexOf(`<${name}`, at);
    if (at < 0) {
      return -1;
    }
    const after = xml[at + name.length + 1];
    if (after === '>' || after === '/' || after <= ' ') {
      return at;
    }
    at += 1;
  }
}
function element(xml: string, name: string, most?: number): string {
  const at = tagAt(xml, name);
  const open = at < 0 ? -1 : xml.indexOf('>', at);
  if (open < 0 || xml[open - 1] === '/') {
    return '';
  }
  const end = xml.indexOf(`</${name}`, open);
  return end < 0 ? '' : content(xml.slice(open + 1, end), most);
}
// <name ...>, as it is written; from at on
function tag(xml: string, name: string, at = 0): string {
  const from = tagAt(xml, name, at);
  const end = from < 0 ? -1 : xml.indexOf('>', from);
  return end < 0 ? '' : xml.slice(from, end + 1);
}
const attributes = new Map<string, RegExp>();
const attribute = (text: string, name: string) => {
  let wanted = attributes.get(name);
  if (!wanted) {
    wanted = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
    attributes.set(name, wanted);
  }
  const found = text.match(wanted);
  return found ? plainly(found[1] ?? found[2] ?? '').trim() : '';
};
const web = (url: any) =>
  typeof url === 'string' && /^https?:\/\//i.test(url.trim()) ? url.trim() : '';
const picture = (xml: string) =>
  web(attribute(tag(xml, 'itunes:image'), 'href'));

// itunes:duration: seconds, m:ss or h:mm:ss
const seconds = (text: string) => {
  const total = text
    .split(':')
    .reduce((sum, part) => sum * 60 + Number(part || 0), 0);
  return total > 0 && total < 1e6 ? total : 0;
};

// A feed's date ("Tue, 15 Dec 2026 21:04:43 GMT", "... -0500"), in ms (read here: not every engine's Date reads them)
const MONTHS = 'janfebmaraprmayjunjulaugsepoctnovdec';
const ZONES: Record<string, number> = {
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
};
export function feedDate(text: string): number {
  const m = text.match(
    /(\d{1,2})\s+([a-z]{3})[a-z]*\s+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*(?:([+-])(\d{2}):?(\d{2})|([a-z]{1,4}))?/i,
  );
  const month = m ? MONTHS.indexOf(m[2].toLowerCase()) / 3 : -1;
  if (!m || month < 0) {
    return Date.parse(text) || 0;
  }
  const zone = m[7]
    ? (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]))
    : ZONES[(m[10] || '').toUpperCase()] || 0;
  return (
    Date.UTC(
      Number(m[3]),
      month,
      Number(m[1]),
      Number(m[4] || 0),
      Number(m[5] || 0),
      Number(m[6] || 0),
    ) -
    zone * 60000
  );
}

// A short name for a feed or an episode (53 bits of a hash, in hex)
export function hash(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a =
    Math.imul(a ^ (a >>> 16), 2246822507) ^
    Math.imul(b ^ (b >>> 13), 3266489909);
  b =
    Math.imul(b ^ (b >>> 16), 2246822507) ^
    Math.imul(a ^ (a >>> 13), 3266489909);
  return (
    (b >>> 0).toString(16).padStart(8, '0') +
    (a >>> 0).toString(16).padStart(8, '0')
  );
}

const EXTENSIONS: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/flac': 'flac',
  'audio/wav': 'wav',
  'video/mp4': 'mp4',
  'video/x-m4v': 'mp4',
};
const AUDIO = /\.(mp3|m4a|mp4|aac|ogg|oga|opus|flac|wav)$/i;

function episode(
  show: Show,
  e: {
    title: string;
    url: string;
    guid: string;
    published: number;
    duration: number;
    type?: string;
    description?: string;
    image?: string;
    link?: string;
  },
): Track {
  const path = e.url.split(/[?#]/)[0];
  const extension =
    path.match(AUDIO)?.[1].toLowerCase() ||
    EXTENSIONS[(e.type || '').split(';')[0].trim().toLowerCase()] ||
    'mp3';
  return {
    rel: `${hash(show.feed)}/${hash(e.guid || e.url)}.${extension}`,
    title: e.title || show.title,
    artist: show.author || show.title,
    albumartist: show.title,
    album: show.title,
    genres: ['Podcast'],
    year: 0, // (its date is told instead)
    track: 0,
    disc: 0,
    duration: e.duration,
    colors: [],
    podcast: show.feed,
    guid: e.guid === e.url ? '' : e.guid,
    stream: e.url,
    image: e.image || show.image,
    published: e.published,
    description: (e.description || '').slice(0, 500),
    link: e.link,
  };
}

// An RSS feed: its show and its episodes, newest first; throws when it is not a podcast's. A step an episode, for
// those who must not hold the app up meanwhile (parseGently)
const WINDOW = 200000; // characters looked at at once: a whole feed is never searched again and again
function* parsing(xml: string, feed: string): Generator<void, ReadShow> {
  const channel = tagAt(xml.slice(0, WINDOW), 'channel');
  if (channel < 0) {
    throw new Error('not a podcast feed');
  }
  const first = tagAt(xml, 'item', channel);
  const head = xml.slice(channel, first < 0 ? undefined : first);
  // (<image> has a title and a link of its own)
  const from = tagAt(head, 'image');
  const to = from < 0 ? -1 : head.indexOf('</image', from);
  const image = to < 0 ? '' : head.slice(from, to);
  const bare = to < 0 ? head : head.slice(0, from) + head.slice(to);
  const about = (xml_: string, length: number) =>
    plain(
      element(xml_, 'description', 4000) ||
        element(xml_, 'itunes:summary', 4000),
    ).slice(0, length);
  const show: Show = {
    feed,
    title: element(bare, 'title') || feed,
    author: element(bare, 'itunes:author'),
    image: picture(head) || web(element(image, 'url')),
    description: about(bare, 1000),
    link: web(element(bare, 'link')),
  };
  const episodes = new Map<string, Track>();
  let at = first;
  while (at >= 0 && at < xml.length) {
    // a piece of the feed, up to the end of its last whole episode
    let part = '';
    let end = -1;
    for (let size = WINDOW; end < 0; size *= 2) {
      part = xml.slice(at, at + size);
      end = part.lastIndexOf('</item');
      if (at + size >= xml.length) {
        break;
      }
    }
    if (end < 0) {
      break;
    }
    for (let open = tagAt(part, 'item'); open >= 0 && open < end; ) {
      const close = part.indexOf('</item', open);
      const item = part.slice(part.indexOf('>', open) + 1, close);
      let enclosure = '';
      for (let e = tagAt(item, 'enclosure'); e >= 0 && !enclosure; ) {
        const found = tag(item, 'enclosure', e);
        const url = web(attribute(found, 'url'));
        if (
          url &&
          (/^(audio|video)\//i.test(attribute(found, 'type')) ||
            AUDIO.test(url.split(/[?#]/)[0]))
        ) {
          enclosure = found;
        }
        e = tagAt(item, 'enclosure', e + 1);
      }
      if (enclosure) {
        const t = episode(show, {
          title: element(item, 'title') || element(item, 'itunes:title'),
          url: web(attribute(enclosure, 'url')),
          type: attribute(enclosure, 'type'),
          guid: element(item, 'guid'),
          published: feedDate(element(item, 'pubDate')),
          duration: seconds(element(item, 'itunes:duration')),
          description: about(item, 500),
          image: picture(item),
          link: web(element(item, 'link')),
        });
        if (!episodes.has(t.rel)) {
          episodes.set(t.rel, t);
        }
        yield;
      }
      open = tagAt(part, 'item', close);
    }
    at += end + '</item'.length;
  }
  const list = [...episodes.values()].sort(
    (a, b) => (b.published || 0) - (a.published || 0),
  );
  show.newest = list[0]?.published;
  return { show, episodes: list };
}

export function parseFeed(xml: string, feed: string): ReadShow {
  const steps = parsing(xml, feed);
  for (;;) {
    const step = steps.next();
    if (step.done) {
      return step.value;
    }
  }
}

// The same a few milliseconds at a time, the app drawing and answering in between
const BUSY = 8; // ms
export async function parseGently(
  xml: string,
  feed: string,
): Promise<ReadShow> {
  const steps = parsing(xml, feed);
  for (let began = Date.now(); ; ) {
    const step = steps.next();
    if (step.done) {
      return step.value;
    }
    if (Date.now() - began >= BUSY) {
      await pause();
      began = Date.now();
    }
  }
}

// known: the show as read before; null when its feed has not changed since
export async function readFeed(
  feed: string,
  before?: Show,
): Promise<ReadShow | null> {
  const headers: Record<string, string> = {};
  if (before?.etag) {
    headers['If-None-Match'] = before.etag;
  }
  if (before?.modified) {
    headers['If-Modified-Since'] = before.modified;
  }
  const began = Date.now();
  const { text, response } = await get(feed, headers);
  if (response.status === 304) {
    return null;
  }
  const here = Date.now();
  const read = await parseGently(text, feed);
  console.log(
    `[podcasts] ${read.show.title}: ${read.episodes.length} episodes, ${(
      text.length / 1e6
    ).toFixed(1)} MB fetched in ${here - began} ms, read in ${
      Date.now() - here
    } ms`,
  );
  read.show.etag = response.headers.get('etag') || undefined;
  read.show.modified = response.headers.get('last-modified') || undefined;
  return read;
}

// Apple's directory

const appleShow = (r: any): Show => ({
  feed: web(r.feedUrl),
  title: r.collectionName || r.trackName || '',
  author: r.artistName || '',
  image: web(r.artworkUrl600 || r.artworkUrl100),
  link: web(r.collectionViewUrl),
  description: '',
});
const apple = async (entity: string, term: string, limit = 25) =>
  (
    await getJson(
      `${APPLE}/search?${query({ media: 'podcast', entity, term, limit })}`,
    )
  ).results || [];

export const searchShows = async (words: string): Promise<Show[]> =>
  (await apple('podcast', words)).map(appleShow).filter((s: Show) => s.feed);

export async function searchEpisodes(words: string): Promise<Track[]> {
  const found: Track[] = [];
  for (const r of await apple('podcastEpisode', words)) {
    const show = appleShow(r);
    const url = web(r.episodeUrl);
    if (show.feed && url) {
      found.push(
        episode(show, {
          title: r.trackName || '',
          url,
          guid: r.episodeGuid || '',
          published: Date.parse(r.releaseDate || '') || 0,
          duration: (r.trackTimeMillis || 0) / 1000,
          description: plain(r.description || ''),
          image: show.image,
        }),
      );
    }
  }
  return found;
}

export async function search(
  words: string,
): Promise<{ shows: Show[]; episodes: Track[] }> {
  const [shows, episodes] = await Promise.all([
    searchShows(words),
    searchEpisodes(words).catch((e: any) => {
      console.log(`[podcasts] episodes for "${words}": ${e?.message || e}`);
      return [] as Track[];
    }),
  ]);
  keepEpisodes(episodes);
  return { shows, episodes };
}

// Links

const SPOTIFY_LINK =
  /(?:open\.spotify\.com\/(?:intl-[\w-]+\/)?(?:embed\/)?|spotify:)(episode|show)[/:]([A-Za-z0-9]{22})/;
const APPLE_LINK = /podcasts\.apple\.com\/\S*?\/id(\d+)(?:\S*?[?&]i=(\d+))?/;
export const isLink = (text: string) =>
  SPOTIFY_LINK.test(text) || /^\s*(https?|feed):\/\//i.test(text);

// A title for comparing: lowercase, no accents, quotes nor punctuation
const folded = (text: string) =>
  (text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f'’‘`´"“”]/g, '')
    .replace(/[^a-z0-9\u00c0-\u1fff\u2c00-\ud7ff\uf900-\ufffd]+/g, ' ')
    .trim();

// How alike two titles are, 0..1 (their pairs of letters in common)
export function alike(a: string, b: string): number {
  const [x, y] = [folded(a), folded(b)];
  if (!x || !y) {
    return 0;
  }
  if (x === y) {
    return 1;
  }
  const pairs = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) {
    const pair = x.slice(i, i + 2);
    pairs.set(pair, (pairs.get(pair) || 0) + 1);
  }
  let common = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const left = pairs.get(y.slice(i, i + 2)) || 0;
    if (left > 0) {
      pairs.set(y.slice(i, i + 2), left - 1);
      common += 1;
    }
  }
  return (2 * common) / Math.max(1, x.length + y.length - 2);
}

function findEpisode(episodes: Track[], title: string): Track | undefined {
  let best: Track | undefined;
  let score = 0;
  for (const e of episodes) {
    const s = alike(e.title, title);
    if (s > score) {
      [best, score] = [e, s];
    }
  }
  return score >= 0.85 ? best : undefined;
}

// An episode's title and its show's, as Spotify's public pages tell them (the player's page: "<episode> - <show> |
// Spotify"; the episode's own: "<show> · Episode" in its description)
async function spotifyNames(kind: string, id: string) {
  const link = `${SPOTIFY}/${kind}/${id}`;
  const title = String(
    (await getJson(`${SPOTIFY}/oembed?${query({ url: link })}`)).title || '',
  ).trim();
  if (!title) {
    throw new Error('Spotify does not tell its title');
  }
  if (kind === 'show') {
    return { title, name: title };
  }
  let name = '';
  for (const url of [`${SPOTIFY}/embed/episode/${id}`, link]) {
    const page = await get(url).then(
      r => r.text,
      () => '',
    );
    const heading = unescape(
      page.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '',
    )
      .trim()
      .replace(/\s*\|[^|]*Spotify\s*$/, '');
    if (heading.startsWith(`${title} - `)) {
      name = heading.slice(title.length + 3).trim();
    }
    if (!name) {
      const tag = page.match(/<meta[^>]*property="og:description"[^>]*>/i);
      const [first, ...rest] = attribute(tag?.[0] || '', 'content').split(
        ' · ',
      );
      name = rest.length ? first.trim() : '';
    }
    if (name) {
      break;
    }
  }
  return { title, name };
}

export type Found = ReadShow & { episode?: Track };

async function findSpotify(kind: string, id: string): Promise<Found> {
  const link = `${SPOTIFY}/${kind}/${id}`;
  const { title, name } = await spotifyNames(kind, id);
  console.log(
    `[podcasts] ${link}: "${title}"${kind === 'episode' ? ` of ${name}` : ''}`,
  );
  const candidates = (name ? await searchShows(name) : [])
    .map(show => ({ show, score: alike(show.title, name) }))
    .filter(c => c.score >= 0.85)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);
  let failed: any = null;
  for (const { show } of candidates) {
    // (several shows of one name: the one that has the episode)
    try {
      const read = (await readFeed(show.feed))!;
      if (kind === 'show') {
        return read;
      }
      const found = findEpisode(read.episodes, title);
      if (found) {
        return { ...read, episode: found };
      }
    } catch (e: any) {
      failed = e;
      console.log(`[podcasts] ${show.feed}: ${e?.message || e}`);
    }
  }
  if (kind === 'episode') {
    // the show under another name there: by the episode's title alone
    for (const e of await searchEpisodes(title)) {
      if (
        alike(e.title, title) >= 0.9 &&
        (!name || alike(e.album, name) >= 0.6)
      ) {
        const read = (await readFeed(e.podcast!))!;
        return { ...read, episode: findEpisode(read.episodes, title) || e };
      }
    }
  }
  if (failed) {
    throw failed;
  }
  throw new OnlySpotify(
    kind === 'episode' && candidates.length
      ? `Only on Spotify, it seems: "${title}" is not in the feed of ${candidates[0].show.title}`
      : `Only on Spotify, it seems: "${
          name || title
        }" is not in the open podcast directory`,
    link,
  );
}

// A link to Spotify or Apple Podcasts, or a feed's address: its show, its episodes, the one linked to
export async function findLink(text: string): Promise<Found> {
  const spotify = text.match(SPOTIFY_LINK);
  let found: Found;
  if (spotify) {
    found = await findSpotify(spotify[1], spotify[2]);
  } else {
    const link = text.match(APPLE_LINK);
    if (link) {
      const results: any[] =
        (
          await getJson(
            `${APPLE}/lookup?${query({
              id: link[1],
              entity: 'podcastEpisode',
              limit: 200,
            })}`,
          )
        ).results || [];
      const feed = web(results.find(r => r.feedUrl)?.feedUrl);
      if (!feed) {
        throw new Error('Apple tells no feed for this podcast');
      }
      const read = (await readFeed(feed))!;
      const title = results.find(
        r => link[2] && String(r.trackId) === link[2],
      )?.trackName;
      found = {
        ...read,
        episode: title ? findEpisode(read.episodes, title) : undefined,
      };
    } else {
      found = (await readFeed(text.trim().replace(/^feed:\/\//i, 'https://')))!;
    }
  }
  keepEpisodes(found.episodes);
  if (found.episode) {
    keepEpisodes([found.episode]);
  }
  return found;
}

// The shows subscribed to, what was played, where episodes were left, what is downloaded

type State = {
  shows: Show[];
  played: Record<string, number>; // rel: when (ms)
  positions: Record<string, { at: number; time: number }>; // rel: s, when
  downloads: Track[];
};
let state: State = { shows: [], played: {}, positions: {}, downloads: [] };
const episodesBy = new Map<string, Track[]>(); // by feed: those subscribed to, and those read in this run
const listeners = new Set<() => void>();
const changed = () => listeners.forEach(listener => listener());

const STATE = `${PODCASTS_ROOT}/state.json`;
const episodesFile = (feed: string) =>
  `${PODCASTS_ROOT}/episodes/${hash(feed)}.json`;

async function write(path: string, data: unknown) {
  try {
    await mkdir(path.slice(0, path.lastIndexOf('/')));
    const part = `${path}.part`;
    await writeFile(part, JSON.stringify(data), 'utf8');
    if (await exists(path)) {
      await unlink(path);
    }
    await moveFile(part, path);
  } catch (e: any) {
    console.warn(`[podcasts] cannot keep ${path}: ${e?.message || e}`);
  }
}
// A show's episodes: a line (a JSON list) for every few of them, ASCII only, written and read a piece at a time: a
// file goes through JavaScript byte by byte, and a show of thousands (2 MB and more) held the app up
const EPISODES = 50; // a line
const PIECE = 65536; // bytes
const listFile = (feed: string) =>
  episodesFile(feed).replace(/\.json$/, '.jsonl');
const pause = () =>
  new Promise<void>(resolve => setTimeout(() => resolve(), 0));
let filing: Promise<void> = Promise.resolve(); // (one after the other)
function writeEpisodes(feed: string, episodes: Track[]): Promise<void> {
  filing = filing.then(async () => {
    const path = listFile(feed);
    const part = `${path}.part`;
    try {
      await mkdir(path.slice(0, path.lastIndexOf('/')));
      for (let at = 0; at === 0 || at < episodes.length; at += EPISODES) {
        const line = `${JSON.stringify(
          episodes.slice(at, at + EPISODES),
        ).replace(
          /[\u007f-\uffff]/g,
          c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
        )}\n`;
        await (at ? appendFile : writeFile)(part, line, 'ascii');
        await pause();
      }
      if (await exists(path)) {
        await unlink(path);
      }
      await moveFile(part, path);
      await unlink(episodesFile(feed)).catch(() => {}); // (a version before's)
    } catch (e: any) {
      console.warn(`[podcasts] cannot keep ${path}: ${e?.message || e}`);
    }
  });
  return filing;
}
async function readEpisodes(feed: string): Promise<Track[]> {
  const path = listFile(feed);
  if (!(await exists(path))) {
    return JSON.parse(await readFile(episodesFile(feed), 'utf8')); // (a version before's)
  }
  const size = Number((await stat(path)).size);
  const episodes: Track[] = [];
  let rest = '';
  for (let at = 0; at < size; ) {
    const piece = await readPiece(
      path,
      Math.min(PIECE, size - at),
      at,
      'ascii',
    );
    if (!piece) {
      break;
    }
    at += piece.length;
    const lines = (rest + piece).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      episodes.push(...JSON.parse(line));
    }
    await pause();
  }
  return episodes;
}

let saving: ReturnType<typeof setTimeout> | null = null;
let writing: Promise<void> = Promise.resolve(); // (one write after the other)
const saveNow = () => {
  if (saving) {
    clearTimeout(saving);
    saving = null;
  }
  writing = writing.then(() => write(STATE, state));
};
const save = (after = 500) => {
  if (!saving) {
    saving = setTimeout(saveNow, after);
  }
};
const newestFirst = <T>(
  entries: Record<string, T>,
  when: (value: T) => number,
  keep: number,
) =>
  Object.fromEntries(
    Object.entries(entries)
      .sort((a, b) => when(b[1]) - when(a[1]))
      .slice(0, keep),
  );

let loaded: Promise<void> | null = null;
export function loadPodcasts(): Promise<void> {
  if (!loaded) {
    loaded = (async () => {
      try {
        // (a write cut short between the two: the part is whole)
        const text = await readFile(STATE, 'utf8').catch(() =>
          readFile(`${STATE}.part`, 'utf8'),
        );
        const kept = JSON.parse(text);
        state = {
          shows: kept.shows || [],
          played: newestFirst<number>(kept.played || {}, t => t, PLAYED),
          positions: newestFirst<{ at: number; time: number }>(
            kept.positions || {},
            p => p.time,
            POSITIONS,
          ),
          downloads: kept.downloads || [],
        };
      } catch {
        // none yet
      }
      keepEpisodes(state.downloads);
      for (const t of state.downloads) {
        if (await exists(episodeFile(t.rel))) {
          setDownloaded(t.rel, true);
        }
      }
      for (const show of state.shows) {
        try {
          const list = await readEpisodes(show.feed);
          episodesBy.set(show.feed, list);
          keepEpisodes(list);
          if (list.some((t: Track) => t.guid === undefined)) {
            // (kept by a version before: read whole again, for the ids the other devices know them by)
            show.etag = show.modified = undefined;
          }
        } catch {
          // (read again by refresh: its etag forgotten)
          show.etag = show.modified = undefined;
        }
      }
      changed();
    })();
  }
  return loaded;
}

export const subscribed = (feed?: string) =>
  state.shows.find(show => show.feed === feed);
// the shows subscribed to, those starred first
export const myShows = () =>
  [...state.shows].sort(
    (a, b) =>
      Number(!!b.starred) - Number(!!a.starred) ||
      a.title.localeCompare(b.title),
  );
export const episodesOf = (feed: string) => episodesBy.get(feed);

// For the other devices on the LAN (server.ts /player/podcasts; the desktop's: cutemusic/sync.py): which shows, not
// what was played or starred; not those whose address has a password in it
export type SharedShow = Pick<Show, 'feed' | 'title' | 'author' | 'image'>;
export async function sharedShows(): Promise<SharedShow[]> {
  await loadPodcasts();
  return state.shows
    .filter(show => !/^https?:\/\/[^/?#]*@/i.test(show.feed))
    .map(({ feed, title, author, image }) => ({
      feed,
      title,
      author: author || '',
      image: image || '',
    }));
}

// The shows a device shares; null: it does not share them, or is of a version that cannot. Throws when not reached
export async function showsOf(address: string): Promise<SharedShow[] | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 4000);
  try {
    const response = await fetch(`${address}/player/podcasts`, {
      signal: abort.signal,
    });
    if (response.status === 403 || response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const { shows } = await response.json();
    const found = new Map<string, SharedShow>();
    for (const show of Array.isArray(shows) ? shows : []) {
      const feed = web(show?.feed);
      if (feed && !found.has(feed)) {
        found.set(feed, {
          feed,
          title: String(show.title || feed),
          author: String(show.author || ''),
          image: web(show.image),
        });
      }
    }
    return [...found.values()];
  } finally {
    clearTimeout(timer);
  }
}
// The same feed with http or https, or a slash at its end
export const sameFeed = (feed: string) =>
  feed
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');

// Read and kept in this run: a show's episodes, not subscribed to it
export function preview(read: ReadShow) {
  episodesBy.set(read.show.feed, read.episodes);
  keepEpisodes(read.episodes);
  changed();
}

export async function subscribe(show: Show) {
  await loadPodcasts();
  if (subscribed(show.feed)) {
    return;
  }
  let read: ReadShow | null = null;
  if (!episodesBy.has(show.feed) || !show.newest) {
    read = await readFeed(show.feed);
    preview(read!);
  }
  if (subscribed(show.feed)) {
    return; // (asked twice meanwhile)
  }
  ui('podcast subscribe', show.title);
  state.shows.push({ ...show, ...read?.show, since: Date.now() });
  saveNow();
  writeEpisodes(show.feed, episodesBy.get(show.feed) || []);
  changed();
}

export function unsubscribe(feed: string) {
  ui('podcast unsubscribe', subscribed(feed)?.title || feed);
  state.shows = state.shows.filter(show => show.feed !== feed);
  saveNow();
  [episodesFile(feed), listFile(feed)].forEach(path =>
    unlink(path).catch(() => {}),
  );
  changed();
}

export function star(feed: string, on: boolean) {
  const show = subscribed(feed);
  if (show) {
    ui(on ? 'podcast star' : 'podcast star removed', show.title);
    show.starred = on;
    saveNow();
    changed();
  }
}

export const isPlayed = (t: Track) => !!state.played[t.rel];
export const isNew = (t: Track) => {
  const show = subscribed(t.podcast);
  return (
    !!show && (t.published || 0) >= (show.since || 0) && !state.played[t.rel]
  );
};
export function setPlayed(tracks: Track[], on: boolean) {
  for (const t of tracks) {
    if (on) {
      state.played[t.rel] = Date.now();
    } else {
      delete state.played[t.rel];
    }
  }
  saveNow();
  changed();
}

// Where an episode was left (s), to go on from there
export const leftAt = (rel: string) => state.positions[rel]?.at || 0;

// An episode moved here from another player, at (s): where it is now, whatever was kept here of it (goOn)
export function leaveAt(rel: string, at: number) {
  if (at >= EDGE) {
    state.positions[rel] = { at: Math.round(at), time: Date.now() };
  } else {
    delete state.positions[rel];
  }
  save();
}

// Where the episode playing is (service.ts, every second): kept, or near its end: played, from the start next time
export function notePosition(rel: string, at: number, duration: number) {
  if (duration && at > Math.max(duration - FINISHED, duration / 2)) {
    if (state.positions[rel] || !state.played[rel]) {
      delete state.positions[rel];
      state.played[rel] = state.played[rel] || Date.now();
      save();
      changed();
    }
    return;
  }
  if (at >= EDGE) {
    state.positions[rel] = { at: Math.round(at), time: Date.now() };
    save(10000);
  }
}

// The feeds looked at again, one after the other: only those that changed are read whole
let refreshed = 0;
let refreshing = false;
export async function refreshPodcasts(force = false) {
  await loadPodcasts();
  if (refreshing || (!force && Date.now() - refreshed < REFRESH)) {
    return;
  }
  refreshing = true;
  refreshed = Date.now();
  let fresh = 0;
  try {
    for (const known of [...state.shows]) {
      try {
        const read = await readFeed(known.feed, known);
        const show = subscribed(known.feed);
        if (!read || !show) {
          continue;
        }
        const had = new Set(episodesBy.get(show.feed)?.map(t => t.rel));
        fresh += read.episodes.filter(t => !had.has(t.rel)).length;
        Object.assign(show, read.show); // (since and the star are not in it: kept)
        preview(read);
        await writeEpisodes(show.feed, read.episodes);
      } catch (e: any) {
        console.log(`[podcasts] ${known.title} not read: ${e?.message || e}`);
      }
    }
  } finally {
    refreshing = false;
  }
  console.log(
    `[podcasts] ${state.shows.length} shows looked at, ${fresh} new episodes`,
  );
  saveNow();
  changed();
}

// Started once (App.tsx): what is kept, the feeds then and each time the app is back, an hour apart at least
export function startPodcasts(): () => void {
  refreshPodcasts();
  const subscription = AppState.addEventListener('change', now => {
    if (now === 'active') {
      refreshPodcasts();
    } else if (saving) {
      saveNow(); // (where the episode playing is, before the app may be ended)
    }
  });
  return () => subscription.remove();
}

// Downloading: one episode after the other

const waiting: Track[] = [];
let going: {
  rel: string;
  job: number;
  done: number;
  stop?: () => void; // (the download's own promise may never end once stopped)
} | null = null;
const failures = new Map<string, string>(); // by rel: why an episode was not downloaded
export const downloadFailure = (rel: string) => failures.get(rel);
// 0..1 how far, or null: neither waiting nor being downloaded
export const downloading = (rel: string): number | null =>
  going?.rel === rel ? going.done : waiting.some(t => t.rel === rel) ? 0 : null;

async function runDownloads() {
  if (going) {
    return;
  }
  for (let t = waiting.shift(); t; t = waiting.shift()) {
    const track = t;
    const path = episodeFile(track.rel);
    const part = `${path}.part`;
    going = { rel: track.rel, job: -1, done: 0 };
    changed();
    try {
      await mkdir(path.slice(0, path.lastIndexOf('/')));
      let told = 0;
      const job = downloadFile({
        fromUrl: secure(track.stream || ''),
        toFile: part,
        progressInterval: 500,
        progress: p => {
          const done =
            p.contentLength > 0 ? p.bytesWritten / p.contentLength : 0;
          if (going && done - told > 0.01) {
            told = going.done = done;
            changed();
          }
        },
      });
      going.job = job.jobId;
      const stopped = new Promise<never>((_, reject) => {
        going!.stop = () => reject(new Error('stopped'));
      });
      const result = await Promise.race([job.promise, stopped]);
      if (result.statusCode !== 200) {
        throw new Error(`HTTP ${result.statusCode}`);
      }
      if (await exists(path)) {
        await unlink(path);
      }
      await moveFile(part, path);
      setDownloaded(track.rel, true);
      state.downloads = [
        ...state.downloads.filter(d => d.rel !== track.rel),
        track,
      ];
      saveNow();
      console.log(`[podcasts] downloaded ${track.title}`);
    } catch (e: any) {
      await unlink(part).catch(() => {});
      if (e?.message !== 'stopped') {
        failures.set(track.rel, String(e?.message || e));
      }
      console.warn(
        `[podcasts] ${track.title} not downloaded: ${e?.message || e}`,
      );
    }
    going = null;
    changed();
  }
}

export function download(tracks: Track[]) {
  const wanted = tracks.filter(
    t => !isDownloaded(t.rel) && downloading(t.rel) === null,
  );
  ui('podcast download', wanted.map(t => t.title).join(', '));
  wanted.forEach(t => failures.delete(t.rel));
  waiting.push(...wanted);
  changed();
  runDownloads();
}

// Not to be downloaded after all, or its file deleted
export async function removeDownload(t: Track) {
  ui('podcast download removed', t.title);
  const at = waiting.findIndex(w => w.rel === t.rel);
  if (at >= 0) {
    waiting.splice(at, 1);
  }
  if (going?.rel === t.rel && going.job >= 0) {
    stopDownload(going.job);
    going.stop?.();
  }
  setDownloaded(t.rel, false);
  state.downloads = state.downloads.filter(d => d.rel !== t.rel);
  await unlink(episodeFile(t.rel)).catch(() => {});
  saveNow();
  changed();
}

// The VU meters' levels of an episode, worked out on this phone (levels.ts): from its file once downloaded; on
// Android also from its address as it plays (MediaExtractor reads it: a second time, so on Wi-Fi only), told as they
// come (soFar). Throws why not.
const native = NativeModules.MediaLibrary as
  | {
      levels(id: string, modified: number): Promise<string>;
      levelsOf?(address: string, key: string): Promise<string>;
      levelsOfSoFar?(key: string, from: number): Promise<string | null>;
      levelsOfStop?(key: string): Promise<boolean>;
    }
  | undefined;
let streamed = ''; // the key of the one read from its address now

export async function podcastLevels(
  t: Track,
  soFar: (part: any) => void,
): Promise<any> {
  const here = isDownloaded(t.rel);
  if (Platform.OS === 'ios') {
    if (!here) {
      throw new Error('download the episode for the meters');
    }
    return JSON.parse(await native!.levels(episodeFileId(t.rel), 0));
  }
  if (!native?.levelsOf) {
    throw new Error('not in this version of the app');
  }
  if (!here && !lanNow()) {
    throw new Error('streamed on mobile data: download it for the meters');
  }
  // (a streamed one's levels are not its file's: its host may put other advertisements in it each time)
  const key = `podcast-${hash(t.rel)}${here ? '' : '-stream'}`;
  if (!here) {
    if (streamed && streamed !== key) {
      native.levelsOfStop?.(streamed);
    }
    streamed = key;
  }
  let done = false;
  let from = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = async () => {
    try {
      const text = await native.levelsOfSoFar!(key, from);
      const part = text ? JSON.parse(text) : null;
      if (!done && part?.frames) {
        from += part.frames;
        soFar(part);
      }
    } catch {}
    if (!done) {
      timer = setTimeout(look, 400);
    }
  };
  timer = setTimeout(look, 400);
  try {
    return JSON.parse(await native.levelsOf(episodeUrl(t.rel), key));
  } finally {
    done = true;
    clearTimeout(timer);
  }
}

// An episode begun (service.ts): on from where it was left
export async function goOn(rel: string) {
  await loadPodcasts();
  const at = leftAt(rel);
  if (at < EDGE) {
    return;
  }
  const { position } = await TrackPlayer.getProgress();
  if (position < 5) {
    console.log(`[podcasts] on from where it was left, ${at} s`);
    await TrackPlayer.seekTo(at);
  }
}

// Whether an episode is downloaded, or about to be (the song menu: drawn again only when that changes)
export function useDownload(rel: string | undefined): boolean {
  const now = () => !!rel && (isDownloaded(rel) || downloading(rel) !== null);
  const [here, setHere] = useState(now);
  useEffect(() => {
    const listener = () => setHere(now());
    listener();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rel]);
  return here;
}

// For the views: drawn again as anything above changes
export function usePodcasts() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick(n => n + 1);
    listeners.add(listener);
    loadPodcasts();
    return () => {
      listeners.delete(listener);
    };
  }, []);
}
