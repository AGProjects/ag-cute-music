// The play bar under the library on a phone: what plays, play/pause, next; a tap opens the pane.

import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useNowPlaying, useNowProgress, useNowTrack } from './now';

import { Cover } from './Cover';
import { FollowingLabel } from './FollowingLabel';
import { QueuedTrack, libraryOf, next, togglePlay } from './player';
import { usePalette } from './theme';
import { WAITING } from './Transport';
import { useWaiting } from './waiting';
import { IconButton } from './ui';

export function MiniBar({ onOpen }: { onOpen: () => void }) {
  const p = usePalette();
  const { width, height } = useWindowDimensions();
  const low = width > height; // landscape: a lower bar, the room to the list
  const track = useNowTrack() as QueuedTrack | undefined;
  const { playing } = useNowPlaying();
  const { position, duration } = useNowProgress(1000);
  const waiting = useWaiting();
  if (!track && !waiting) {
    return null;
  }
  return (
    <>
      <FollowingLabel
        style={[styles.following, { backgroundColor: p.visual }]}
      />
      <Pressable
        onPress={onOpen}
        style={[styles.bar, low && styles.low, { backgroundColor: p.visual }]}
      >
        <View
          style={[
            styles.progress,
            {
              width: `${duration ? (100 * position) / duration : 0}%`,
              backgroundColor: p.accent,
            },
          ]}
        />
        <Cover
          library={libraryOf(track)}
          rel={track?.rel}
          size={low ? 34 : 44}
        />
        <View style={styles.words}>
          <Text
            numberOfLines={1}
            style={{ color: p.visualText, fontSize: 15, fontWeight: '600' }}
          >
            {waiting?.title || track?.title}
          </Text>
          <Text
            numberOfLines={1}
            style={{ color: waiting ? WAITING : p.visualDim, fontSize: 13 }}
          >
            {waiting ? waiting.text : track?.artist}
          </Text>
        </View>
        {waiting?.busy && <ActivityIndicator color={WAITING} />}
        <IconButton
          name={playing ? 'pause' : 'play'}
          size={26}
          color={p.visualText}
          onPress={() => togglePlay(!!playing)}
          label="Play or pause"
        />
        <IconButton
          name="next"
          size={24}
          color={p.visualText}
          onPress={next}
          label="Next"
        />
      </Pressable>
    </>
  );
}

const styles = StyleSheet.create({
  following: { paddingHorizontal: 10, paddingTop: 5, paddingBottom: 3 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  low: { paddingVertical: 3 },
  progress: { position: 'absolute', top: 0, left: 0, height: 2 },
  words: { flex: 1, marginHorizontal: 10 },
});
