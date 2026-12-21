// "Following ag-xps", over the seek bar of the player (Transport.tsx) and the play bar of the browser (MiniBar.tsx): what
// is shown and done there is that player's, not this phone's. A tap: Nearby players… (follow.ts), to follow another or
// this phone. Not following: nothing.

import React from 'react';
import { Pressable, StyleProp, Text, ViewStyle } from 'react-native';

import { choosePlayer, useFollowed } from './follow';
import { ui } from './log';
import { usePalette } from './theme';

export function FollowingLabel({ style }: { style?: StyleProp<ViewStyle> }) {
  const p = usePalette();
  const name = useFollowed()?.player.name;
  if (!name) {
    return null;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint="Choose the player to follow"
      hitSlop={6}
      onPress={() => {
        ui('following label', name);
        choosePlayer();
      }}
      style={style}
    >
      <Text
        numberOfLines={1}
        style={{ color: p.accent, fontSize: 12, textAlign: 'center' }}
      >
        Following {name}
      </Text>
    </Pressable>
  );
}
