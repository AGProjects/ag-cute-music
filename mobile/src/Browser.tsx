// The library: by Year, Artist, Album or Folder, the desktop's tree (a group opened in place, the others still
// there), with a filter, the genres and the color markers. A song: its group played from it; long press: Play, Play next, Add to queue, Save to or Remove from this phone.
// A− A+ under the list: its text size (kept; bigger by default on an iPad).
// Asked from the play bar (reveal): the playing song's artist, album, year or the song itself, opened and scrolled to.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';

import {
  Mode,
  MODES,
  UNKNOWN_GENRE,
  Node,
  buildTree,
  compilationsOf,
  fewSongsArtists,
  filterTracks,
  genresOf,
  uniqueTracks,
} from './library';
import { SHOWN, Shown } from './compilations';
import { enqueue, isShuffle, playTracks } from './player';
import {
  Library,
  Track,
  albumArtist,
  commonFolder,
  displayTitle,
  playable,
} from './protocol';
import { Reveal, RevealWhat } from './NowPlayingMenu';
import { settings } from './settings';
import { usePalette } from './theme';
import { Dots, IconButton, Segmented } from './ui';
import { Icon } from './icons';
import { ui } from './log';
import { showActions } from './ActionSheet';
import { RECORDER_GENRE, Recording, recordingAt } from './recorder';
import {
  removeSaved,
  savedCount,
  saveTracks,
  stopSaving,
  useSaved,
} from './saved';

function actions(title: string, choices: [string, () => void][]) {
  showActions(
    title,
    choices.map(([text, onPress]) => ({ text, onPress })),
  );
}

type Row = { node: Node; depth: number; id: string; open: boolean };

const LOGGED = 40;

const SIZES = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2]; // the list's text, A− A+
const TABLET = Platform.OS === 'ios' && Platform.isPad;

// where each reveal is shown: Artist in the artists, Album and Song in the albums, Year in the years
const REVEAL_MODE: Record<RevealWhat, Mode> = {
  artist: 'artist',
  album: 'album',
  year: 'year',
  song: 'album',
};
let revealed = 0; // the last reveal shown (the browser made again later shows it no more)

const lowered = (s?: string) => (s || '').trim().toLowerCase();
// the same song in another copy (uniqueTracks keeps one: the playing one may be the other)
const sameSong = (a: Track, b: Track) =>
  lowered(displayTitle(a)) === lowered(displayTitle(b)) &&
  lowered(albumArtist(a)) === lowered(albumArtist(b)) &&
  lowered(a.album) === lowered(b.album);

// the ids of the rows down to what is revealed: its groups, then it (a group, opened; or the song)
function revealPath(roots: Node[], rel: string, what: RevealWhat): string[] {
  const ids: string[] = [];
  let nodes: Node[] | undefined = roots;
  let parent = '';
  while (nodes) {
    const node: Node | undefined = nodes.find(n =>
      n.track ? n.track.rel === rel : n.tracks.some(t => t.rel === rel),
    );
    if (!node) {
      break;
    }
    const id = `${parent}\u0000${node.key}`;
    ids.push(id);
    if (node.track) {
      break;
    }
    // an artist: down to the one whose children are its albums (album keys hold a \u0000); a year, an album: the top
    const albumsUnder = !!node.children?.[0]?.key.includes('\u0000');
    if (
      what === 'year' ||
      what === 'album' ||
      (what === 'artist' && albumsUnder)
    ) {
      break;
    }
    nodes = node.children;
    parent = id;
  }
  return ids;
} // the groups named when a grouping is chosen (the logs: what the view shows)

// a voice memo: by its genre (the Recorder's own, My Memos, as the desktop's Recorder tags its memos; or one set by
// hand: Memo, Voice Memo, Recording...) or its folder (My Memos, Voice Recordings, Recordings...): either one of
// these names, any case
const MEMO_NAMES =
  'my memos|my memo|my recordings|my recording|voice memos|voice memo|voice recordings|voice recording|recordings|recording|memos|memo';
