// Portrait: one or two views stacked over the play bar fixed at the bottom: the cover, the VU meter, the lyrics, the
// Amp's volume knob, as chosen in the panel of the top bar's Views button (views.ts, ViewsPanel.tsx). A tap on one of
// two (not the lyrics: their size) shows it alone, another brings both back. The play bar's left button: the browser,
// to find a song; its right one: where the music comes from. Landscape: the same in a row, the views side by side, the
// top bar and the play bar in a column at their right, with a button to the Amplifier (Amp.tsx).

import React, { useEffect, useState } from 'react';
import { Image, Platform, Pressable, StyleSheet, View } from 'react-native';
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
import { settings, useDigitalMeters, useLyricsLine } from './settings';
import { KnobApplet } from './KnobApplet';
import { usePalette } from './theme';
import { IconButton } from './ui';
import { Transport } from './Transport';
import { RevealWhat } from './NowPlayingMenu';
import { LevelsInfo, VUMeter, VUStyle, VU_STYLES, dialsBox } from './VUMeter';
import { recordingAt } from './recorder';
import { ui } from './log';
import { Pane, shownOf, useDials, useLayout } from './views';
import { ViewsPanel } from './ViewsPanel';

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
  landscape = false,
  onAmp,
}: {
  onBrowse: () => void;
  landscape?: boolean;
  onAmp?: () => void; // the Amplifier in place of this view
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
  const [layout, setLayout] = useLayout();
  const [beside, setBeside] = useDials(landscape);
  const [choosing, setChoosing] = useState(false); // the panel, in the play bar's place
  const [alone, setAlone] = useState<Pane | null>(null); // one of the two tapped
  const both = shownOf(layout, hasLyrics);
  const single = alone !== null && both.length > 1 && both.includes(alone);
  const shown: Pane[] = single ? [alone] : both;
  const toggle = (which: Pane) => () => {
    if (both.length > 1) {
      ui('views', single ? both.join(' + ') : `${which} alone`);
      setAlone(single ? null : which);
    }
  };
  const read = useLiveLevels();
  const unlit = useUnlit(track);
  const meter = useMeter(
    read,
    style === 'spectrum' ? 32 : 0,
    active && stack.width > 0 && shown.includes('vu'),
    undefined,
    style === 'needles',
  );
  const nextStyle = () =>
    setStyle(
      VU_STYLES[
        (VU_STYLES.findIndex(([k]) => k === style) + 1) % VU_STYLES.length
      ][0],
    );

  // each view's room: one above the other, in landscape side by side
  const roomW = landscape ? stack.width / shown.length : stack.width;
  const roomH = landscape ? stack.height : stack.height / shown.length;

  const pane = (which: Pane) => {
    if (which === 'cover') {
      return (
        <View
          key="cover"
          style={[
            styles.centre,
            { width: roomW, height: roomH, paddingTop: landscape ? 0 : 10 },
          ]}
        >
          <Pressable
            onPress={toggle('cover')}
            accessibilityLabel={single ? 'Both views' : 'Cover alone'}
          >
            <Cover
              library={libraryOf(track)}
              rel={track?.rel}
              size={Math.max(0, Math.min(roomW, roomH - 18) * 0.95)}
              artist={track?.source?.artist || track?.artist}
              album={track?.source?.album}
              radius={6}
            />
          </Pressable>
        </View>
      );
    }
    if (which === 'knob') {
      // with the needles: its plate as large as their dials (the same box; side by side, too low for a knob: a square
      // of the same area), in landscape level with them. Else the cover's size
      const most = Math.max(0, Math.min(roomW, roomH - 18) * 0.95);
      let plate = { w: most, h: most };
      let under = 0;
      if (style === 'needles' && shown.includes('vu')) {
        const dials = dialsBox(roomW, roomH, track ? 2 : 1, beside);
        const side = Math.min(most, Math.sqrt(Math.max(0, dials.w * dials.h)));
        plate = beside ? { w: side, h: side } : dials;
        under = landscape ? dials.under : 0;
      }
      return (
        <View
          key="knob"
          style={[
            styles.centre,
            {
              width: roomW,
              height: roomH,
              paddingTop: landscape ? 0 : 10,
              paddingBottom: under,
            },
          ]}
        >
          <KnobApplet
            width={plate.w}
            height={plate.h}
            onPress={toggle('knob')}
          />
        </View>
      );
    }
    if (which === 'vu') {
      return (
        <View key="vu" style={{ width: roomW, height: roomH }}>
          <VUMeter
            style={style}
            width={roomW}
            height={roomH}
            meter={meter}
            onPress={toggle('vu')}
            unlit={unlit}
            inertia
            beside={beside}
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
      <View
        key="lyrics"
        style={[styles.centre, { width: roomW, height: roomH }]}
      >
        <View style={{ alignSelf: 'stretch' }}>
          <LyricsStrip track={track} found={lyrics} height={roomH} />
        </View>
      </View>
    );
  };

  // the top bar: back to the browser (the top level), the app's name, the library under it (as AG CutePhotos'), in
  // landscape the Amplifier's button, the menu
  const bar = (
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
      <IconButton
        name="views"
        label="Views"
        on={choosing}
        onPress={() => {
          setAlone(null);
          setChoosing(!choosing);
        }}
        color={p.visualText}
      />
      {onAmp && (
        <IconButton
          name="meter"
          label="Amplifier"
          onPress={onAmp}
          color={p.visualText}
        />
      )}
      <MenuButton color={p.visualDim} />
    </View>
  );
  const views = (
    <>
      <View
        style={[styles.flex, landscape && styles.beside]}
        onLayout={e => setStack(e.nativeEvent.layout)}
      >
        {stack.width > 0 && shown.map(pane)}
      </View>
      {/* the cover (or the knob) and the VU meter shown, the lyrics not: the line sung, under them (Settings…) */}
      {lyricsLine &&
        hasLyrics &&
        (shown.includes('cover') || shown.includes('knob')) &&
        shown.includes('vu') && (
          <LyricsStrip track={track} found={lyrics} lines={1} before={0} soft />
        )}
    </>
  );
  const transport = choosing ? (
    <ViewsPanel
      layout={layout}
      onChange={setLayout}
      onClose={() => setChoosing(false)}
      hasLyrics={hasLyrics}
      landscape={landscape}
      beside={style === 'needles' ? beside : undefined}
      onBeside={setBeside}
    />
  ) : (
    <Transport
      left={['browse', 'Browser', onBrowse]}
      output
      knob={shown.includes('knob')}
      onReveal={onReveal}
      browsable={browsable}
    />
  );
  if (landscape) {
    return (
      <View
        style={[styles.column, styles.beside, { backgroundColor: p.visual }]}
      >
        <View style={styles.flex}>{views}</View>
        <View style={styles.controls}>
          {bar}
          <View style={styles.controlsBody}>{transport}</View>
        </View>
      </View>
    );
  }
  return (
    <View style={[styles.column, { backgroundColor: p.visual }]}>
      {bar}
      {views}
      {transport}
    </View>
  );
}

const styles = StyleSheet.create({
  column: { flex: 1 },
  beside: { flexDirection: 'row' },
  controls: { width: '38%', minWidth: 280, maxWidth: 400 },
  controlsBody: { flex: 1, justifyContent: 'center' },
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
