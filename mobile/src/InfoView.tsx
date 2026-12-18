// Info… (the song's menu): what plays, in detail, as the desktop's Info panel: where the music comes from, its format,
// what plays it, where the levels, the cover and the lyrics come from (playingInfo.ts). Read again every few seconds.

import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { Cover } from './Cover';
import { Section as Title, ViewHeader } from './CuteView';
import { ui } from './log';
import { useNowPlaying, useNowProgress, useNowTrack } from './now';
import { QueuedTrack, libraryOf } from './player';
import { Section, infoSections, infoText } from './playingInfo';
import { formatDuration } from './protocol';
import { usePalette } from './theme';

const LOOK = 4000; // ms between two looks

export function InfoView({ onClose }: { onClose: () => void }) {
  const p = usePalette();
  const track = useNowTrack() as QueuedTrack | undefined;
  const { playing } = useNowPlaying();
  const { position, duration } = useNowProgress(1000);
  const [sections, setSections] = useState<Section[] | null>(null);
  const now = useRef(track);
  now.current = track;
  const id = track ? String(track.id) : '';

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setSections(null);
    const look = async () => {
      const item = now.current;
      if (item?.source) {
        try {
          const told = await infoSections(item);
          if (live) {
            setSections(told);
          }
        } catch (e: any) {
          console.warn(`[info] ${e?.message || e}`);
        }
      }
      if (live) {
        timer = setTimeout(look, LOOK);
      }
    };
    look();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id, playing]);

  return (
    <View style={[styles.view, { backgroundColor: p.window }]}>
      <ViewHeader p={p} title="Info" onClose={onClose}>
        {!!track && !!sections && (
          <Pressable
            onPress={() => {
              ui('info share');
              Share.share({ message: infoText(track, sections) }).catch(
                () => {},
              );
            }}
            hitSlop={8}
            style={[styles.button, { backgroundColor: p.button }]}
            accessibilityRole="button"
          >
            <Text style={{ color: p.text, fontSize: 13 }}>Share…</Text>
          </Pressable>
        )}
      </ViewHeader>
      <ScrollView contentContainerStyle={styles.page}>
        {track ? (
          <View style={styles.top}>
            <Cover
              library={libraryOf(track)}
              rel={track.rel}
              size={72}
              artist={track.artist}
              album={track.album}
            />
            <View style={styles.words}>
              <Text selectable style={[styles.title, { color: p.text }]}>
                {track.title}
              </Text>
              <Text style={{ color: p.dim, fontSize: 13 }}>
                {[track.artist, track.album].filter(Boolean).join(' — ')}
              </Text>
              <Text style={{ color: p.dim, fontSize: 13 }}>
                {playing ? 'Playing' : 'Paused'}, {formatDuration(position)}
                {duration ? ` of ${formatDuration(duration)}` : ''}
              </Text>
            </View>
          </View>
        ) : (
          <Text style={[styles.nothing, { color: p.dim }]}>
            Nothing is playing
          </Text>
        )}
        {!!track && !sections && (
          <ActivityIndicator color={p.dim} style={styles.nothing} />
        )}
        {sections?.map(([title, rows]) => (
          <View key={title}>
            <Title p={p} title={title} />
            {rows.map(([label, value]) => (
              <View
                key={label}
                style={[
                  styles.row,
                  { backgroundColor: p.base, borderBottomColor: p.line },
                ]}
              >
                <Text style={[styles.label, { color: p.dim }]}>{label}</Text>
                <Text selectable style={[styles.value, { color: p.text }]}>
                  {value}
                </Text>
              </View>
            ))}
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  view: { flex: 1 },
  page: { paddingBottom: 24 },
  top: { flexDirection: 'row', alignItems: 'center', padding: 12 },
  words: { flex: 1, marginLeft: 12 },
  title: { fontSize: 16, fontWeight: '600' },
  nothing: { textAlign: 'center', marginTop: 40 },
  button: { borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6 },
  row: {
    flexDirection: 'row',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  label: { width: 104, fontSize: 13 },
  value: { flex: 1, fontSize: 13 },
});