const MEMO_GENRE = new RegExp(`^(${MEMO_NAMES})$`, 'i');
const MEMO_FOLDERS = new RegExp(`(^|/)(${MEMO_NAMES})/`, 'i');
const isMemo = (t: Track) =>
  t.genres.includes(RECORDER_GENRE) ||
  t.genres.some(g => MEMO_GENRE.test(g.trim())) ||
  MEMO_FOLDERS.test(t.rel || '');

// A memo's year from its file name's timestamp: 20231215_093012, 2023-12-15 09.30, Recording 2023.12.15,
// VID_20231215, 15-12-2023, a Unix time (1702650000, or in ms), a year alone (Memo 2019); else the file's time
// (modified), else none. Only a year that has been (1970 to this one).
export function memoYear(t: Track): number {
  const name = (t.rel || '').split('/').pop() || '';
  const now = new Date().getFullYear();
  const ok = (y: number) => (y >= 1970 && y <= now ? y : 0);
  let m = name.match(
    /(?:^|\D)((?:19|20)\d{2})[-_. ]?(0[1-9]|1[0-2])[-_. ]?(0[1-9]|[12]\d|3[01])(?:\D|$)/,
  );
  if (m && ok(+m[1])) {
    return +m[1];
  }
  m = name.match(
    /(?:^|\D)(0[1-9]|[12]\d|3[01])[-_.](0[1-9]|1[0-2])[-_.]((?:19|20)\d{2})(?:\D|$)/,
  );
  if (m && ok(+m[3])) {
    return +m[3];
  }
  m = name.match(/(?:^|\D)(\d{13}|\d{10})(?:\D|$)/);
  if (m) {
    const ms = m[1].length === 13 ? +m[1] : +m[1] * 1000;
    const y = ok(new Date(ms).getFullYear());
    if (y) {
      return y;
    }
  }
  m = name.match(/(?:^|\D)((?:19|20)\d{2})(?:\D|$)/);
  if (m && ok(+m[1])) {
    return +m[1];
  }
  return t.modified ? ok(new Date(t.modified * 1000).getFullYear()) : 0;
}

