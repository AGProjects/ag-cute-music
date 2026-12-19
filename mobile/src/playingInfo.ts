// What plays, in detail, for the Info view (InfoView.tsx) and for another device's Info panel following this phone
// (server.ts GET /player/info; the desktop's: cutemusic/playinginfo.py): where the music comes from, its format, what
// plays it, where the meters' levels, the cover and the lyrics come from. Sections of [label, value].

import { NativeModules, Platform } from 'react-native';
import TrackPlayer, { State } from 'react-native-track-player';

import { isDownloaded, isPodcast, secure } from './episodes';
import { followed, players_ } from './follow';
import { levelsTold } from './levels';
import { QueuedTrack, libraryOf } from './player';
import {
  FileInfo,
  Track,
  coverUrl,
  deviceName,
  fileInfo,
  formatDuration,
  isLanUrl,
  lyrics,
} from './protocol';
import { settings } from './settings';
import { sonosPlaying, sonosRoom, sonosVolume } from './sonos';

export type Section = [string, [string, string][]];

const size = (bytes: number) =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(2)} GB`
    : `${(bytes / 1e6).toFixed(1)} MB`;
const bare = (url: string) =>
  url.replace(/([?&])client=[^&]*&?/, '$1').replace(/[?&]$/, ''); // (without this phone's id)
const nameOfFile = (url: string) => {
  try {
    return decodeURIComponent(url.split('/').pop() || url);
  } catch {
    return url;
  }
};

// A stream's kind and size, as its host tells them (asked once each)
type Head = { type: string; size: number; url: string };
const heads = new Map<string, Promise<Head | null>>();
function head(stream: string): Promise<Head | null> {
  let asked = heads.get(stream);
  if (!asked) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 8000);
    asked = fetch(secure(stream), { method: 'HEAD', signal: abort.signal })
      .then(response =>
        response.ok
          ? {
              type: response.headers.get('content-type') || '',
              size: Number(response.headers.get('content-length')) || 0,
              url: response.url || '',
            }
          : null,
      )
      .catch(() => null)
      .finally(() => clearTimeout(timer));
    heads.set(stream, asked);
    if (heads.size > 20) {
      heads.delete(heads.keys().next().value as string);
    }
  }
  return asked;
}

const KINDS: [RegExp, string][] = [
  [/mpeg|mp3/i, 'MP3'],
  [/mp4|m4a|aac/i, 'AAC'],
  [/opus/i, 'Opus'],
  [/ogg/i, 'Ogg'],
  [/flac/i, 'FLAC'],
  [/wav/i, 'WAV'],
];
const LOSSLESS = /flac|alac|wav|aiff|pcm|ape|wavpack/i;

async function music(
  item: QueuedTrack,
  told: Head | null,
): Promise<[string, string][]> {
  const track: Track = item.source;
  const library = libraryOf(item);
  const url = String(item.url || '');
  const rows: [string, string][] = [];
  if (track.podcast) {
    rows.push([
      'From',
      `Podcast, ${track.album}: ${
        isDownloaded(track.rel)
          ? 'downloaded, played from this device'
          : 'streamed from the Internet'
      }`,
    ]);
    if (track.stream) {
      rows.push(['Address', track.stream]);
      if (told?.url && told.url !== secure(track.stream)) {
        rows.push(['Sent on to', told.url]);
      }
    }
    if (track.link) {
      rows.push(['Web page', track.link]);
    }
    rows.push(['Feed', track.podcast]);
    return rows;
  }
  const handed = url.match(/^https?:\/\/([^/]+)\/queue\//);
  if (handed) {
    const from = players_().find(p => p.address.includes(handed[1]));
    rows.push(['From', `${from?.name || handed[1]}: streamed from it`]);
  } else if (item.origin) {
    const origin = libraryOf(item.origin);
    rows.push([
      'From',
      `This device's own copy of a song of ${origin?.name || 'a library'}`,
    ]);
  } else if (library?.kind === 'saved') {
    rows.push(['From', `${library.name}: saved on this device`]);
  } else if (!library || library.kind === 'local') {
    rows.push(['From', library?.name || 'This device']);
  } else {
    const here = !/^https?:/.test(url);
    rows.push([
      'From',
      `${library.name} ${
        isLanUrl(library.address) ? 'on the LAN' : 'on the Internet'
      }: ${here ? 'played from the copy saved here' : 'streamed'}`,
    ]);
    rows.push(['Server', library.address]);
  }
  if (track.rel) {
    rows.push(['Path', track.rel]);
  }
  if (/^https?:/.test(url)) {
    rows.push(['Address', bare(url)]);
  } else if (url.startsWith('file:') && nameOfFile(url) !== track.rel) {
    rows.push(['File', nameOfFile(url)]);
  }
  return rows;
}

