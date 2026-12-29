// The analog needles' inertia, Light to Heavy: a slider right under the VU meter (Docked.tsx), the needles following it
// as it moves.

import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Slider from '@react-native-community/slider';

import { ui } from './log';
import { inertiaRead, needleInertia, setNeedleInertia } from './settings';
import { usePalette } from './theme';

export const INERTIA_HEIGHT = 34; // taken from the meter's room

export function NeedleInertia({
  width,
  onTouch,
}: {
  width: number;
  onTouch: () => void; // a touch on it: the views' swipe left out of it
}) {
  const p = usePalette();
  // (where it starts; it keeps its own place while moved)
  const [initial, setInitial] = useState(needleInertia);
  useEffect(() => {
    let live = true;
    inertiaRead.then(() => live && setInitial(needleInertia()));
    return () => {
      live = false;
    };
  }, []);
  return (
    <View style={[styles.row, { width }]} onTouchStart={onTouch}>
      <Text style={[styles.end, { color: p.visualDim }]}>Light</Text>
      <Slider
        accessibilityLabel="Needle inertia"
        style={styles.slider}
        minimumValue={0}
        maximumValue={1}
        step={0.05}
        value={initial}
        minimumTrackTintColor={p.visualDim}
        maximumTrackTintColor="#3a404d"
        thumbTintColor={p.visualDim}
        onValueChange={value => setNeedleInertia(value, false)}
        onSlidingComplete={value => {
          ui('needle inertia', `${Math.round(value * 100)}%`);
          setNeedleInertia(value);
        }}
      />
      <Text style={[styles.end, { color: p.visualDim }]}>Heavy</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    height: INERTIA_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
  },
  slider: { flex: 1, height: INERTIA_HEIGHT, marginHorizontal: 4 },
  end: { fontSize: 11 },
});
