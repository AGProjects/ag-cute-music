// Portrait: two views stacked over the play bar fixed at the bottom — the cover on top; under it the VU meter
// (its style by the pills over it, or a tap on it) with the lyrics. The play bar's left button: the browser, to
// find a song; its right one: where the music comes from.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Image,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';
import { useNowTrack } from './now';

import { MenuButton } from './AppMenu';
import { AppTitle, LOGO_SIZE } from './CuteMenu';
import { Cover } from './Cover';
import { Icon } from './icons';
import { useLiveLevels, useUnlit } from './levels';
import { useMeter } from './meter';
import { isPodcast } from './episodes';
import { QueuedTrack, libraryOf } from './player';
import { LyricsStrip, useLyrics } from './LyricsStrip';
import { isLocal } from './local';
import { Track, extension, fileInfo, formatFileInfo } from './protocol';
import {
  settings,
  useAmpKnob,
  useDigitalMeters,
  useLyricsLine,
} from './settings';
import { KnobApplet } from './KnobApplet';
import { usePalette } from './theme';
import { Transport } from './Transport';
import { RevealWhat } from './NowPlayingMenu';
import { LevelsInfo, VUMeter, VUStyle, VU_STYLES } from './VUMeter';
import { recordingAt } from './recorder';
import { ui } from './log';

export function useVUStyle(): [VUStyle, (style: VUStyle) => void] {
  const [style, setStyle] = useState<VUStyle>('needles');
  useEffect(() => {
    settings
      .get<VUStyle>('visuals/vu_style', 'needles')
      .then(s => VU_STYLES.some(([k]) => k === s) && setStyle(s));
  }, []);
  return [
    style,
    (value: VUStyle) => {
      ui('vu style', value);
      setStyle(value);
      settings.set('visuals/vu_style', value);
    },
  ];
}

// The views shown, stacked: a tap on the cover or the VU meter (or a swipe sideways: back too) goes to the next
// layout, through all of them: both (either way up), then each alone; with lyrics, the pairs with them and the
// lyrics alone too
type Pane = 'cover' | 'vu' | 'lyrics' | 'knob';
const LAYOUTS: Pane[][] = [['cover', 'vu'], ['vu', 'cover'], ['cover'], ['vu']];
const LYRICS_LAYOUTS: Pane[][] = [
  ['cover', 'vu'],
  ['cover', 'lyrics'],
  ['vu', 'lyrics'],
  ['cover'],
  ['vu'],
  ['lyrics'],
];

