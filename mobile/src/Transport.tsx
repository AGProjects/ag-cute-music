// What plays and the play bar, as the dock's (dock.py _now_playing): the title, artist · album, the position with
// a seek bar, previous / play / next; either side a button of the views'. A touch on the title and artist: the
// Artist / Album / Year / Song menu (NowPlayingMenu), each opening the browser on it.

import React, { useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Slider from '@react-native-community/slider';
import { useNowPlaying, useNowProgress, useNowTrack } from './now';
import { useWaiting } from './waiting';

import { IconName } from './icons';
import { NowPlayingMenu, RevealWhat } from './NowPlayingMenu';
import { Track } from './protocol';
import { ui } from './log';
import { QueuedTrack, next, previous, seek, togglePlay } from './player';
import { formatDuration } from './protocol';
import { OutputButton } from './OutputButton';
import { usePalette } from './theme';
import { IconButton } from './ui';
import { useVolume } from './volume';
import { useOutputName } from './output';
import { useTogetherLabel } from './together';
import { useFollowed } from './follow';
import { FollowingLabel } from './FollowingLabel';
import { roomOf, useOutputLabel } from './sonos';

export const WAITING = '#f0a030';

export function Transport({
  left,
  right,
  titles = true,
  output = false,
  knob = false,
  onReveal,
  browsable = true,
}: {
  left?: [IconName, string, () => void];
  right?: [IconName, string, () => void];
  titles?: boolean;
  output?: boolean; // the volume under the buttons, the OUTPUT button right of it (as the desktop's dock)
  knob?: boolean; // the Amp's knob shown (Docked.tsx: KnobApplet, with its MUTE): no slider nor mute here
  onReveal?: (what: RevealWhat, track: Track) => void; // the browser on the song's artist, album, year or itself
  browsable?: boolean; // the song is of the library the browser shows
}) {
  const p = usePalette();
  const track = useNowTrack() as QueuedTrack | undefined;
  const { playing } = useNowPlaying();
  const { position, duration } = useNowProgress(500);
  const waiting = useWaiting(); // (a podcast pressed, not heard yet)
  const [seeking, setSeeking] = useState<number | null>(null);
  const [menu, setMenu] = useState(false);
  const shown = seeking ?? position;
  const total = duration || track?.duration || 0;
  return (
    <View style={styles.box}>
      {titles && (
        <Pressable
          disabled={!track || !onReveal}
          onPress={() => {
            ui('song menu', track?.title);
            setMenu(true);
          }}
          style={({ pressed }) => ({ opacity: pressed ? 0.55 : 1 })}
          accessibilityLabel="Go to artist, album, year or song"
        >
          <Text
            numberOfLines={1}
            style={[styles.title, { color: p.visualText }]}
          >
            {waiting?.title || (track ? track.title : 'Nothing playing')}
          </Text>
          <Text
            numberOfLines={1}
            style={[
              styles.subtitle,
              { color: waiting ? WAITING : p.visualDim },
            ]}
          >
            {waiting
              ? waiting.text
              : track
              ? [track.artist, track.album].filter(Boolean).join(' · ')
              : ' '}
          </Text>
        </Pressable>
      )}
      {onReveal && (
        <NowPlayingMenu
          track={track}
          visible={menu}
          browsable={browsable}
          onClose={() => setMenu(false)}
          onChoose={(what, song) => {
            setMenu(false);
            onReveal(what, song);
          }}
        />
      )}
      <FollowingLabel style={styles.following} />
      <View style={styles.row}>
        <Text style={[styles.time, { color: p.visualDim }]}>
          {formatDuration(shown)}
        </Text>
        <Slider
          style={{ flex: 1, marginHorizontal: 4 }}
          minimumValue={0}
          maximumValue={Math.max(1, total)}
          value={shown}
          disabled={!track}
          minimumTrackTintColor={p.visualText}
          maximumTrackTintColor="#3a404d"
          thumbTintColor={p.visualText}
          onSlidingStart={setSeeking}
          onValueChange={value => seeking !== null && setSeeking(value)}
          onSlidingComplete={async value => {
            await seek(value);
            setSeeking(null);
          }}
        />
        <Text style={[styles.time, { color: p.visualDim }]}>
          {formatDuration(total)}
        </Text>
      </View>
      <View style={styles.buttons}>
        {left ? (
          <IconButton
            name={left[0]}
            label={left[1]}
            onPress={left[2]}
            color={p.visualDim}
          />
        ) : (
          <View style={styles.side} />
        )}
        <View style={styles.middle}>
          <IconButton
            name="previous"
            size={28}
            color={p.visualText}
            onPress={previous}
            label="Previous"
          />
          <View style={styles.play}>
            {waiting?.busy && (
              <ActivityIndicator
                size={58}
                color={WAITING}
                style={StyleSheet.absoluteFill}
              />
            )}
            <IconButton
              name={playing || waiting?.busy ? 'pause' : 'play'}
              size={34}
              color={p.visualText}
              onPress={() => togglePlay(!!playing)}
              label="Play or pause"
            />
          </View>
          <IconButton
            name="next"
            size={28}
            color={p.visualText}
            onPress={next}
            label="Next"
          />
        </View>
        <View style={styles.ends}>
          {right ? (
            <IconButton
              name={right[0]}
              label={right[1]}
              onPress={right[2]}
              color={p.visualDim}
            />
          ) : (
            <View style={styles.side} />
          )}
        </View>
      </View>
      {output && <VolumeRow knob={knob} />}
    </View>
  );
}

// The volume where the music plays (volume.ts: this phone, the player followed, a Sonos room), as the Amp's knob:
// the speaker mutes (red while muted). With the knob shown, the OUTPUT button alone.
function VolumeRow({ knob }: { knob: boolean }) {
  const p = usePalette();
  const { volume, muted, turn, mute } = useVolume();
  const [moving, setMoving] = useState<number | null>(null);
  const shown = moving ?? volume;
  // the output played on, named under it (following: the followed player's)
  const follow = useFollowed();
  const local = useOutputName();
  // (a Sonos room: a device of its own, named alone, not as one of that player's; with the rooms of its group)
  const followedOutput = follow?.state.output?.output_id || 'System default';
  const label = useOutputLabel(follow ? followedOutput : local);
  const together = useTogetherLabel(); // (several devices in time: their names)
  const outputName = together
    ? together
    : follow
    ? roomOf(followedOutput)
      ? label
      : `${follow.player.name}: ${followedOutput}`
    : label;
  return (
    <>
      <View style={styles.row}>
        {knob ? (
          <View style={styles.volume} />
        ) : (
          <>
            <IconButton
              name={muted ? 'muted' : 'volume'}
              size={18}
              color={muted ? '#ff3b30' : p.visualDim}
              onPress={mute}
              label={muted ? 'Unmute' : 'Mute'}
            />
            <Slider
              style={styles.volume}
              minimumValue={0}
              maximumValue={1}
              value={shown}
              minimumTrackTintColor={muted ? '#3a404d' : p.visualText}
              maximumTrackTintColor="#3a404d"
              thumbTintColor={p.visualText}
              onSlidingStart={setMoving}
              onValueChange={value => {
                setMoving(value);
                turn(value);
              }}
              onSlidingComplete={value => {
                turn(value);
                setMoving(null);
                ui('volume', `${Math.round(value * 100)}%`);
              }}
            />
          </>
        )}
        <OutputButton color={p.visualDim} />
      </View>
      {!!outputName && (
        <Text
          numberOfLines={1}
          style={[styles.outputName, { color: p.visualDim }]}
        >
          {outputName}
        </Text>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  box: { paddingHorizontal: 14, paddingTop: 6, paddingBottom: 8 },
  title: { fontSize: 18, fontWeight: '700' },
  subtitle: { fontSize: 14, marginTop: 2 },
  following: { marginTop: 6 },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  time: {
    fontSize: 12,
    minWidth: 38,
    textAlign: 'center',
    fontVariant: ['tabular-nums'],
  },
  buttons: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8, // (the seek bar and the buttons apart)
  },
  middle: { flexDirection: 'row', alignItems: 'center' },
  play: {
    marginHorizontal: 10,
    width: 58,
    height: 58,
    alignItems: 'center',
    justifyContent: 'center',
  },
  side: { width: 34 },
  volume: { flex: 1, marginHorizontal: 4 },
  outputName: { fontSize: 11, textAlign: 'center', marginTop: -2 },
  ends: { flexDirection: 'row', alignItems: 'center' },
});