function format(
  track: Track,
  info: FileInfo | null,
  told: Head | null,
): [string, string][] {
  const rows: [string, string][] = [];
  const kind = track.rel.split('.').pop() || '';
  const codec =
    info?.codec ||
    KINDS.find(([is]) => is.test(told?.type || kind))?.[1] ||
    kind.toUpperCase();
  if (codec) {
    rows.push(['Codec', codec + (LOSSLESS.test(codec) ? ', lossless' : '')]);
  }
  if (told?.type) {
    rows.push(['Sent as', told.type]);
  }
  const bytes = info?.size || told?.size || 0;
  const rate = info?.bitrate
    ? `${Math.round(info.bitrate / 1000)} kbit/s`
    : bytes && track.duration
    ? `about ${Math.round((bytes * 8) / track.duration / 1000)} kbit/s`
    : '';
  if (rate) {
    rows.push(['Bit rate', rate]);
  }
  if (info?.rate) {
    rows.push(['Sample rate', `${info.rate / 1000} kHz`]);
  }
  if (info?.bits) {
    rows.push(['Bit depth', `${info.bits}-bit`]);
  }
  if (info?.channels) {
    rows.push([
      'Channels',
      info.channels === 1
        ? 'mono'
        : info.channels === 2
        ? 'stereo'
        : String(info.channels),
    ]);
  }
  if (track.duration) {
    rows.push(['Duration', formatDuration(track.duration)]);
  }
  if (bytes) {
    rows.push(['Size', size(bytes)]);
  }
  return rows;
}

async function playback(): Promise<[string, string][]> {
  const room = sonosRoom();
  if (room) {
    const volume = sonosVolume();
    return [
      ['Played by', `the Sonos room ${room}, which decodes it itself`],
      ['State', sonosPlaying() ? 'Playing' : 'Paused'],
      ...(volume === null
        ? []
        : [
            ['Volume', `${Math.round(volume)} in the room`] as [string, string],
          ]),
    ];
  }
  const rows: [string, string][] = [
    [
      'Played by',
      Platform.OS === 'ios' ? "iOS's player (AVPlayer)" : 'ExoPlayer',
    ],
  ];
  const output = NativeModules.AudioOutput;
  const [chosen, routed] = await Promise.all([
    Promise.resolve(output?.current?.()).catch(() => null),
    Promise.resolve(output?.routed?.()).catch(() => null),
  ]);
  rows.push([
    'Output',
    routed && chosen && routed !== chosen
      ? `${routed} (chosen: ${chosen})`
      : routed || chosen || 'the default one',
  ]);
  try {
    const { state } = await TrackPlayer.getPlaybackState();
    rows.push(['State', state === State.Playing ? 'Playing' : String(state)]);
  } catch {
    // (not set up)
  }
  const volume = await settings.get('player/volume', 0.8);
  rows.push(['Volume', `${Math.round(volume * 100)} %`]);
  return rows;
}