// The playing file's codec, sample rate etc. as one line ('' while not known)
function useFileInfo(track: QueuedTrack | undefined): string {
  const [line, setLine] = useState('');
  const library = libraryOf(track);
  const rel = track?.rel;
  useEffect(() => {
    setLine('');
    if (!library || !rel) {
      return;
    }
    let live = true;
    // at least the file's kind (an older LAN library, a file the phone cannot read), the rest when known
    setLine(extension(rel).slice(1).toUpperCase());
    fileInfo(library, rel).then(
      info => live && info && setLine(formatFileInfo(info)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [library, rel]);
  return line;
}

// Where the song playing comes from, by its own URL (a queue restored keeps the one it was queued with): this phone,
// saved on it, or its library on the LAN or through its public address (the tunnel)
function sourceOf(track: QueuedTrack | undefined): string | undefined {
  if (!track) {
    return undefined;
  }
  const library = libraryOf(track);
  const url = typeof track.url === 'string' ? track.url : '';
  const origin = url.match(/^https?:\/\/[^/?#]+/)?.[0];
  if (isPodcast(library)) {
    return origin
      ? `Podcast · ${origin.replace(/^https?:\/\//, '')}`
      : 'Podcast · downloaded';
  }
  if (!origin) {
    if (isLocal(library) && Platform.OS === 'ios') {
      return library!.name; // the Music app, the app's folder, the folder picked
    }
    return isLocal(library) || !library ? 'This phone' : 'Saved on this phone';
  }
  const tunnel = !!library?.public?.includes(origin);
  const where = origin.replace(/^https?:\/\//, '');
  return `${library?.name ? `${library.name} · ` : ''}${
    tunnel ? 'tunnel' : 'Nearby'
  } ${where}`;
}

export function Docked({
  onBrowse,
  active,
  library,
  onReveal,
  browsable,
}: {
  onBrowse: () => void;
  onReveal?: (what: RevealWhat, track: Track) => void;
  browsable?: boolean;
  active: boolean;
  library?: string; // its name: the bar's second line
}) {
  const p = usePalette();
  const track = useNowTrack() as QueuedTrack | undefined;
  const [chosen, setStyle] = useVUStyle();
  const digital = useDigitalMeters();
  const lyricsLine = useLyricsLine();
  const ampKnob = useAmpKnob();
  // a recording of the Recorder's: its digital meters (levels to read), whatever the setting; else the digital ones
  // only when enabled (Settings…)
  const recorded = track ? recordingAt(track.rel) : null;
  const style: VUStyle = recorded
    ? recorded.profile === 'quietest' || recorded.profile === 'nature'
      ? 'spectrum'
      : 'bars'
    : digital
    ? chosen
    : 'needles';
  const [stack, setStack] = useState({ width: 0, height: 0 });
  const lyrics = useLyrics(track);
  const info = useFileInfo(track);
  const hasLyrics = !!(lyrics.timed?.length || lyrics.plain?.length);
  // the layout shown (LAYOUTS, LYRICS_LAYOUTS with lyrics), each list's kept
  const [layout, setLayout] = useState(0);
  const [lyricsLayout, setLyricsLayout] = useState(0);
  useEffect(() => {
    (async () => {
      // (before: dock/pair, dock/swapped, dock/cover: as near as they go)
      const cover = await settings.get('dock/cover', true);
      const swapped = await settings.get('dock/swapped', false);
      const pair = await settings.get('dock/pair', 0);
      setLayout(
        (await settings.get('dock/layout', cover ? (swapped ? 1 : 0) : 3)) %
          LAYOUTS.length,
      );
      setLyricsLayout(
        (await settings.get('dock/lyrics-layout', cover ? pair : 2)) %
          LYRICS_LAYOUTS.length,
      );
    })();
  }, []);
  const layouts = hasLyrics ? LYRICS_LAYOUTS : LAYOUTS;
  const index = hasLyrics ? lyricsLayout : layout;
  const layoutShown = layouts[index % layouts.length];
  // the VU meter alone: the Amp's VOLUME knob under it, the size of the cover (Settings…)
  const shown: Pane[] =
    ampKnob && layoutShown.length === 1 && layoutShown[0] === 'vu'
      ? ['vu', 'knob']
      : layoutShown;
  const turn = (step: number) => {
    const next = (index + step + layouts.length) % layouts.length;
    ui('views', layouts[next].join(' + '));
    if (hasLyrics) {
      setLyricsLayout(next);
      settings.set('dock/lyrics-layout', next);
    } else {
      setLayout(next);
      settings.set('dock/layout', next);
    }
  };
  // a tap on the cover or the VU meter: the next layout (the lyrics: their size)
  const rotate = () => turn(1);
  // a swipe sideways (not a tap, not a scroll): to the next layout or back
  const turnRef = useRef(turn);
  turnRef.current = turn;
  const pan = useMemo(
    () =>
      PanResponder.create({
        // (one finger: two turn the knob)
        onMoveShouldSetPanResponderCapture: (_, g) =>
          g.numberActiveTouches === 1 &&
          Math.abs(g.dx) > 24 &&
          Math.abs(g.dx) > Math.abs(g.dy) * 2,
        onPanResponderRelease: (_, g) => {
          if (Math.abs(g.dx) > 60) {
            turnRef.current(g.dx < 0 ? 1 : -1);
          }
        },
      }),
    [],
  );
  const read = useLiveLevels();
  const unlit = useUnlit(track);
  const meter = useMeter(
    read,
    style === 'spectrum' ? 32 : 0,
    active && stack.width > 0 && shown.includes('vu'),
  );
  const nextStyle = () =>
    setStyle(
      VU_STYLES[
        (VU_STYLES.findIndex(([k]) => k === style) + 1) % VU_STYLES.length
      ][0],
    );

  const width = stack.width;
  const half = Math.max(0, stack.height / shown.length);

  const pane = (which: Pane) => {
    if (which === 'cover') {
      return (
        <View
          key="cover"
          style={[styles.centre, { height: half, paddingTop: 10 }]}
        >
          <Pressable onPress={rotate} accessibilityLabel="Next views">
            <Cover
              library={libraryOf(track)}
              rel={track?.rel}
              size={Math.max(0, Math.min(width, half - 18) * 0.95)}
              artist={track?.source?.artist || track?.artist}
              album={track?.source?.album}
              radius={6}
            />
          </Pressable>
        </View>
      );
    }
    if (which === 'knob') {
      return (
        <View
          key="knob"
          style={[styles.centre, { height: half, paddingTop: 10 }]}
        >
          <KnobApplet
            size={Math.max(0, Math.min(width, half - 18) * 0.95)}
            onPress={rotate}
          />
        </View>
      );
    }
    if (which === 'vu') {
      return (
        <View key="vu" style={{ height: half }}>
          <VUMeter
            style={style}
            width={width}
            height={half}
            meter={meter}
            onPress={rotate}
            unlit={unlit}
            caption={info}
            caption2={sourceOf(track)}
            captionEnd={
              track ? (
                <LevelsInfo track={track} color={p.visualDim} />
              ) : undefined
            }
            captionColor={p.visualDim}
          />
          {/* its style: the next one (the digital meters enabled) */}
          {digital && (
            <Pressable
              accessibilityLabel="Next VU meter style"
              onPress={nextStyle}
              hitSlop={8}
              style={[styles.styleButton, { backgroundColor: p.visualSoft }]}
            >
              <Icon name={style} size={16} color={p.visualDim} />
            </Pressable>
          )}
        </View>
      );
    }
    return (
      <View key="lyrics" style={[styles.centre, { height: half }]}>
        <View style={{ alignSelf: 'stretch' }}>
          <LyricsStrip track={track} found={lyrics} height={half} />
        </View>
      </View>
    );
  };

  return (
    <View style={[styles.column, { backgroundColor: p.visual }]}>
      {/* the top bar: back to the browser (the top level), the app's name, the library under it (as AG
          CutePhotos'), the menu */}
      <View style={styles.bar}>
        <Pressable
          onPress={() => {
            ui('browser', 'back');
            onBrowse();
          }}
          hitSlop={10}
          style={styles.back}
          accessibilityRole="button"
          accessibilityLabel="Back to the library"
        >
          <Icon name="back" size={22} color={p.visualText} />
        </Pressable>
        <Image source={require('./assets/icon.png')} style={styles.logo} />
        <AppTitle
          name="AG CuteMusic"
          library={library}
          color={p.visualText}
          dim={p.visualDim}
        />
        <MenuButton color={p.visualDim} />
      </View>
      <View
        style={styles.flex}
        onLayout={e => setStack(e.nativeEvent.layout)}
        {...pan.panHandlers}
      >
        {width > 0 && shown.map(pane)}
      </View>
      {/* the cover (or the knob) and the VU meter shown, the lyrics not: the line sung, under them (Settings…) */}
      {lyricsLine &&
        hasLyrics &&
        (shown.includes('cover') || shown.includes('knob')) &&
        shown.includes('vu') && (
          <LyricsStrip track={track} found={lyrics} lines={1} before={0} soft />
        )}
      <Transport
        left={['browse', 'Browser', onBrowse]}
        output
        knob={shown.includes('knob')}
        onReveal={onReveal}
        browsable={browsable}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  column: { flex: 1 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 12,
    paddingRight: 4,
    height: 48,
  },
  logo: { width: LOGO_SIZE, height: LOGO_SIZE, marginRight: 10 },
  back: { paddingRight: 10, paddingVertical: 6 },
  flex: { flex: 1 },
  centre: { alignItems: 'center', justifyContent: 'center' },
  styleButton: {
    position: 'absolute',
    top: 6,
    right: 8,
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
