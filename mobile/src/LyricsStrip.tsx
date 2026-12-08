// A few lines of the lyrics, the one sung among them (visuals.LyricsStrip): synced ones by their time stamps,
// plain ones by where the song is (the line at the same fraction of the text). Nothing shown when there are none.
// A tap: the next size (the biggest followed by the smallest), kept.

import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useProgress } from 'react-native-track-player';

import { QueuedTrack, libraryOf } from './player';
import { lyrics as fetchLyrics, parseLrc } from './protocol';
import { settings } from './settings';
import { usePalette } from './theme';
import { ui } from './log';

export type Lyrics = {
  timed: [number, string][] | null;
  plain: string[] | null;
};

export function useLyrics(track: QueuedTrack | undefined): Lyrics {
  const [found, setFound] = useState<Lyrics>({ timed: null, plain: null });
  useEffect(() => {
    let live = true;
    setFound({ timed: null, plain: null });
    const library = libraryOf(track);
    if (track && library) {
      fetchLyrics(library, track.rel).then(text => {
        if (!live || !text) {
          return;
        }
        const timed = parseLrc(text);
        setFound({
          timed,
          plain: timed
            ? null
            : text
                .split(/\r?\n/)
                .map(l => l.trim())
                .filter(Boolean),
        });
      });
    }
    return () => {
      live = false;
    };
  }, [track]);
  return found;
}

let scale = 1;
settings.get('visuals/lyrics_scale', 1).then(value => (scale = value));
const SIZES = [0.8, 1, 1.25, 1.6, 2]; // a tap: the next one

export function LyricsStrip({
  track,
  lines: wanted = 4,
  before: wantedBefore = 2,
  height,
  soft = false,
  found,
}: {
  soft?: boolean; // the line under the cover and the VU meter: smaller, quieter
  track: QueuedTrack | undefined;
  lines?: number;
  before?: number;
  height?: number; // the room it has: as many lines as fit at the size chosen, the sung one in the middle
  found?: Lyrics; // already looked up (the docked view's, which needs to know whether there are any)
}) {
  const p = usePalette();
  const own = useLyrics(found ? undefined : track);
  const { timed, plain } = found ?? own;
  const { position, duration: played } = useProgress(250);
  const [size, setSize] = useState(scale);
  const PAD = 16; // (styles.strip: 8 above, 8 below)
  const base = (soft ? 13 : 17) * size;
  const font = height ? Math.min(base, (height - PAD) / 1.5) : base;
  const lines = height
    ? Math.max(1, Math.floor((height - PAD) / (font * 1.5)))
    : wanted;
  const before = height ? Math.floor((lines - 1) / 2) : wantedBefore;
  const all = timed ? timed.map(([, words]) => words) : plain || [];
  const duration = played || track?.duration || 0;
  if (!all.length) {
    return null;
  }
  let current = -1;
  if (timed) {
    for (let i = 0; i < timed.length && timed[i][0] <= position + 0.15; i++) {
      current = i;
    }
    if (current === timed.length - 1) {
      const starts = timed.map(([start]) => start);
      const gaps = starts
        .slice(1)
        .map((b, i) => b - starts[i])
        .filter(g => g > 0)
        .sort((a, b) => a - b);
      const line = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 5;
      if (
        position >
        starts[starts.length - 1] + Math.min(10, Math.max(4, line * 1.5))
      ) {
        current = all.length;
      }
    }
  } else if (duration) {
    current = Math.min(
      all.length - 1,
      Math.floor((position / duration) * all.length),
    );
  }
  if (duration && position >= duration - 1) {
    current = all.length;
  }
  const nextSize = () => {
    // (a size kept from the A− A+ buttons: the next one above it)
    const index = SIZES.findIndex(s => s > scale + 0.01);
    scale = SIZES[index < 0 ? 0 : index];
    ui('lyrics size', `${scale}`);
    settings.set('visuals/lyrics_scale', scale);
    setSize(scale);
  };
  return (
    <Pressable
      onPress={nextSize}
      accessibilityLabel="Next lyrics size"
      style={[styles.strip, height ? { height, overflow: 'hidden' } : null]}
    >
      {Array.from({ length: lines }, (_, row) => {
        const index = current - before + row;
        const words = index >= 0 && index < all.length ? all[index] : '';
        const sung = index === current;
        return (
          <Text
            key={row}
            numberOfLines={1}
            style={{
              color: sung && !soft ? p.visualText : p.visualDim,
              opacity: soft ? 0.85 : sung ? 1 : index < current ? 0.55 : 0.8,
              fontSize: font,
              fontWeight: sung && !soft ? '700' : '400',
              fontStyle: soft ? 'italic' : 'normal',
              lineHeight: font * 1.5,
              textAlign: 'center',
            }}
          >
            {words || ' '}
          </Text>
        );
      })}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  strip: { paddingHorizontal: 12, paddingVertical: 8 },
});
