// A touch on what plays (the play bar's title and artist): a sheet from the bottom with the song's cover and four
// tiles — Artist, Album, Year, Song — each opening the browser on it (Browser: reveal), opened and scrolled to. A
// podcast's: Podcast (its artist and album are one, the show), Date and Episode, opening the Podcasts tab on it.

import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Cover } from './Cover';
import { Icon, IconName } from './icons';
import { QueuedTrack, libraryOf } from './player';
import { Track, albumArtist, displayTitle } from './protocol';
import { usePalette } from './theme';

export type RevealWhat = 'artist' | 'album' | 'year' | 'song';
// the browser asked to show a song's artist, album, year or the song itself (seq: each ask a new one)
export type Reveal = { what: RevealWhat; track: Track; seq: number };

export function NowPlayingMenu({
  track,
  visible,
  browsable,
  onChoose,
  onClose,
}: {
  track?: QueuedTrack;
  visible: boolean;
  browsable: boolean; // the song is of the library shown in the browser
  onChoose: (what: RevealWhat, track: Track) => void;
  onClose: () => void;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const beside = width > height; // landscape: the tiles in one row
  const [shown, setShown] = useState(visible);
  const slide = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      setShown(true);
      Animated.spring(slide, {
        toValue: 1,
        useNativeDriver: true,
        damping: 18,
        stiffness: 180,
      }).start();
    } else if (shown) {
      Animated.timing(slide, {
        toValue: 0,
        duration: 160,
        easing: Easing.in(Easing.quad),
        useNativeDriver: true,
      }).start(() => setShown(false));
    }
  }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

  const t = track?.source;
  if (!t) {
    return null;
  }
  const podcast = !!t.podcast;
  const open = browsable || podcast; // (the Podcasts tab has it, whatever library is shown)
  const tiles: [RevealWhat, IconName, string, string][] = podcast
    ? [
        ['album', 'disc', 'Podcast', t.album || t.artist || 'Podcast'],
        [
          'year',
          'calendar',
          'Date',
          t.published
            ? new Date(t.published).toLocaleDateString(undefined, {
                day: 'numeric',
                month: 'long',
                year: 'numeric',
              })
            : 'Unknown date',
        ],
        ['song', 'note', 'Episode', displayTitle(t)],
      ]
    : [
        ['artist', 'artist', 'Artist', albumArtist(t)],
        ['album', 'disc', 'Album', t.album || 'Unknown album'],
        ['year', 'calendar', 'Year', t.year ? String(t.year) : 'Unknown year'],
        ['song', 'note', 'Song', displayTitle(t)],
      ];

  return (
    <Modal
      visible={shown}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
      supportedOrientations={['portrait', 'landscape']}
    >
      <Animated.View style={[styles.backdrop, { opacity: slide }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
      </Animated.View>
      <View style={styles.bottom} pointerEvents="box-none">
        <Animated.View
          style={[
            styles.sheet,
            beside && styles.sheetWide,
            {
              backgroundColor: p.visual,
              paddingBottom: insets.bottom + 14,
              transform: [
                {
                  translateY: slide.interpolate({
                    inputRange: [0, 1],
                    outputRange: [420, 0],
                  }),
                },
              ],
            },
          ]}
        >
          <View style={[styles.grip, { backgroundColor: p.visualSoftOn }]} />
          <View style={styles.header}>
            <Cover
              library={libraryOf(track)}
              rel={track!.rel}
              size={64}
              artist={t.artist}
              album={t.album}
            />
            <View style={styles.words}>
              <Text
                numberOfLines={2}
                style={[styles.title, { color: p.visualText }]}
              >
                {displayTitle(t)}
              </Text>
              <Text
                numberOfLines={1}
                style={[styles.subtitle, { color: p.visualDim }]}
              >
                {[t.artist || albumArtist(t), t.album]
                  .filter((name, i, all) => name && all.indexOf(name) === i)
                  .join(' · ')}
              </Text>
            </View>
          </View>
          {!open && (
            <Text style={[styles.note, { color: p.visualDim }]}>
              Playing from another library: choose it in Libraries… to browse
            </Text>
          )}
          <View style={styles.grid}>
            {tiles.map(([what, icon, label, value]) => (
              <Pressable
                key={what}
                disabled={!open}
                accessibilityLabel={`Show ${label.toLowerCase()} ${value}`}
                onPress={() => onChoose(what, t)}
                style={({ pressed }) => [
                  styles.tile,
                  podcast && what === 'song' && styles.wide,
                  beside && styles.beside,
                  {
                    backgroundColor: pressed ? p.visualSoftOn : p.visualSoft,
                    opacity: open ? 1 : 0.4,
                    transform: [{ scale: pressed ? 0.97 : 1 }],
                  },
                ]}
              >
                <View style={styles.tileTop}>
                  <Icon name={icon} size={26} color={p.accent} />
                  <Icon name="chevron" size={14} color={p.visualDim} />
                </View>
                <Text style={[styles.label, { color: p.visualDim }]}>
                  {label.toUpperCase()}
                </Text>
                <Text
                  numberOfLines={2}
                  style={[styles.value, { color: p.visualText }]}
                >
                  {value}
                </Text>
              </Pressable>
            ))}
          </View>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  bottom: { flex: 1, justifyContent: 'flex-end', alignItems: 'center' },
  sheet: {
    width: '100%',
    maxWidth: 520,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 14,
    paddingTop: 8,
  },
  grip: {
    alignSelf: 'center',
    width: 38,
    height: 4,
    borderRadius: 2,
    marginBottom: 12,
  },
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: 14 },
  words: { flex: 1, marginLeft: 12 },
  title: { fontSize: 17, fontWeight: '700' },
  subtitle: { fontSize: 14, marginTop: 3 },
  note: { fontSize: 13, marginBottom: 10, textAlign: 'center' },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
  },
  tile: {
    width: '48.5%',
    minHeight: 112,
    borderRadius: 16,
    padding: 14,
    marginBottom: 10,
  },
  // landscape: the sheet wider, its tiles in one row
  sheetWide: { maxWidth: 760 },
  beside: { width: 'auto', flex: 1, marginHorizontal: 4 },
  wide: { width: '100%' }, // (a third tile: the whole row, its title is long)
  tileTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  label: { fontSize: 11, fontWeight: '600', letterSpacing: 1.2 },
  value: { fontSize: 16, fontWeight: '600', marginTop: 3 },
});
