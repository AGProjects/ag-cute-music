// A podcast's episode as the players on the LAN tell each other of it (cutemusic/podcasts.py episode_ref, episode_of):
// by its show's feed and the episode's own id in it, the same on every device, and where it is streamed from; so it
// plays anywhere, its show subscribed to there or not, each device streaming it itself from the Internet.

import { episodesKnown, keepEpisodes } from './episodes';
import { hash } from './podcasts';
import type { Track } from './protocol';

export const FEEDS = 'podcast-feeds'; // its library_id: no device's own
export type EpisodeRef = {
  podcast: string; // the feed
  stream: string;
  published: number; // s
  image: string;
  link: string;
};

// SHA-1 in hex (the desktop names episodes by it): of short texts, now and then
export function sha1(text: string): string {
  const bytes = [...unescape(encodeURIComponent(text))].map(c =>
    c.charCodeAt(0),
  );
  const bits = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) {
    bytes.push(0);
  }
  for (let i = 7; i >= 0; i--) {
    bytes.push(Math.floor(bits / 2 ** (8 * i)) % 256);
  }
  let h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const roll = (n: number, by: number) => (n << by) | (n >>> (32 - by));
  for (let at = 0; at < bytes.length; at += 64) {
    const w: number[] = [];
    for (let i = 0; i < 80; i++) {
      w.push(
        i < 16
          ? (bytes[at + i * 4] << 24) |
              (bytes[at + i * 4 + 1] << 16) |
              (bytes[at + i * 4 + 2] << 8) |
              bytes[at + i * 4 + 3]
          : roll(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1),
      );
    }
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      const [f, k] =
        i < 20
          ? [(b & c) | (~b & d), 0x5a827999]
          : i < 40
          ? [b ^ c ^ d, 0x6ed9eba1]
          : i < 60
          ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
          : [b ^ c ^ d, 0xca62c1d6];
      const next = (roll(a, 5) + f + e + k + w[i]) | 0;
      [a, b, c, d, e] = [next, a, roll(b, 30), c, d];
    }
    h = [h[0] + a, h[1] + b, h[2] + c, h[3] + d, h[4] + e].map(n => n | 0);
  }
  return h.map(n => (n >>> 0).toString(16).padStart(8, '0')).join('');
}

const nameOf = (t: Track) => sha1(t.guid || t.stream || '').slice(0, 16);
const extensionOf = (rel: string) =>
  (rel.match(/\.([a-z0-9]{1,5})$/)?.[1] || 'mp3').toLowerCase();

const made = new Map<string, { library_id: string; rel: string }>(); // (a queue's refs are made again and again)
export function episodeRef(t: Track) {
  let name = made.get(t.rel);
  if (!name) {
    name = {
      library_id: FEEDS,
      rel: `${sha1(t.podcast || '').slice(0, 12)}/${nameOf(t)}.${extensionOf(
        t.rel,
      )}`,
    };
    made.set(t.rel, name);
  }
  const podcast: EpisodeRef = {
    podcast: t.podcast || '',
    stream: t.stream || '',
    published: Math.round((t.published || 0) / 1000),
    image: t.image || '',
    link: t.link || '',
  };
  return { ...name, podcast };
}

const web = (url: any) =>
  typeof url === 'string' && /^https?:\/\//i.test(url) ? url : '';

// The episode a ref names, or undefined (not one, or not as it should be): as its feed was read here, when it was,
// else made of the ref
export function episodeOfRef(ref: any): Track | undefined {
  const told = ref?.podcast;
  const feed = web(told?.podcast);
  const stream = web(told?.stream);
  if (ref?.library_id !== FEEDS || !feed || !stream) {
    return undefined;
  }
  const name = String(ref.rel || '')
    .split('/')
    .pop()!;
  const known = episodesKnown(feed);
  const read = known.filter(t => t.guid !== undefined); // (from its feed: before one made of a ref)
  const here =
    read.find(t => t.stream === stream) ||
    read.find(t => name.startsWith(`${nameOf(t)}.`)) ||
    known.find(t => t.stream === stream);
  if (here) {
    return here;
  }
  const tags = ref.tags || {};
  const text = (value: any) => (typeof value === 'string' ? value : '');
  const track: Track = {
    rel: `${hash(feed)}/${hash(stream)}.${extensionOf(name)}`,
    title: text(tags.title) || 'Episode',
    artist: text(tags.artist),
    albumartist: text(tags.albumartist),
    album: text(tags.album),
    genres: ['Podcast'],
    year: 0,
    track: 0,
    disc: 0,
    duration: Number(tags.duration) || 0,
    colors: [],
    podcast: feed,
    stream,
    image: web(told.image),
    published: (Number(told.published) || 0) * 1000,
    description: '',
    link: web(told.link),
  };
  keepEpisodes([track]);
  return track;
}
