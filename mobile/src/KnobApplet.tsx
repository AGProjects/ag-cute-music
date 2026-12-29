// Portrait: the Amplifier's VOLUME knob (Amp.tsx) on a plate of its own, one of the song view's choices
// (views.ts): the size of the cover, or as large as the VU meter's dials when beside them (Docked.tsx). Turned as a real knob: two fingers on it, rotated
// clockwise to turn it up, or one-handed: one finger (the thumb) slid along its rim as on a real one, clockwise to
// turn it up: on its left up, on its right down, above it to the right (under it, as on the side it is on; the
// plate's size the knob's whole sweep); MUTE in its corner. A tap (one finger, not moved) shows it alone or with the other
// view again, as on the cover and the VU meter. A tick felt at each notch (NOTCHES over the sweep), a firmer one at
// its ends (haptics.ts). The touch: knobTurn.ts, the landscape Amp's too.

import React, { useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import Svg, {
  Defs,
  G,
  Line,
  LinearGradient,
  Rect,
  Stop,
  Text as SvgText,
} from 'react-native-svg';

import { Knob, Mute, PLATES } from './Amp';
import { KNOB_SWEEP, useKnobTurn } from './knobTurn';
import { usePalette } from './theme';
import { useVolume } from './volume';

export function KnobApplet({
  width: W,
  height: H,
  onPress,
}: {
  width: number;
  height: number;
  onPress?: () => void;
}) {
  const p = usePalette();
  const colors = p.dark ? PLATES.dark : PLATES.aluminium;
  const { volume, muted, turn, mute } = useVolume(); // (volume.ts: wherever the music plays)
  const S = Math.min(W, H); // the knob and its print: a square in the plate's middle
  const top = (H - S) / 2;
  const knob = { x: W / 2, y: top + S * 0.47, r: S * 0.25 };
  // (the plate's size: the whole sweep)
  const { ref, onLayout, panHandlers } = useKnobTurn({
    centre: knob,
    travel: S,
    volume,
    turn,
    onPress,
  });

  // the plate: brushed as the Amp's
  const grain = useMemo(() => {
    const lines = [];
    let seed = 7;
    const random = () =>
      ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    for (let y = 0; y < H; y += 0.8 + random() * 1.2) {
      const light = random() < 0.5;
      const alpha =
        (light ? colors.grain[0] : colors.grain[1]) * (0.25 + random() * 0.75);
      lines.push(
        <Line
          key={y}
          x1={0}
          y1={y}
          x2={W}
          y2={y}
          stroke={light ? '#ffffff' : '#000000'}
          strokeOpacity={alpha / 255}
          strokeWidth={0.7}
        />,
      );
    }
    return lines;
  }, [W, H, colors]);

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
  const muteAt = { x: W - S * 0.13, y: S * 0.11, size: S * 0.07 };

  if (S < 40) {
    return null;
  }
  return (
    <View
      ref={ref}
      onLayout={onLayout}
      {...panHandlers}
      style={{ width: W, height: H }}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Volume"
      accessibilityValue={{ min: 0, max: 100, now: Math.round(volume * 100) }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={e =>
        turn(volume + (e.nativeEvent.actionName === 'increment' ? 0.05 : -0.05))
      }
    >
      <Svg width={W} height={H} style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient
            id="knobplate"
            x1="0"
            y1="0"
            x2="0"
            y2={H}
            gradientUnits="userSpaceOnUse"
          >
            <Stop offset="0" stopColor={colors.metal[0]} />
            <Stop offset="0.5" stopColor={colors.metal[1]} />
            <Stop offset="1" stopColor={colors.metal[2]} />
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width={W} height={H} rx={6} fill="url(#knobplate)" />
        <G>{grain}</G>
        <Rect
          x={0.5}
          y={0.5}
          width={W - 1}
          height={H - 1}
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
          y={top + S * 0.93}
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