// What plays on this device: music, format, playback
async function own(item: QueuedTrack): Promise<Section[]> {
  const track = item.source;
  const library = libraryOf(item);
  const streamed = !!track.stream && !isDownloaded(track.rel);
  const told = streamed ? await head(track.stream!) : null;
  const info = library
    ? await fileInfo(library, track.rel).catch(() => null)
    : null;
  return [
    ['Music', await music(item, told)],
    ['Format', format(track, info, told)],
    ['Playback', await playback()],
  ];
}

// For a follower (server.ts /player/info)
export async function toldSections(): Promise<Section[]> {
  if (followed()) {
    return [];
  }
  const item = (await TrackPlayer.getActiveTrack()) as QueuedTrack | undefined;
  return item?.source ? own(item) : [];
}

// The player followed, asked what it plays; a text: why not
async function asked(address: string): Promise<Section[] | string> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 4000);
  try {
    const response = await fetch(`${address}/player/info`, {
      signal: abort.signal,
    });
    if (!response.ok) {
      return response.status === 404
        ? 'It does not tell (an older version)'
        : `It does not tell (HTTP ${response.status})`;
    }
    const { sections } = await response.json();
    return (sections || []).map(
      ([title, rows]: any): Section => [
        String(title),
        (rows || []).map(([label, value]: any) => [
          String(label),
          String(value),
        ]),
      ],
    );
  } catch (e: any) {
    return abort.signal.aborted
      ? 'Not answering'
      : `Not reached: ${e?.message || e}`;
  } finally {
    clearTimeout(timer);
  }
}

let words: { id: string; text: string | null } = { id: '', text: null }; // (the last song's, asked once)

// The Info view: what plays (item: as the views have it, the followed player's song while following)
export async function infoSections(item: QueuedTrack): Promise<Section[]> {
  const f = followed();
  const track = item.source;
  const library = libraryOf(item);
  let sections: Section[];
  if (f) {
    const answer = f.player.room
      ? (require('./rooms').roomInfo() as Section[])
      : await asked(f.player.address);
    const rows: [string, string][] = [
      [
        'Plays it',
        f.player.room
          ? `${f.player.name} (Sonos)`
          : `${f.player.name}, ${f.player.address.split('//')[1]}`,
      ],
      ['Output', f.state.output?.output_id || 'System default'],
    ];
    if (typeof answer === 'string') {
      rows.push(['Its details', answer]);
    }
    sections = [
      [f.player.room ? 'Following a room' : 'Following another player', rows],
      ...(typeof answer === 'string'
        ? []
        : answer.map(
            ([title, told]): Section => [`${title}, on ${f.player.name}`, told],
          )),
    ];
  } else {
    sections = await own(item);
  }
  const cover =
    item.artwork ||
    (library && library.kind !== 'local' ? coverUrl(library, track.rel) : null);
  const id = String(item.id);
  if (words.id !== id) {
    words = {
      id,
      text:
        library && !isPodcast(library)
          ? await lyrics(library, track.rel).catch(() => null)
          : null,
    };
  }
  return [
    ...sections,
    [
      `What is shown on ${deviceName()}`,
      [
        ['Level meters', levelsTold(item)],
        [
          'Cover',
          cover
            ? bare(String(cover))
            : library?.kind === 'local'
            ? "From this device's music"
            : "Looked for in its library's folder",
        ],
        [
          'Lyrics',
          words.text
            ? `${
                /\[\d+:\d+/.test(words.text) ? 'Synced' : 'Not synced'
              }, from ${library!.name}`
            : 'None',
        ],
      ],
    ],
  ].filter(([, rows]) => rows.length) as Section[];
}

// All of it as text (shared: a report to send)
export const infoText = (item: QueuedTrack, sections: Section[]) =>
  [
    [item.title, item.artist, item.album].filter(Boolean).join(' — '),
    ...sections.map(
      ([title, rows]) =>
        `\n${title}\n${rows
          .map(([label, value]) => `  ${label}: ${value}`)
          .join('\n')}`,
    ),
  ].join('\n');
