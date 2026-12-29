// The VU meter (visuals.VUMeter) in its styles: Bars, Needles, LEDs, Spectrum; its style chosen by the pills over
// it (the dock's) or a tap on it.

import React, { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Svg, {
  Defs,
  G,
  Line,
  LinearGradient,
  Rect,
  Stop,
  Text as SvgText,
} from 'react-native-svg';

import { AnalogMeter, LampsOff } from './AnalogFaces';
import { useFollowed } from './follow';
import { FLOOR, retryLevels, useLevelsInfo } from './levels';
import { ui } from './log';
import { useNowPlaying } from './now';
import type { QueuedTrack } from './player';
import { DB_HIGH, DB_LOW, MeterState } from './meter';
import { INERTIA_HEIGHT, NeedleInertia } from './NeedleInertia';
import { useSonos } from './sonos';
import { usePalette } from './theme';

export type VUStyle = 'bars' | 'needles' | 'leds' | 'spectrum';
export const VU_STYLES: [VUStyle, string][] = [
  ['bars', 'Bars'],
  ['needles', 'Needles'],
  ['leds', 'LEDs'],
  ['spectrum', 'Spectrum'],
];

const ratio = (db: number, floor = FLOOR) =>
  (Math.min(0, Math.max(floor, db)) - floor) / -floor;
// the bars' scale: its marks, a wide meter's and a narrow one's, down to floor
const marks = (floor: number, wide: boolean) =>
  floor <= -100
    ? wide
      ? [-100, -80, -60, -40, -30, -20, -10, -3, 0]
      : [-100, -60, -30, -10, 0]
    : wide
    ? [-60, -50, -40, -30, -20, -12, -6, -3, 0]
    : [-60, -40, -20, -6, 0];
const ledColor = (db: number, lit: boolean) => {
  const color =
    db <= -18
      ? [0x5c, 0xdc, 0x9e]
      : db <= -6
      ? [0xff, 0xcc, 0x55]
      : [0xf4, 0x57, 0x4a];
  const [r, g, b] = lit ? color : color.map(c => Math.floor((c * 22) / 100));
  return `rgb(${r},${g},${b})`;
};

// The height a style wants at a width (at most available): the dock's column arranges by it (content_height)
export function vuHeight(style: VUStyle, width: number, available: number) {
  const frame = Math.max(12, width * 0.05);
  const wanted =
    style === 'bars'
      ? 150
      : style === 'needles'
      ? needlesBox(width).h + 2 * frame
      : style === 'spectrum'
      ? Math.min(280, width * 0.35)
      : width * 0.55;
  return Math.max(60, Math.min(available, wanted + 2 * frame));
}

const FACE_ASPECT = 2.6;
const FACE_ASPECT_BESIDE = 1.7; // taller, the two sharing the width
// The two faces one above the other, or side by side (beside), as chosen in the song screen's panel (views.ts useDials)
function needlesBox(width: number, height?: number, beside = false) {
  const margin = beside ? 12 : Math.max(12, width * 0.08);
  const aspect = beside
    ? (2 * FACE_ASPECT_BESIDE) / 0.97
    : (FACE_ASPECT / 2) * 0.97;
  let w = width - 2 * margin;
  if (height !== undefined) {
    w = Math.min(w, (height - 2 * margin) * aspect);
  }
  return { w, h: w / aspect, stacked: !beside };
}

// The dials' size in a meter this large with its slider and captions (lines), and the room those take under them: for
// what is shown as large as they are (Docked.tsx: the knob's plate)
export function dialsBox(
  width: number,
  height: number,
  captions: number,
  beside: boolean,
) {
  const under = captions * CAPTION + INERTIA_HEIGHT;
  const { w, h } = needlesBox(width, height - under, beside);
  return { w, h, under };
}

function Bars({
  width,
  height,
  m,
  compact,
  floor,
}: {
  width: number;
  height: number;
  m: MeterState;
  compact: boolean;
  floor: number;
}) {
  const p = usePalette();
  const margin = 30;
  const bar = Math.max(8, Math.min(90, (height - 44) / 2.8));
  const total = bar * 2.8;
  const top = (height - total - 18) / 2;
  const w = width - margin - 12;
  return (
    <Svg width={width} height={height}>
      <Defs>
        <LinearGradient
          id="levels"
          x1={margin}
          y1="0"
          x2={margin + w}
          y2="0"
          gradientUnits="userSpaceOnUse"
        >
          {[
            [floor, '#2e8f6c'],
            [-18, '#8fe3c0'],
            [-9, '#ffcf7a'],
            [-3, '#e2683c'],
            [0, '#ff3b30'],
          ].map(([db, color]) => (
            <Stop
              key={db}
              offset={String(ratio(db as number, floor))}
              stopColor={color as string}
            />
          ))}
        </LinearGradient>
      </Defs>
      {[0, 1].map(c => {
        const y = top + c * bar * 1.8;
        const segments = 30;
        const step = w / segments;
        const lit = ratio(m.rms[c], floor) * segments;
        const peak =
          m.peaks[c] > floor
            ? Math.floor(ratio(m.peaks[c], floor) * segments - 0.001)
            : -1;
        return (
          <G key={c}>
            <Rect
              x={margin}
              y={y}
              width={w}
              height={bar}
              rx={4}
              fill={p.visualTrack}
            />
            {compact
              ? Array.from({ length: segments }, (_, i) => (
                  <Rect
                    key={i}
                    x={margin + i * step + 1}
                    y={y + 1}
                    width={step - 2}
                    height={bar - 2}
                    fill={ledColor(
                      floor + ((i + 1) * -floor) / segments,
                      i < lit || i === peak,
                    )}
                  />
                ))
              : [
                  <Rect
                    key="l"
                    x={margin}
                    y={y}
                    width={w * ratio(m.rms[c], floor)}
                    height={bar}
                    rx={4}
                    fill="url(#levels)"
                  />,
                  m.peaks[c] > floor && (
                    <Rect
                      key="p"
                      x={margin + w * ratio(m.peaks[c], floor) - 2}
                      y={y}
                      width={3}
                      height={bar}
                      fill={p.visualText}
                    />
                  ),
                ]}
            <SvgText
              x={margin - 14}
              y={y + bar / 2 + 4}
              fontSize={11}
              fill={p.visualDim}
              textAnchor="middle"
            >
              {c ? 'R' : 'L'}
            </SvgText>
          </G>
        );
      })}
      {marks(floor, width > 300).map(db => {
        const x = margin + w * ratio(db, floor);
        return (
          <G key={db}>
            <Line
              x1={x}
              y1={top - 6}
              x2={x}
              y2={top - 2}
              stroke={p.visualDim}
            />
            <SvgText
              x={x}
              y={top + total + 12}
              fontSize={10}
              fill={p.visualDim}
              textAnchor="middle"
            >
              {db}
            </SvgText>
          </G>
        );
      })}
    </Svg>
  );
}

function Leds({
  width,
  height,
  m,
}: {
  width: number;
  height: number;
  m: MeterState;
}) {
  const p = usePalette();
  const segments = 30;
  const margin = 10;
  const h = height - 2 * margin - 18;
  const step = h / segments;
  const w = Math.min(90, width / 6);
  const centre = width / 2;
  const scale: number[] = [];
  let last: number | null = null;
  for (const db of [0, -6, -12, -18, -30, -40, -50, -60]) {
    const y = margin + h - ratio(db) * h;
    if (last === null || y - last >= 12) {
      scale.push(db);
      last = y;
    }
  }
  return (
    <Svg width={width} height={height}>
      {[0, 1].map(c => {
        const left = centre + (c === 0 ? -w - 30 : 30);
        const lit = ratio(m.rms[c]) * segments;
        const peak =
          m.peaks[c] > FLOOR
            ? Math.floor(ratio(m.peaks[c]) * segments - 0.001)
            : -1;
        return (
          <G key={c}>
            {Array.from({ length: segments }, (_, i) => (
              <Rect
                key={i}
                x={left}
                y={margin + h - (i + 1) * step + 1.5}
                width={w}
                height={Math.max(1, step - 3)}
                fill={ledColor(
                  FLOOR + ((i + 1) * -FLOOR) / segments,
                  i < lit || i === peak,
                )}
              />
            ))}
            <SvgText
              x={left + w / 2}
              y={margin + h + 14}
              fontSize={11}
              fill={p.visualDim}
              textAnchor="middle"
            >
              {c ? 'R' : 'L'}
            </SvgText>
          </G>
        );
      })}
      {scale.map(db => (
        <SvgText
          key={db}
          x={centre}
          y={margin + h - ratio(db) * h + 4}
          fontSize={10}
          fill={p.visualDim}
          textAnchor="middle"
        >
          {db}
        </SvgText>
      ))}
    </Svg>
  );
}

function Spectrum({
  width,
  height,
  m,
}: {
  width: number;
  height: number;
  m: MeterState;
}) {
  const p = usePalette();
  const count = m.bars.length;
  const labels = height >= 100;
  const top = 6;
  const bottom = height - (labels ? 16 : 6);
  const step = (width - 8) / Math.max(1, count);
  const gap = Math.max(1, step * 0.2);
  const y = (db: number) =>
    bottom -
    ((Math.max(DB_LOW, Math.min(DB_HIGH, db)) - DB_LOW) / (DB_HIGH - DB_LOW)) *
      (bottom - top);
  const freqs: [number, string][] = [
    [100, '100'],
    [1000, '1k'],
    [10000, '10k'],
  ];
  const lo = Math.log2(30);
  const hi = Math.log2(16000);
  return (
    <Svg width={width} height={height}>
      <Defs>
        <LinearGradient
          id="spectrum"
          x1="0"
          y1={bottom}
          x2="0"
          y2={top}
          gradientUnits="userSpaceOnUse"
        >
          <Stop offset="0" stopColor="#2e8f6c" />
          <Stop offset="0.55" stopColor="#5cdc9e" />
          <Stop offset="0.8" stopColor="#ffcc55" />
          <Stop offset="1" stopColor="#f4574a" />
        </LinearGradient>
      </Defs>
      {m.bars.map((db, i) => {
        const x = 4 + i * step;
        return (
          <G key={i}>
            <Rect
              x={x}
              y={top}
              width={step - gap}
              height={bottom - top}
              fill={p.visualTrack}
            />
            <Rect
              x={x}
              y={y(db)}
              width={step - gap}
              height={bottom - y(db)}
              fill="url(#spectrum)"
            />
            {m.barPeaks[i] > DB_LOW && (
              <Rect
                x={x}
                y={y(m.barPeaks[i]) - 1}
                width={step - gap}
                height={2}
                fill={p.visualText}
              />
            )}
          </G>
        );
      })}
      {labels &&
        freqs.map(([f, label]) => (
          <SvgText
            key={f}
            x={4 + ((Math.log2(f) - lo) / (hi - lo)) * (width - 8)}
            y={height - 3}
            fontSize={10}
            fill={p.visualDim}
            textAnchor="middle"
          >
            {label}
          </SvgText>
        ))}
    </Svg>
  );
}

export function VUMeter({
  style,
  width,
  height,
  meter,
  onPress,
  compact = false,
  caption,
  caption2,
  captionEnd,
  captionColor,
  floor = FLOOR,
  unlit = false,
  inertia = false,
  beside = false,
}: {
  style: VUStyle;
  width: number;
  height: number;
  meter: MeterState;
  onPress?: () => void;
  compact?: boolean; // the amplifier's window: bars as a row of LEDs
  caption?: string; // a discreet line right under the meters (the file's codec, sample rate...)
  caption2?: string; // a second one under it (where the song comes from)
  captionEnd?: React.ReactNode; // on the second one's line, at the meters' right edge (LevelsInfo)
  captionColor?: string;
  floor?: number; // the bars' lowest level (dB): the music's FLOOR, the Recorder's lower
  unlit?: boolean; // no levels to show (levels.ts useUnlit): dark
  inertia?: boolean; // the needles' slider (NeedleInertia.tsx) right under them, over the caption
  beside?: boolean; // the needles' two faces side by side, not one above the other
}) {
  const frame = compact ? 0 : Math.max(10, width * 0.04);
  const captions =
    (caption !== undefined ? 1 : 0) + (caption2 || captionEnd ? 1 : 0);
  const slider = inertia && style === 'needles';
  // the captions' lines and the slider's, taken from the meters
  const room = captions * CAPTION + (slider ? INERTIA_HEIGHT : 0);
  const w = width - 2 * frame;
  const h = height - 2 * frame - room;
  // the meters' own width: the line's end at their right edge
  const meters =
    style === 'needles'
      ? needlesBox(width, height - room, beside).w
      : Math.max(0, w);
  const line = captions ? (
    <>
      {caption !== undefined && (
        <Text
          numberOfLines={1}
          style={[styles.caption, { color: captionColor, width }]}
        >
          {caption}
        </Text>
      )}
      {(!!caption2 || !!captionEnd) && (
        <View style={[styles.captionRow, { width: meters }]}>
          <Text
            numberOfLines={1}
            ellipsizeMode="middle"
            style={[
              styles.caption,
              styles.captionText,
              { color: captionColor },
            ]}
          >
            {caption2}
          </Text>
          {!!captionEnd && <View style={styles.captionEnd}>{captionEnd}</View>}
        </View>
      )}
    </>
  ) : null;
  let content: React.ReactNode = null;
  if (w > 20 && h > 20) {
    if (style === 'needles') {
      const box = needlesBox(width, height - room, beside);
      content = (
        <View style={styles.centre}>
          <AnalogMeter
            width={box.w}
            height={box.h}
            stacked={box.stacked}
            needles={meter.needles}
            lit={meter.peakLit}
            unlit={unlit}
          />
          {slider && <NeedleInertia width={box.w} />}
          {line}
        </View>
      );
    } else if (style === 'leds') {
      content = <Leds width={w} height={h} m={meter} />;
    } else if (style === 'spectrum') {
      content = <Spectrum width={w} height={h} m={meter} />;
    } else {
      content = (
        <Bars width={w} height={h} m={meter} compact={compact} floor={floor} />
      );
    }
    if (style !== 'needles') {
      content = (
        <View>
          {content}
          <LampsOff on={unlit} />
        </View>
      );
    }
    if (style !== 'needles' && line) {
      content = (
        <View style={styles.column}>
          {content}
          <View style={{ marginHorizontal: -frame }}>{line}</View>
        </View>
      );
    }
  }
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      style={{ width, height, padding: style === 'needles' ? 0 : frame }}
    >
      {content}
    </Pressable>
  );
}

