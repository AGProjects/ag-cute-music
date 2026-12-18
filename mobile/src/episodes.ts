// The podcasts' episodes known in this run (podcasts.ts reads them), as a Library of their own for the player, the
// covers and the meters: a song's URL, cover and file found by its rel, as any library's. Nothing imported from the
// player's side here: protocol.ts and player.ts ask it.

import { Platform } from 'react-native';
import { DocumentDirectoryPath } from '@dr.pogodin/react-native-fs';

import type { Library, Track } from './protocol';

export const PODCASTS = 'podcasts'; // the library's id and address

export const podcastLibrary: Library = {
  name: 'Podcasts',
  id: PODCASTS,
  address: PODCASTS,
  endpoints: [],
  tracks: [], // (not shown as a library: the Podcasts tab has its own view)
  kind: 'podcast',
};

export const isPodcast = (library: Library | undefined | null) =>
  library?.kind === 'podcast';

// iOS allows plain http only on the LAN (App Transport Security): asked over https there
export const secure = (url: string) =>
  Platform.OS === 'ios' ? url.replace(/^http:\/\//i, 'https://') : url;

const known = new Map<string, Track>(); // by rel
export const keepEpisodes = (episodes: Track[]) =>
  episodes.forEach(episode => known.set(episode.rel, episode));
export const episodeOf = (rel: string) => known.get(rel);
// a show's, in this run
export const episodesKnown = (feed: string) =>
  [...known.values()].filter(episode => episode.podcast === feed);

// The episodes downloaded: in a hidden folder (iOS: the app's folder in Files is a music source, its hidden files
// left out of it)
const FOLDER = '.podcasts';
export const PODCASTS_ROOT = `${DocumentDirectoryPath}/${FOLDER}`;
const inDocuments = (rel: string) => `${FOLDER}/files/${rel}`;
export const episodeFile = (rel: string) =>
  `${DocumentDirectoryPath}/${inDocuments(rel)}`;
// (iOS: AGMediaLibrary's id of a file of the app's folder)
export const episodeFileId = (rel: string) => `f:${inDocuments(rel)}`;

const downloaded = new Set<string>();
export const isDownloaded = (rel: string) => downloaded.has(rel);
export const setDownloaded = (rel: string, on: boolean) => {
  on ? downloaded.add(rel) : downloaded.delete(rel);
};

// Where an episode plays from: its file here once downloaded, else its address in the feed
export function episodeUrl(rel: string): string {
  if (downloaded.has(rel)) {
    return `file://${episodeFile(rel)
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;
  }
  return secure(known.get(rel)?.stream || '');
}
export const episodeCover = (rel: string): string | null => {
  const image = known.get(rel)?.image;
  return image ? secure(image) : null;
};
