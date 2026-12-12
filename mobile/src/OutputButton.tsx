// The OUTPUT button: on Android ours, opening the system's output switcher; on iOS Apple's route picker itself
// (AVRoutePickerView: only it may show the routes), tinted as ours.

import React from 'react';
import {
  Pressable,
  requireNativeComponent,
  View,
  ViewStyle,
} from 'react-native';

import { Icon } from './icons';
import { isIOS, outputAvailable } from './output';
import { useFollowed } from './follow';
import { showDevices } from './server';
import { useSonos } from './sonos';

const RoutePicker = isIOS
  ? requireNativeComponent<{
      style?: ViewStyle;
      color?: string;
      activeColor?: string;
    }>('AGRoutePicker')
  : null;

export function OutputButton({
  size = 22,
  color,
  style,
}: {
  size?: number;
  color: string;
  style?: ViewStyle;
}) {
  const follow = useFollowed();
  const sonos = useSonos();
  if (follow || sonos.room) {
    // following a player on the LAN: its outputs (follow.ts), not this phone's
    return (
      <Pressable
        accessibilityLabel={
          follow ? `${follow.player.name}'s output` : `Sonos ${sonos.room}`
        }
        hitSlop={8}
        onPress={showDevices}
        style={({ pressed }) => [
          { padding: 6, opacity: pressed ? 0.5 : 1 },
          style,
        ]}
      >
        <Icon name="speaker" size={size} color="#f0a030" />
      </Pressable>
    );
  }
  if (!outputAvailable) {
    return null;
  }
  if (RoutePicker) {
    return (
      <View
        style={[
          {
            width: size + 12,
            height: size + 12,
            alignItems: 'center',
            justifyContent: 'center',
          },
          style,
        ]}
      >
        <RoutePicker
          style={{ width: size + 8, height: size + 8 }}
          color={color}
          activeColor="#f0a030"
        />
      </View>
    );
  }
  return (
    <Pressable
      accessibilityLabel="Output"
      hitSlop={8}
      onPress={showDevices}
      style={({ pressed }) => [
        { padding: 6, opacity: pressed ? 0.5 : 1 },
        style,
      ]}
    >
      <Icon name="speaker" size={size} color={color} />
    </Pressable>
  );
}