const clock = (s: number) =>
  `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// The meters' "i", after the line under them (where the song comes from): a red circle while a song plays and they
// have no levels to show. A tap: where the levels come from, or where they were looked for and why not (levels.ts)
export function LevelsInfo({
  track,
  color,
  size = 13,
}: {
  track?: QueuedTrack;
  color?: string;
  size?: number;
}) {
  const p = usePalette();
  const { playing } = useNowPlaying();
  const follow = useFollowed();
  const sonos = useSonos();
  const { search, dead } = useLevelsInfo(track);
  const [open, setOpen] = useState(false);
  if (!track) {
    return null;
  }
  const close = () => setOpen(false);
  const red = dead && !!playing;
  const works = !!search?.found && !search.ended;
  const button = (text: string, onPress: () => void) => (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.infoButton,
        { backgroundColor: p.highlight, opacity: pressed ? 0.6 : 1 },
      ]}
    >
      <Text style={[styles.infoButtonText, { color: p.text }]}>{text}</Text>
    </Pressable>
  );
  const where = follow
    ? follow.player.name
    : sonos.room
    ? `Sonos ${sonos.room}`
    : 'this phone';
  const title = search?.ended
    ? 'The levels are too short'
    : works
    ? 'The VU meter works'
    : search?.moving
    ? 'Working out the levels…'
    : search?.done
    ? 'No levels for the VU meter'
    : 'Looking for the levels…';
  const lines: string[] = [];
  if (search?.ended) {
    lines.push(search.ended);
  }
  if (search?.found) {
    lines.push(`Levels from: ${search.from}`);
    lines.push(`Found in: ${search.took!.toFixed(1)} s`);
    lines.push(
      `They cover: ${clock(search.length || 0)}${
        track.duration ? ` of ${clock(track.duration)}` : ''
      }`,
    );
  } else if (search?.moving) {
    lines.push(
      search.live
        ? `Live from ${search.live}, as it plays`
        : 'Worked out on this phone while it plays',
    );
  } else if (search?.done) {
    lines.push('Looked for in:', ...search.tried.map(line => `•  ${line}`));
  } else if (search) {
    lines.push(
      `For ${Math.round((Date.now() - search.started) / 1000)} s now. Asking: ${
        search.now || '…'
      }`,
    );
  }
  lines.push(`${playing ? 'Playing' : 'Paused'} on: ${where}`);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          red ? 'Why the VU meter does not move' : 'About the VU meter'
        }
        hitSlop={14}
        onPress={() => {
          ui('levels info', `${track.title}: ${title}`);
          setOpen(true);
        }}
        style={[
          styles.info,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            borderColor: red ? RED : color,
            backgroundColor: red ? RED : 'transparent',
            opacity: red ? 1 : 0.7,
          },
        ]}
      >
        <Text
          allowFontScaling={false}
          style={{
            color: red ? '#ffffff' : color,
            fontSize: size * 0.7,
            lineHeight: size * 0.9,
            includeFontPadding: false,
            textAlign: 'center',
            fontWeight: '700',
          }}
        >
          i
        </Text>
      </Pressable>
      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={close}
        statusBarTranslucent
        supportedOrientations={['portrait', 'landscape']}
      >
        <View style={styles.infoBack}>
          <Pressable style={StyleSheet.absoluteFill} onPress={close} />
          <View
            style={[
              styles.infoPanel,
              { backgroundColor: p.base, borderColor: p.line },
            ]}
          >
            <Text style={[styles.infoTitle, { color: p.text }]}>{title}</Text>
            <Text style={[styles.infoSong, { color: p.dim }]}>
              {track.title}
            </Text>
            <ScrollView style={styles.infoList}>
              <Text selectable style={[styles.infoText, { color: p.text }]}>
                {lines.join('\n')}
              </Text>
            </ScrollView>
            <View style={styles.infoButtons}>
              {dead &&
                button('Try again', () => {
                  ui('levels: try again', track.title);
                  retryLevels(track);
                  close();
                })}
              {button('Close', close)}
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

const RED = '#e0312b';
const CAPTION = 16;

const styles = StyleSheet.create({
  centre: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  column: { flex: 1 },
  captionRow: { height: CAPTION, alignSelf: 'center' },
  // (the text centred under the meters, clear of the line's end)
  captionText: {
    paddingHorizontal: 22,
    includeFontPadding: false,
    textAlignVertical: 'center',
  },
  captionEnd: {
    position: 'absolute',
    right: 0,
    top: 0,
    bottom: 0,
    justifyContent: 'center',
  },
  info: {
    borderWidth: 1,
    marginLeft: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  infoBack: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  infoPanel: {
    width: '100%',
    maxWidth: 460,
    maxHeight: '85%',
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
  },
  infoTitle: { fontSize: 18, fontWeight: '700' },
  infoSong: { fontSize: 14, marginTop: 3, marginBottom: 12 },
  infoList: { flexGrow: 0, flexShrink: 1 },
  infoText: { fontSize: 14, lineHeight: 21 },
  infoButtons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 16,
  },
  infoButton: {
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 9,
    marginLeft: 10,
  },
  infoButtonText: { fontSize: 15, fontWeight: '600' },
  caption: {
    height: CAPTION,
    fontSize: 10,
    lineHeight: CAPTION,
    textAlign: 'center',
    opacity: 0.7,
    fontVariant: ['tabular-nums'],
    paddingHorizontal: 12,
  },
});
