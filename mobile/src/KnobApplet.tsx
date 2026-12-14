// Portrait: the Amplifier's VOLUME knob (Amp.tsx) on a square plate of its own, the size of the cover, under the VU
// meter when that is shown alone (Settings…: Show amp volume knob). Turned as a real knob: two fingers on it, rotated
// clockwise to turn it up, or one-handed: one finger (the thumb) slid along its rim as on a real one, clockwise to
// turn it up: on its left up, on its right down, above it to the right (under it, as on the side it is on; the
// plate's size the knob's whole sweep); MUTE in its corner. A tap (one finger, not moved) goes to the next views, as on the cover and
// the VU meter; no swipe to other views on it. A tick felt at each notch (NOTCHES over the sweep), a firmer one at
// its ends (haptics.ts).

import React, { useCallback, useMemo, useRef } from 'react';
import {
  GestureResponderEvent,
  PanResponder,
  StyleSheet,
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

import { KNOB_SWEEP, Knob, Mute, PLATES } from './Amp';
import { haptics } from './haptics';
import { ui } from './log';
import { usePalette } from './theme';
import { useVolume } from './volume';

// the knob's ratio (0..1 of its sweep) to the volume: 10 is full volume, 11 (red) past it, as on the Amp
const PER_RATIO = 11 / 10;
// the detents felt over the knob's sweep: 4 between each of its numbers (0..11)
const NOTCHES = 44;
const notchOf = (volume: number) => Math.round((volume / PER_RATIO) * NOTCHES);

// what turns the knob: two fingers, the angle of the line between them (degrees); one, where it is (in the page)
function readingOf(
  e: GestureResponderEvent,
): { fingers: 2; angle: number } | { fingers: 1; x: number; y: number } | null {
  const touches = [...e.nativeEvent.touches].sort(
    (a, b) => Number(a.identifier) - Number(b.identifier),
  );
  if (touches.length >= 2) {
    const [a, b] = touches;
    return {
      fingers: 2,
      angle: (Math.atan2(b.pageY - a.pageY, b.pageX - a.pageX) * 180) / Math.PI,
    };
  }
  if (touches.length === 1) {
    return { fingers: 1, x: touches[0].pageX, y: touches[0].pageY };
  }
  return null;
}

// One finger: the way it slides that turns the knob clockwise, by where it starts from the knob's centre (dx, dy):
// above it, along x (right); elsewhere, beside it along y (left: up, right: down), under it too (a slide sideways
// there makes no sense: its side's)
function slideOf(dx: number, dy: number): { axis: 'x' | 'y'; sign: number } {
  return dy < 0 && -dy > Math.abs(dx)
    ? { axis: 'x', sign: 1 }
    : { axis: 'y', sign: dx > 0 ? 1 : -1 };
}

export function KnobApplet({
  size,
  onPress,
}: {
  size: number;
  onPress?: () => void;
}) {
  const p = usePalette();
  const colors = p.dark ? PLATES.dark : PLATES.aluminium;
  const { volume, muted, turn, mute } = useVolume(); // (volume.ts: wherever the music plays)
  const S = size;
  const knob = { x: S / 2, y: S * 0.47, r: S * 0.25 };

  // two fingers: the angle of the line between them, its change since the last move turning the knob by as much;
  // one finger, once moved past a tap: slid clockwise along the rim from where it started (slideOf), the plate's size
  // the whole sweep (stopped at its ends, as a real one: turned back, it moves at once). A change in the fingers
  // starts again from where it is.
  const sizeRef = useRef(S);
  sizeRef.current = S;
  const plate = useRef<any>(null); // (the View's host view: measure)
  const knobRef = useRef(knob);
  knobRef.current = knob;
  const centre = useRef<{ x: number; y: number } | null>(null); // the knob's, in the page
  const locate = useCallback(() => {
    plate.current?.measure(
      (
        _x: number,
        _y: number,
        _w: number,
        _h: number,
        pageX: number,
        pageY: number,
      ) => {
        centre.current = {
          x: pageX + knobRef.current.x,
          y: pageY + knobRef.current.y,
        };
      },
    );
  }, []);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const turnRef = useRef(turn);
  turnRef.current = turn;
  const pressRef = useRef(onPress);
  pressRef.current = onPress;
  const gesture = useRef({
    value: 0,
    last: null as number | null,
    fingers: 0,
    slide: { axis: 'y', sign: -1 } as { axis: 'x' | 'y'; sign: number },
    rotating: false,
    moved: false,
  });
  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, g) => g.numberActiveTouches >= 2,
        onPanResponderGrant: () => {
          gesture.current = {
            value: volumeRef.current,
            last: null,
            fingers: 0,
            slide: { axis: 'y', sign: -1 },
            rotating: false,
            moved: false,
          };
          locate(); // (scrolled or laid out again since: where the knob is now)
        },
        onPanResponderMove: (e, g) => {
          const s = gesture.current;
          if (Math.abs(g.dx) > 8 || Math.abs(g.dy) > 8) {
            s.moved = true;
          }
          const reading = readingOf(e);
          // one finger turns only once it is not a tap
          if (reading === null || (reading.fingers === 1 && !s.moved)) {
            s.last = null;
            return;
          }
          s.moved = true;
          if (reading.fingers !== s.fingers) {
            s.fingers = reading.fingers; // one finger to two or back: from where it is
            s.last = null;
          }
          if (s.last === null && reading.fingers === 1) {
            // (where the thumb started, kept while it moves: unknown, the left side's)
            const c = centre.current;
            s.slide = c
              ? slideOf(g.x0 - c.x, g.y0 - c.y)
              : { axis: 'y', sign: -1 };
          }
          const at =
            reading.fingers === 2
              ? reading.angle
              : s.slide.axis === 'x'
              ? reading.x
              : reading.y;
          if (s.last === null) {
            if (!s.rotating) {
              s.value = volumeRef.current;
              haptics.prepare();
            }
            s.rotating = true;
            s.last = at;
            return;
          }
          let ratio; // of the knob's sweep
          if (s.fingers === 2) {
            let d = at - s.last;
            if (d > 180) {
              d -= 360;
            } else if (d < -180) {
              d += 360;
            }
            ratio = d / (2 * KNOB_SWEEP);
          } else {
            ratio = (s.slide.sign * (at - s.last)) / sizeRef.current;
          }
          s.last = at;
          const value = Math.max(0, Math.min(1, s.value + ratio * PER_RATIO));
          if (value !== s.value) {
            const was = s.value;
            s.value = value;
            turnRef.current(value);
            if ((value === 0 || value === 1) && value !== was) {
              haptics.stop(); // an end reached
            } else if (notchOf(value) !== notchOf(was)) {
              haptics.tick();
            }
          }
        },
        onPanResponderRelease: () => {
          const s = gesture.current;
          if (s.rotating) {
            ui('volume knob', `${Math.round(s.value * 100)}%`);
          } else if (!s.moved) {
            pressRef.current?.();
          }
        },
        // kept: the stack's swipe sideways never works on the knob (one finger or two)
        onPanResponderTerminationRequest: () => false,
      }),
    [locate],
  );

  // the plate: brushed as the Amp's
  const grain = useMemo(() => {
    const lines = [];
    let seed = 7;
    const random = () =>
      ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    for (let y = 0; y < S; y += 0.8 + random() * 1.2) {
      const light = random() < 0.5;
      const alpha =
        (light ? colors.grain[0] : colors.grain[1]) * (0.25 + random() * 0.75);
      lines.push(
        <Line
          key={y}
          x1={0}
          y1={y}
          x2={S}
          y2={y}
          stroke={light ? '#ffffff' : '#000000'}
          strokeOpacity={alpha / 255}
          strokeWidth={0.7}
        />,
      );
    }
    return lines;
  }, [S, colors]);

  const at = (ratio: number, r: number) => {
    const a = ((-KNOB_SWEEP + 2 * KNOB_SWEEP * ratio - 90) * Math.PI) / 180;
    return { x: knob.x + r * Math.cos(a), y: knob.y + r * Math.sin(a) };
  };
  const ticks = Array.from({ length: 12 }, (_, i) => {
    const ratio = i / 11;
    const long = [0, 5, 10, 11].includes(i);
    const a = at(ratio, knob.r * 1.18);
    const b = at(ratio, knob.r * (long ? 1.34 : 1.27));
    return (
      <Line
        key={i}
        x1={a.x}
        y1={a.y}
        x2={b.x}
        y2={b.y}
        stroke={i === 11 ? colors.red : colors.ink}
        strokeWidth={Math.max(1.3, S * 0.006)}
      />
    );
  });
  const label = (ratio: number, text: string, color: string) => {
    const at_ = at(ratio, knob.r * 1.62);
    return (
      <SvgText
        key={text}
        x={at_.x}
        y={at_.y + S * 0.02}
        fontSize={S * 0.055}
        fontWeight="bold"
        fill={color}
        textAnchor="middle"
      >
        {text}
      </SvgText>
    );
  };
  const muteAt = { x: S * 0.87, y: S * 0.11, size: S * 0.07 };

  if (S < 40) {
    return null;
  }
  return (
    <View
      ref={plate}
      onLayout={locate}
      {...pan.panHandlers}
      style={{ width: S, height: S }}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Volume"
      accessibilityValue={{ min: 0, max: 100, now: Math.round(volume * 100) }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={e =>
        turn(volume + (e.nativeEvent.actionName === 'increment' ? 0.05 : -0.05))
      }
    >
      <Svg width={S} height={S} style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient
            id="knobplate"
            x1="0"
            y1="0"
            x2="0"
            y2={S}
            gradientUnits="userSpaceOnUse"
          >
            <Stop offset="0" stopColor={colors.metal[0]} />
            <Stop offset="0.5" stopColor={colors.metal[1]} />
            <Stop offset="1" stopColor={colors.metal[2]} />
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width={S} height={S} rx={6} fill="url(#knobplate)" />
        <G>{grain}</G>
        <Rect
          x={0.5}
          y={0.5}
          width={S - 1}
          height={S - 1}
          rx={6}
          fill="none"
          stroke={colors.rim}
          strokeOpacity={0.6}
        />
        {ticks}
        {label(0, '0', colors.ink)}
        {label(10 / 11, '10', colors.ink)}
        {label(1, '11', colors.red)}
        <SvgText
          x={knob.x}
          y={S * 0.93}
          fontSize={S * 0.045}
          fill={colors.ink}
          letterSpacing={S * 0.008}
          textAnchor="middle"
        >
          VOLUME
        </SvgText>
        <SvgText
          x={muteAt.x}
          y={muteAt.y + muteAt.size * 1.35}
          fontSize={S * 0.032}
          fill={colors.print}
          letterSpacing={S * 0.004}
          textAnchor="middle"
        >
          MUTE
        </SvgText>
      </Svg>
      <Knob
        x={knob.x}
        y={knob.y}
        r={knob.r}
        ratio={(volume * 10) / 11}
        dark={false}
      />
      <Mute
        x={muteAt.x}
        y={muteAt.y}
        size={muteAt.size}
        muted={muted}
        onPress={mute}
      />
    </View>
  );
}
