// Settings…: the analog needles' inertia, Light to Heavy, with a meter under it moving to the music playing, to set it
// by eye (the player's own is not on screen meanwhile).

import React, { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Slider from '@react-native-community/slider';

import { AnalogMeter } from './AnalogFaces';
import { SettingRow, viewStyles } from './CuteView';
import { useLiveLevels } from './levels';
import { ui } from './log';
import { useMeter } from './meter';
import { needleInertia, setNeedleInertia } from './settings';
import { usePalette } from './theme';

const WIDTH = 360; // the meter's, at most

export function NeedleInertia() {
  const p = usePalette();
  const [initial] = useState(needleInertia); // (the slider keeps its own place while moved)
  const [room, setRoom] = useState(0);
  const width = Math.min(WIDTH, room);
  const read = useLiveLevels();
  const meter = useMeter(read, 0, width > 0, undefined, true);
  return (
    <>
      <SettingRow p={p} label="Needle inertia" detail="Light is quicker">
        <Text style={[viewStyles.status, styles.end, { color: p.dim }]}>
          Light
        </Text>
        <Slider
          accessibilityLabel="Needle inertia"
          style={styles.slider}
          minimumValue={0}
          maximumValue={1}
          step={0.05}
          value={initial}
          minimumTrackTintColor={p.highlight}
          maximumTrackTintColor={p.dim}
          thumbTintColor={p.highlight}
          onValueChange={value => setNeedleInertia(value, false)}
          onSlidingComplete={value => {
            ui('needle inertia', `${Math.round(value * 100)}%`);
            setNeedleInertia(value);
          }}
        />
        <Text style={[viewStyles.status, styles.end, { color: p.dim }]}>
          Heavy
        </Text>
      </SettingRow>
      <View
        style={[
          styles.meter,
          { backgroundColor: p.base, borderBottomColor: p.line },
        ]}
        onLayout={e => setRoom(e.nativeEvent.layout.width - 24)}
      >
        <AnalogMeter
          width={width}
          height={width / 2.7}
          stacked={false}
          needles={meter.needles}
          lit={meter.peakLit}
        />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  slider: { width: 130, height: 32 },
  end: { marginTop: 0 },
  meter: {
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