export function Browser({
  library,
  playingRel,
  reveal,
  onDeleteRecording,
  onEditTags,
  onRename,
  onRenameFolder,
  onTrash,
}: {
  library: Library;
  playingRel?: string;
  reveal?: Reveal;
  onDeleteRecording?: (recording: Recording) => void; // (App.tsx: asked, then gone)
  // a server's songs changed there (it gave this phone write rights: library.write): App.tsx asks, sends, shows
  onEditTags?: (tracks: Track[], title: string) => void;
  onRename?: (track: Track) => void;
  onRenameFolder?: (track: Track) => void;
  onTrash?: (tracks: Track[], title: string) => void;
}) {
  const p = usePalette();
  const { width, height } = useWindowDimensions();
  const beside = width > height; // landscape
  const [mode, setMode] = useState<Mode>('artist');
  const [text, setText] = useState('');
  const [genres, setGenres] = useState<Set<string>>(new Set());
  // Memos: this device's voice memos alone (the Recorder's, My Memos), shown when the library has some
  const [memosOnly, setMemosOnly] = useState(false);
  // the compilations (compilations.ts): grouped (each one album), hidden, or only them
  const [compilations, setCompilations] = useState<Shown>('grouped');
  useEffect(() => {
    settings
      .get<Shown>('browser/compilations', 'grouped')
      .then(
        s =>
          !revealing.current &&
          SHOWN.some(([k]) => k === s) &&
          setCompilations(s),
      );
  }, []);
  const chooseCompilations = (s: Shown) => {
    ui('compilations', s);
    setCompilations(s);
    settings.set('browser/compilations', s);
  };
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // while filtering: the groups the user opened or closed against what the filter opens by itself
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  const [showGenres, setShowGenres] = useState(false);
  const list = useRef<FlatList<Row>>(null);
  const [zoom, setZoom] = useState(TABLET ? 1.3 : 1);
  useEffect(() => {
    settings.get('browser/zoom', TABLET ? 1.3 : 1).then(setZoom);
  }, []);
  const resize = (step: number) => {
    const at = SIZES.reduce(
      (best, size, i) =>
        Math.abs(size - zoom) < Math.abs(SIZES[best] - zoom) ? i : best,
      0,
    );
    const next = SIZES[Math.max(0, Math.min(SIZES.length - 1, at + step))];
    ui('browser size', `${next}`);
    setZoom(next);
    settings.set('browser/zoom', next);
  };
  const [scrollTo, setScrollTo] = useState<string | null>(null); // a revealed row, scrolled to once it is listed
  const [flash, setFlash] = useState<string | null>(null); // and lit a moment
  const saving = useSaved(); // (re-rendered as songs are saved)
  // 2: all of a song or group saved, 1: some, 0: none
  const savedMark = (node: Node) => {
    const tracks = node.track ? [node.track] : node.tracks;
    const n = savedCount(library.id, tracks);
    return n === 0 ? 0 : n === tracks.length ? 2 : 1;
  };

  const revealing = useRef(!!reveal && reveal.seq !== revealed);
  useEffect(() => {
    settings
      .get<Mode>('browser/mode', 'artist')
      .then(
        m => !revealing.current && MODES.some(([k]) => k === m) && setMode(m),
      );
  }, []);
  useEffect(() => setExpanded(new Set()), [library.id]);

  // a song copied into two folders shown and played once, from its best copy (uniqueTracks)
  // (a memo with no year tag: its year guessed from its file name, else the file's time)
  const tracks = useMemo(
    () =>
      uniqueTracks(library.tracks).map(t =>
        !t.year && isMemo(t) ? { ...t, year: memoYear(t) } : t,
      ),
    [library.tracks],
  );
  const allGenres = useMemo(() => genresOf(tracks), [tracks]);
  const compiled = useMemo(() => compilationsOf(tracks), [tracks]);
  const few = useMemo(
    () => fewSongsArtists(tracks, compiled),
    [tracks, compiled],
  );
  // (a library without any is shown whole, whatever was chosen)
  const comps: Shown = compiled.size ? compilations : 'grouped';
  const shown = useMemo(() => {
    const some =
      comps === 'grouped'
        ? tracks
        : tracks.filter(t => compiled.has(t.rel) === (comps === 'only'));
    const filtered = filterTracks(some, {
      text,
      genres,
      colors: new Set<string>(),
    });
    return memosOnly ? filtered.filter(isMemo) : filtered;
  }, [tracks, text, genres, memosOnly, compiled, comps]);
  const roots = useMemo(
    () => buildTree(shown, mode, compiled, comps, few),
    [shown, mode, compiled, comps, few],
  );

  // the play bar's Artist / Album / Year / Song: no filter, its grouping, the way down opened, scrolled to and lit
  useEffect(() => {
    if (!reveal || reveal.seq === revealed) {
      return;
    }
    revealed = reveal.seq;
    revealing.current = true;
    const wanted =
      tracks.find(t => t.rel === reveal.track.rel) ||
      tracks.find(t => sameSong(t, reveal.track));
    const m = REVEAL_MODE[reveal.what];
    setText('');
    setGenres(new Set());
    setMemosOnly(false);
    setShowGenres(false);
    setMode(m);
    settings.set('browser/mode', m);
    if (!wanted) {
      ui('reveal', `${reveal.what}: not in ${library.name}`);
      return;
    }
    // (the compilations as chosen, unless that hides it)
    const hides =
      comps !== 'grouped' && compiled.has(wanted.rel) !== (comps === 'only');
    if (hides) {
      chooseCompilations('grouped');
    }
    const ids = revealPath(
      buildTree(tracks, m, compiled, hides ? 'grouped' : comps, few),
      wanted.rel,
      reveal.what,
    );
    if (!ids.length) {
      return;
    }
    const target = ids[ids.length - 1];
    setExpanded(new Set(ids));
    setScrollTo(target);
    setFlash(target);
  }, [reveal, tracks, compiled, comps, few, library.name]);
  useEffect(() => {
    if (!flash) {
      return;
    }
    const timer = setTimeout(() => setFlash(null), 1800);
    return () => clearTimeout(timer);
  }, [flash]);
  // a grouping chosen (Artists, Years...): what it shows, in the logs (its groups, the first LOGGED, with their songs)
  const logView = useRef(false);
  useEffect(() => {
    if (!logView.current) {
      return;
    }
    logView.current = false;
    const listed = roots
      .slice(0, LOGGED)
      .map(node => `${node.name.trim() || '?'} (${node.tracks.length})`)
      .join(', ');
    ui(
      'view',
      `${mode}: ${roots.length} groups, ${shown.length} songs shown of ${
        library.tracks.length
      } in ${library.name}${
        tracks.length !== library.tracks.length
          ? ` (${tracks.length} once each)`
          : ''
      }: ${listed}` +
        (roots.length > LOGGED ? `, … ${roots.length - LOGGED} more` : ''),
    );
  }, [roots, mode, shown.length, tracks.length, library]);
  // the tree as the desktop's: every group in the list, opened in place (a tap), its albums and songs under it;
  // filtering opens the way down to what matches (when it is not too much), but not below a group matched by its
  // own name: an artist found shows its albums, closed; any group can still be opened or closed by a tap
  const filtering = !!text.trim() || genres.size > 0 || memosOnly;
  const hasMemos = useMemo(() => tracks.some(isMemo), [tracks]);
  useEffect(() => setFlipped(new Set()), [text, genres, memosOnly, mode]);
  const words = useMemo(
    () => text.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [text],
  );
  const rows = useMemo(() => {
    const all: Row[] = [];
    const autoOpen = filtering && shown.length <= 300;
    const named = (node: Node) =>
      words.length > 0 && words.every(w => node.name.toLowerCase().includes(w));
    const walk = (
      nodes: Node[],
      depth: number,
      parent: string,
      found: boolean, // a group above matched by its name
    ) => {
      for (const node of nodes) {
        const id = `${parent}\u0000${node.key}`;
        let open = false;
        if (node.children) {
          open = filtering
            ? (autoOpen && !found) !== flipped.has(id)
            : expanded.has(id);
        }
        all.push({ node, depth, id, open });
        if (open) {
          // TEMPORARY (a screenshot): the year 2000 shows only its first album — remove after
          const kids =
            depth === 0 && node.name.trim() === '2000'
              ? node.children!.slice(0, 1)
              : node.children!;
          walk(kids, depth + 1, id, found || named(node));
        }
      }
    };
    walk(roots, 0, '', false);
    return all;
  }, [roots, expanded, flipped, filtering, shown.length, words]);
  useEffect(() => {
    if (!scrollTo) {
      return;
    }
    const index = rows.findIndex(row => row.id === scrollTo);
    if (index < 0) {
      return;
    }
    setScrollTo(null);
    // after the list has laid out its rows
    requestAnimationFrame(() =>
      list.current?.scrollToIndex({ index, viewPosition: 0.2, animated: true }),
    );
  }, [scrollTo, rows]);
  const flip = (id: string) => {
    const [set, apply] = filtering
      ? [flipped, setFlipped]
      : [expanded, setExpanded];
    const next = new Set(set);
    next.has(id) ? next.delete(id) : next.add(id);
    apply(next);
  };

  const chooseMode = (m: Mode) => {
    logView.current = m !== mode; // (the same again: nothing rebuilt, nothing to log)
    setMode(m);
    setExpanded(new Set());
    settings.set('browser/mode', m);
  };
  const toggle = (
    set: Set<string>,
    value: string,
    apply: (s: Set<string>) => void,
  ) => {
    const copy = new Set(set);
    copy.has(value) ? copy.delete(value) : copy.add(value);
    apply(copy);
  };

  const menu = (node: Node) => {
    ui('menu', node.name.trim() + where(node));
    const tracks: Track[] = node.track ? [node.track] : node.tracks;
    // a recording of the Recorder's (this phone's): deleted from here too
    const recording =
      (library.kind === 'local' || node.track?.origin) && node.track
        ? recordingAt(node.track.rel)
        : null;
    actions(node.name.trim(), [
      ['Play', () => playTracks(library, tracks, 0)],
      ['Play next', () => enqueue(library, tracks, true)],
      ['Add to queue', () => enqueue(library, tracks, false)],
      ...keepMenu(tracks),
      ...changeMenu(tracks, node),
      ...(recording && onDeleteRecording
        ? ([['Delete recording…', () => onDeleteRecording(recording)]] as [
            string,
            () => void,
          ][])
        : []),
    ]);
  };

  // a server's songs that it lets this phone change (library.write): their tags, a song's name
  const changeMenu = (all: Track[], node: Node): [string, () => void][] => {
    const tracks = all.filter(t => !t.origin); // (this device's memos shown here: not the server's)
    if (
      !library.write ||
      library.kind === 'local' ||
      library.kind === 'saved' ||
      !tracks.length
    ) {
      return [];
    }
    const items: [string, () => void][] = [];
    if (onEditTags) {
      items.push([
        tracks.length > 1 ? `Edit tags (${tracks.length})…` : 'Edit tags…',
        () => onEditTags(tracks, node.name.trim()),
      ]);
    }
    if (onRename && node.track && !node.track.origin) {
      items.push(['Rename…', () => onRename(node.track!)]);
    }
    if (
      onRenameFolder &&
      node.track &&
      !node.track.origin &&
      node.track.rel.includes('/')
    ) {
      items.push(['Rename folder…', () => onRenameFolder(node.track!)]);
    }
    if (onTrash) {
      items.push([
        tracks.length > 1 ? `Delete (${tracks.length})…` : 'Delete…',
        () => onTrash(tracks, node.name.trim()),
      ]);
    }
    return items;
  };

  // a LAN library's songs saved on the phone (saved.ts), or taken off it again
  const saveId = library.kind === 'saved' ? library.savedFrom! : library.id;
  const keepMenu = (all: Track[]): [string, () => void][] => {
    // (this device's memos shown here: on the phone already, not this library's to save)
    const tracks = all.filter(t => !t.origin);
    if (library.kind === 'local' || !tracks.length) {
      return [];
    }
    const saved = savedCount(saveId, tracks);
    const choices: [string, () => void][] = [];
    if (library.kind !== 'saved' && saved < tracks.length) {
      choices.push([
        `Save to this phone (${tracks.length - saved})`,
        () => saveTracks(library, tracks),
      ]);
    }
    if (saved > 0) {
      choices.push([
        `Remove from this phone (${saved})`,
        () => removeSaved(saveId, tracks),
      ]);
    }
    return choices;
  };
  const genreMenu = (genre: string) => {
    const songs = tracks.filter(t =>
      (t.genres.length ? t.genres : [UNKNOWN_GENRE]).some(
        g => g.toLowerCase() === genre.toLowerCase(),
      ),
    );
    ui('menu', `genre ${genre}`);
    actions(genre, [
      ['Play', () => playTracks(library, songs, 0)],
      ['Add to queue', () => enqueue(library, songs, false)],
      ...keepMenu(songs),
    ]);
  };

  // Where an item is in the library (the logs): a song, its path; a group, the folder its songs share (with several
  // libraries on the server, the library's name first)
  const where = (node: Node) => {
    if (library.kind === 'local' || library.kind === 'saved') {
      return '';
    }
    const path = node.track
      ? node.track.rel
      : commonFolder(node.tracks.map(t => t.rel));
    return path ? ` — ${path}` : '';
  };

  const press = (row: Row) => {
    const node = row.node;
    ui(
      node.children ? (row.open ? 'close' : 'open') : 'play song',
      node.name.trim() + where(node),
    );
    if (node.children) {
      flip(row.id);
    } else if (node.track) {
      playTracks(library, node.tracks, node.tracks.indexOf(node.track));
    }
  };

  const playAll = (shuffled: boolean) => {
    ui(
      shuffled ? 'shuffle all' : 'play all',
      filtering ? 'filtered' : 'library',
    );
    const tracks = rows.length ? roots.flatMap(n => n.tracks) : shown;
    playTracks(
      library,
      tracks,
      shuffled ? Math.floor(Math.random() * tracks.length) : 0,
      shuffled || isShuffle(),
    );
  };

  const renderItem = ({ item: row, index }: { item: Row; index: number }) => {
    const item = row.node;
    const disabled = !!item.track && !playable(item.track);
    const playing = !!item.track && item.track.rel === playingRel;
    const lit = row.id === flash;
    return (
      <Pressable
        onPress={() => !disabled && press(row)}
        onLongPress={() => !disabled && menu(item)}
        style={({ pressed }) => [
          styles.row,
          {
            paddingVertical: 11 * zoom,
            backgroundColor:
              pressed || lit ? p.highlight : index % 2 ? p.alternate : p.base,
            borderBottomColor: p.line,
          },
        ]}
      >
        <View style={{ width: row.depth * 18 * zoom }} />
        {item.children ? (
          <View
            style={{
              transform: [{ rotate: row.open ? '90deg' : '0deg' }],
              marginRight: 6,
            }}
          >
            <Icon name="chevron" size={14 * zoom} color={p.dim} />
          </View>
        ) : (
          <View style={{ width: 20 * zoom }} />
        )}
        <Text
          numberOfLines={1}
          style={[
            styles.name,
            {
              fontSize: 15 * zoom,
              color: disabled
                ? p.placeholder
                : lit
                ? p.highlightedText
                : playing
                ? p.accent
                : p.text,
              fontWeight:
                playing || (row.depth === 0 && item.children) ? '600' : '400',
            },
          ]}
        >
          {item.name}
        </Text>
        <Dots colors={item.colors} />
        {/* saved on the phone: all of it (a full mark) or some (an outline) */}
        {library.kind !== 'local' &&
          library.kind !== 'saved' &&
          savedMark(item) > 0 && (
            <View style={styles.savedMark}>
              <Icon
                name="saved"
                size={13}
                color={savedMark(item) === 2 ? p.accent : p.dim}
              />
            </View>
          )}
        <Text style={[styles.detail, { color: p.dim, fontSize: 13 * zoom }]}>
          {item.detail}
        </Text>
        {item.children ? (
          <>
            {/* an artist, an album, a year, a folder: played at once (its name opens it in place) */}
            <Pressable
              accessibilityLabel={`Play ${item.name}`}
              hitSlop={8}
              onPress={() => {
                ui('play group', item.name.trim() + where(item));
                playTracks(library, item.tracks, 0);
              }}
              style={({ pressed }) => [
                styles.groupPlay,
                {
                  opacity: pressed ? 0.5 : 1,
                  borderColor: p.line,
                  width: 30 * zoom,
                  height: 30 * zoom,
                  borderRadius: 15 * zoom,
                },
              ]}
            >
              <Icon name="play" size={14 * zoom} color={p.text} />
            </Pressable>
          </>
        ) : null}
      </Pressable>
    );
  };

  // the list's text size: A− | A+, one control, as the lyrics' were
  const sizes = (
    <View
      style={[
        styles.foot,
        beside ? styles.footBeside : { borderTopColor: p.line },
      ]}
    >
      <View
        style={[
          styles.sizes,
          { backgroundColor: p.button, borderColor: p.line },
        ]}
      >
        {(
          [
            ['A−', -1, zoom <= SIZES[0]],
            ['A+', 1, zoom >= SIZES[SIZES.length - 1]],
          ] as [string, number, boolean][]
        ).map(([label, step, end], i) => (
          <Pressable
            key={label}
            hitSlop={4}
            disabled={end}
            accessibilityLabel={step > 0 ? 'Bigger text' : 'Smaller text'}
            onPress={() => resize(step)}
            style={({ pressed }) => [
              styles.size,
              i > 0 && {
                borderLeftWidth: StyleSheet.hairlineWidth,
                borderLeftColor: p.line,
              },
              pressed && { backgroundColor: p.highlight },
            ]}
          >
            <Text
              style={{
                color: end ? p.placeholder : p.text,
                fontSize: 13,
                fontWeight: '700',
              }}
            >
              {label}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );

  // what is over the list, in landscape in a column of its own at its left (scrolled when it does not fit)
  return (
    <View
      style={[
        styles.flex,
        beside && styles.beside,
        { backgroundColor: p.window },
      ]}
    >
      <ScrollView
        style={[
          styles.controls,
          beside && [styles.controlsBeside, { borderRightColor: p.line }],
        ]}
        scrollEnabled={beside}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.top}>
          <Segmented
            items={MODES}
            value={mode}
            onChange={chooseMode}
            style={{ flex: 1 }}
          />
        </View>
        <View style={[styles.filterRow, beside && styles.filterWrap]}>
          <View
            style={[
              styles.filter,
              beside && styles.filterBeside,
              { backgroundColor: p.base, borderColor: p.line },
            ]}
          >
            <Icon name="search" size={16} color={p.placeholder} />
            <TextInput
              value={text}
              onChangeText={setText}
              onEndEditing={() => ui('filter', text)}
              placeholder="Filter"
              placeholderTextColor={p.placeholder}
              autoCorrect={false}
              autoCapitalize="none"
              clearButtonMode="while-editing"
              style={[styles.input, { color: p.text }]}
            />
          </View>
          <Pressable
            onPress={() => {
              ui('genres', showGenres ? 'closed' : 'open');
              setShowGenres(!showGenres);
            }}
            style={[
              styles.genresButton,
              { backgroundColor: genres.size ? p.highlight : p.button },
            ]}
          >
            <Text
              style={{
                color: genres.size ? p.highlightedText : p.text,
                fontSize: 13,
              }}
            >
              {genres.size ? `Genres (${genres.size})` : 'Genres'}
            </Text>
          </Pressable>
          {(hasMemos || memosOnly) && (
            <Pressable
              onPress={() => {
                ui('memos filter', memosOnly ? 'off' : 'on');
                setMemosOnly(!memosOnly);
              }}
              style={[
                styles.genresButton,
                { backgroundColor: memosOnly ? p.highlight : p.button },
              ]}
              accessibilityRole="button"
              accessibilityState={{ selected: memosOnly }}
            >
              <Text
                style={{
                  color: memosOnly ? p.highlightedText : p.text,
                  fontSize: 13,
                }}
              >
                Memos
              </Text>
            </Pressable>
          )}
          {compiled.size > 0 && (
            <Pressable
              onPress={() =>
                showActions(
                  'Compilations',
                  SHOWN.map(([s, label]) => ({
                    text: label,
                    checked: s === compilations,
                    onPress: () => chooseCompilations(s),
                  })),
                )
              }
              style={[
                styles.genresButton,
                {
                  backgroundColor: comps !== 'grouped' ? p.highlight : p.button,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Compilations"
            >
              <Icon
                name="disc"
                size={17}
                color={comps !== 'grouped' ? p.highlightedText : p.text}
              />
            </Pressable>
          )}
        </View>
        {showGenres && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.chipsRow}
            contentContainerStyle={styles.chips}
          >
            {genres.size > 0 && (
              <Pressable
                onPress={() => {
                  ui('genres', 'all');
                  setGenres(new Set());
                }}
                style={[styles.chip, { borderColor: p.line }]}
              >
                <Text style={{ color: p.dim, fontSize: 13 }}>All</Text>
              </Pressable>
            )}
            {allGenres.map(g => {
              const on = genres.has(g);
              return (
                <Pressable
                  key={g}
                  onPress={() => {
                    ui('genre', g);
                    toggle(genres, g, setGenres);
                  }}
                  onLongPress={() => genreMenu(g)}
                  style={[
                    styles.chip,
                    {
                      borderColor: on ? p.highlight : p.line,
                      backgroundColor: on ? p.highlight : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: on ? p.highlightedText : p.text,
                      fontSize: 13,
                    }}
                  >
                    {g}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        )}
        {/* saving songs to the phone: how far, and a stop */}
        {saving.total > 0 && (
          <View
            style={[
              styles.saving,
              { backgroundColor: p.alternate, borderBottomColor: p.line },
            ]}
          >
            <Text numberOfLines={1} style={[styles.count, { color: p.text }]}>
              Saving {saving.done + 1} / {saving.total} · {saving.title}
            </Text>
            <IconButton
              name="close"
              size={16}
              onPress={stopSaving}
              label="Stop saving"
            />
          </View>
        )}
        {/* the songs shown (all, or those the filter leaves): played, shuffled */}
        <View style={[styles.crumbs, { borderBottomColor: p.line }]}>
          <Text numberOfLines={1} style={[styles.count, { color: p.dim }]}>
            {shown.length} songs{filtering ? ' match' : ''}
          </Text>
          <IconButton
            name="play"
            size={18}
            onPress={() => playAll(false)}
            label="Play all"
          />
          <IconButton
            name="shuffle"
            size={18}
            onPress={() => playAll(true)}
            label="Shuffle all"
          />
        </View>
        {beside && sizes}
      </ScrollView>
      <View style={styles.flex}>
        <FlatList
          ref={list}
          data={rows}
          extraData={zoom}
          onScrollToIndexFailed={info => {
            // not laid out yet (rows of their own heights): near it first, then to it
            list.current?.scrollToOffset({
              offset: info.averageItemLength * info.index,
              animated: false,
            });
            setTimeout(
              () =>
                list.current?.scrollToIndex({
                  index: info.index,
                  viewPosition: 0.2,
                  animated: true,
                }),
              120,
            );
          }}
          keyExtractor={row => row.id}
          renderItem={renderItem}
          keyboardShouldPersistTaps="handled"
          initialNumToRender={30}
          windowSize={11}
          ListEmptyComponent={
            <Text style={[styles.empty, { color: p.dim }]}>
              {library.tracks.length
                ? 'Nothing matches the filter'
                : 'No songs in this library'}
            </Text>
          }
        />
        {!beside && sizes}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  beside: { flexDirection: 'row' },
  controls: { flexGrow: 0, flexShrink: 0 },
  controlsBeside: {
    width: '36%',
    minWidth: 250,
    maxWidth: 360,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  // (the filter on a line of its own, its buttons under it)
  filterWrap: { flexWrap: 'wrap', rowGap: 8, paddingLeft: 2 },
  filterBeside: { flexBasis: '100%', marginLeft: 8 },
  footBeside: { borderTopWidth: 0 },
  top: { flexDirection: 'row', paddingHorizontal: 10, paddingTop: 8 },
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  filter: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 8,
  },
  input: {
    flex: 1,
    paddingVertical: Platform.OS === 'ios' ? 7 : 3,
    paddingHorizontal: 6,
    fontSize: 15,
  },
  genresButton: {
    marginLeft: 8,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  // (one row of pills, their own height: not grown into the list's room, not stretched)
  chipsRow: { flexGrow: 0, flexShrink: 0 },
  chips: { paddingHorizontal: 10, paddingBottom: 8, alignItems: 'center' },
  chip: {
    alignSelf: 'center',
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 10,
    paddingVertical: 4,
    marginRight: 6,
  },
  sizes: {
    flexDirection: 'row',
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  foot: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  size: { paddingHorizontal: 11, paddingVertical: 3 },
  crumbs: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  count: { flex: 1, fontSize: 13, paddingLeft: 8 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  name: { flex: 1, fontSize: 15 },
  savedMark: { marginLeft: 6 },
  saving: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  groupPlay: {
    marginLeft: 10,
    marginRight: 6,
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detail: { fontSize: 13, marginLeft: 8, fontVariant: ['tabular-nums'] },
  empty: { textAlign: 'center', marginTop: 40 },
});
