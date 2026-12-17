// Which albums of a library are compilations, by the desktop's rules (cutemusic/compilations.py: change both), from the
// tags and paths alone: a song by Various Artists; a folder named Compilations; 4 lead artists or more in its folder,
// none with over half of the songs; or spread over <base>/<artist>/<album> folders of 4 lead artists or more, 2 songs
// at most in each, every one with a track number of its own. The recordings never are.

import { Track, albumArtist } from './protocol';

export type Shown = 'grouped' | 'hidden' | 'only';
export const SHOWN: [Shown, string][] = [
  ['grouped', 'Compilations grouped'],
  ['hidden', 'Hide compilations'],
  ['only', 'Only compilations'],
];
export const VARIOUS = 'Various artists';

// by the song's rel: the same key for a compilation's songs; its year (the latest of theirs: the songs often have the
// year each first came out)
export type Compiled = Map<string, { key: string; year: number }>;

const MIN_ARTISTS = 4;
const SCATTERED = 2;
const VARIOUS_NAMES = new Set([
  'various artists',
  'various artist',
  'various',
  'va',
  'v a',
  'varios artistas',
  'varios',
  'artistes divers',
  'artisti vari',
  'verschiedene interpreten',
  'diverse artiesten',
  'compilation',
  'compilations',
]);
const COMMON_TITLES = new Set([
  '',
  'unknown album',
  'unknown',
  'greatest hits',
  'the greatest hits',
  'best of',
  'the best of',
  'the very best of',
  'hits',
  'singles',
  'the singles',
  'the collection',
  'collection',
  'live',
  'unplugged',
  'mtv unplugged',
  'gold',
  'the essential',
  'anthology',
]);
const RECORDINGS = new Set(['my memos', 'blink calls']);

// (ASCII punctuation alone: Hermes' \W takes the letters of other scripts for punctuation)
const words = (text?: string) =>
  (text || '')
    .toLowerCase()
    .split(/[\s!-/:-@[-`{-~]+/)
    .filter(Boolean)
    .join(' ');
const dirname = (path: string) =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

export function findCompilations(
  tracks: Track[],
  albumFolder: (t: Track) => string,
  leadArtist: (name: string) => string,
): Compiled {
  type Album = { title: string; folder: string; members: Track[] };
  const albums = new Map<string, Album>();
  for (const t of tracks) {
    if (t.genres.some(g => RECORDINGS.has(words(g)))) {
      continue;
    }
    const title = (t.album || '').toLowerCase();
    const folder = albumFolder(t);
    const key = `${title}\u0000${folder}`;
    const album = albums.get(key);
    if (album) {
      album.members.push(t);
    } else {
      albums.set(key, { title, folder, members: [t] });
    }
  }
  const manyArtists = (members: Track[]) => {
    const counts = new Map<string, number>();
    for (const t of members) {
      const lead = leadArtist(albumArtist(t)).toLowerCase();
      counts.set(lead, (counts.get(lead) || 0) + 1);
    }
    return (
      counts.size >= MIN_ARTISTS &&
      Math.max(...counts.values()) * 2 <= members.length
    );
  };
  const found = new Map<string, Track[]>();
  const scattered = new Map<string, Track[]>();
  for (const [key, { title, folder, members }] of albums) {
    if (
      members.some(t => VARIOUS_NAMES.has(words(albumArtist(t)))) ||
      folder.toLowerCase().split('/').includes('compilations') ||
      manyArtists(members)
    ) {
      found.set(key, members);
    } else if (
      members.length <= SCATTERED &&
      !COMMON_TITLES.has(words(title))
    ) {
      const base = `${title}\u0000${dirname(dirname(folder))}`;
      scattered.set(base, [...(scattered.get(base) || []), ...members]);
    }
  }
  for (const [key, members] of scattered) {
    const numbers = new Set(
      members.filter(t => t.track).map(t => `${t.disc || 0}/${t.track}`),
    );
    if (numbers.size === members.length && manyArtists(members)) {
      found.set(key, [...(found.get(key) || []), ...members]);
    }
  }
  const result: Compiled = new Map();
  for (const [key, members] of found) {
    const year = members.reduce((y, t) => Math.max(y, t.year || 0), 0);
    members.forEach(t => result.set(t.rel, { key, year }));
  }
  return result;
}
