// Portrait: two views stacked over the play bar fixed at the bottom — the cover on top; under it the VU meter
// (its style by the pills over it, or a tap on it) with the lyrics. The play bar's left button: the browser, to
// find a song; its right one: where the music comes from.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Image, PanResponder, Pressable, StyleSheet, View } from 'react-native';
import { useActiveTrack } from 'react-native-track-player';

import { MenuButton } from './AppMenu';
import { AppTitle, LOGO_SIZE } from './CuteMenu';
import { Cover } from './Cover';
import { Icon } from './icons';
import { useLiveLevels } from './levels';
import { useMeter } from './meter';
import { QueuedTrack, libraryOf } from './player';
import { LyricsStrip, useLyrics } from './LyricsStrip';
import { isLocal } from './local';
import { Track, extension, fileInfo, formatFileInfo } from './protocol';
import { settings, useDigitalMeters, useLyricsLine } from './settings';
import { usePalette } from './theme';
import { Transport } from './Transport';
import { RevealWhat } from './NowPlayingMenu';
import { VUMeter, VUStyle, VU_STYLES } from './VUMeter';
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

// Two views stacked: the cover on top and the VU meter under it; with lyrics, a swipe left or right goes to the
// next pair (cover + lyrics, VU meter + lyrics) (a tap on the cover or the meter too)
type Pane = 'cover' | 'vu' | 'lyrics';
const PAIRS: [Pane, Pane][] = [
  ['cover', 'vu'],
  ['cover', 'lyrics'],
  ['vu', 'lyrics'],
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
  if (!origin) {
    return isLocal(library) || !library ? 'This phone' : 'Saved on this phone';
  }
  const tunnel = !!library?.public?.includes(origin);
  const where = origin.replace(/^https?:\/\//, '');
  return `${library?.name ? `${library.name} · ` : ''}${
    tunnel ? 'tunnel' : 'LAN'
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
  const track = useActiveTrack() as QueuedTrack | undefined;
  const [chosen, setStyle] = useVUStyle();
  const digital = useDigitalMeters();
  const lyricsLine = useLyricsLine();
  const style = digital ? chosen : 'needles'; // the digital ones only when enabled (Settings…)
  const [stack, setStack] = useState({ width: 0, height: 0 });
  const lyrics = useLyrics(track);
  const info = useFileInfo(track);
  const hasLyrics = !!(lyrics.timed?.length || lyrics.plain?.length);
  const [pair, setPair] = useState(0);
  useEffect(() => {
    settings.get('dock/pair', 0).then(value => setPair(value % PAIRS.length));
    settings.get('dock/cover', true).then(setCoverShown);
    settings.get('dock/swapped', false).then(setSwapped);
  }, []);
  // the two views upside down (a tap on the cover or the meter when there are no pairs to go through)
  const [swapped, setSwapped] = useState(false);
  // the cover shown or not (the disc at the top left): without it, the VU meter (and the lyrics) alone
  const [coverShown, setCoverShown] = useState(true);
  const showCover = (on: boolean) => {
    ui('cover', on ? 'shown' : 'hidden');
    setCoverShown(on);
    settings.set('dock/cover', on);
  };
  const swiping = hasLyrics && coverShown; // the pairs to swipe through: with the cover only
  const listed: Pane[] = coverShown
    ? hasLyrics
      ? PAIRS[pair]
      : PAIRS[0]
    : hasLyrics
    ? ['vu', 'lyrics']
    : ['vu'];
  const shown = !swiping && swapped ? [...listed].reverse() : listed;
  const turn = (step: number) => {
    const next = (pair + step + PAIRS.length) % PAIRS.length;
    ui('views', PAIRS[next].join(' + '));
    setPair(next);
    settings.set('dock/pair', next);
  };
  // a tap on the cover or the VU meter: the next pair (as a swipe), else the two views swapped (the lyrics: their size)
  const rotate = () => {
    if (swiping) {
      turn(1);
    } else if (shown.length > 1) {
      ui('views', [...shown].reverse().join(' + '));
      setSwapped(!swapped);
      settings.set('dock/swapped', !swapped);
    }
  };
  // a swipe sideways (not a tap, not a scroll): to the next pair or back
  const turnRef = useRef(turn);
  turnRef.current = turn;
  const swipes = useRef(swiping);
  swipes.current = swiping;
  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_, g) =>
          swipes.current &&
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
    if (which === 'vu') {
      return (
        <View key="vu" style={{ height: half }}>
          <VUMeter
            style={style}
            width={width}
            height={half}
            meter={meter}
            onPress={rotate}
            caption={info}
            caption2={sourceOf(track)}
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
      {/* the top bar: the app's name, the library under it (as AG CutePhotos'), the menu */}
      <View style={styles.bar}>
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
        {width > 0 && (
          <>
            {shown.map(pane)}
            {/* the cover hidden: its button to show it again, at the top left (shown: inside the cover) */}
            {!coverShown && (
              <Pressable
                accessibilityLabel="Show the cover"
                onPress={() => showCover(true)}
                hitSlop={8}
                style={[styles.coverButton, { backgroundColor: p.visualSoft }]}
              >
                <Icon name="disc" size={16} color={p.visualDim} />
              </Pressable>
            )}
          </>
        )}
      </View>
      {/* the cover and the VU meter shown, the lyrics not: the line sung, under them (Settings…) */}
      {lyricsLine &&
        hasLyrics &&
        shown.includes('cover') &&
        shown.includes('vu') && (
          <LyricsStrip track={track} found={lyrics} lines={1} before={0} soft />
        )}
      <Transport
        left={['browse', 'Browser', onBrowse]}
        output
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
  coverButton: {
    position: 'absolute',
    top: 6,
    left: 8,
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
