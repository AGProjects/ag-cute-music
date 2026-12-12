// The queue: what plays, in order; tap: play from there; long press: Remove, Play next, Clear the rest.

import React, { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import TrackPlayer, {
  Event,
  useActiveTrack,
  useTrackPlayerEvents,
} from 'react-native-track-player';

import { QueuedTrack } from './player';
import { formatDuration } from './protocol';
import { usePalette } from './theme';
import { showActions } from './ActionSheet';
import { ui } from './log';
import { followedTrack, queueCommand, useFollowed } from './follow';

export function QueueView() {
  const f = useFollowed();
  return f ? <FollowedQueue /> : <LocalQueue />;
}

// Following a player on the LAN: its queue (in its play order), its actions sent to it (follow.ts)
function FollowedQueue() {
  const f = useFollowed()!;
  const queue = f.queue.map((item, index) => followedTrack(item, index)!);
  const current = f.index >= 0 ? f.index : undefined;
  const menu = (index: number, track: QueuedTrack) =>
    showActions(
      track.title || '',
      [
        {
          text: 'Remove',
          destructive: true,
          onPress: () => {
            ui('queue remove', `${index} on ${f.player.name}`);
            queueCommand('remove', { positions: [index] });
          },
        },
        ...(current !== undefined && index > current + 1
          ? [
              {
                text: 'Play next',
                onPress: () => {
                  ui('queue play next', `${index} on ${f.player.name}`);
                  const order = queue.map((_, i) => i).filter(i => i !== index);
                  order.splice(current + 1, 0, index);
                  queueCommand('reorder', { order });
                },
              },
            ]
          : []),
        ...(current !== undefined && current < queue.length - 1
          ? [
              {
                text: 'Clear what comes after',
                onPress: () => {
                  ui('queue clear after', `${current} on ${f.player.name}`);
                  queueCommand('remove', {
                    positions: queue.map((_, i) => i).filter(i => i > current),
                  });
                },
              },
            ]
          : []),
      ],
      track.artist,
    );
  return (
    <QueueList
      queue={queue}
      current={current}
      empty={`${f.player.name}'s queue is empty`}
      onPlay={index => {
        ui('queue play', `${index} on ${f.player.name}`);
        queueCommand('jump', { position: index });
      }}
      onMenu={menu}
    />
  );
}

function LocalQueue() {
  const active = useActiveTrack() as QueuedTrack | undefined;
  const [queue, setQueue] = useState<QueuedTrack[]>([]);
  const [current, setCurrent] = useState<number | undefined>(undefined);
  const refresh = useCallback(async () => {
    setQueue((await TrackPlayer.getQueue()) as QueuedTrack[]);
    setCurrent(await TrackPlayer.getActiveTrackIndex());
  }, []);
  useEffect(() => {
    refresh();
  }, [refresh, active]);
  useTrackPlayerEvents(
    [Event.PlaybackActiveTrackChanged, Event.PlaybackQueueEnded],
    refresh,
  );

  const menu = (index: number, track: QueuedTrack) =>
    showActions(
      track.title || '',
      [
        {
          text: 'Remove',
          destructive: true,
          onPress: () => {
            ui('queue remove', index);
            TrackPlayer.remove(index).then(refresh);
          },
        },
        ...(current !== undefined && index > current + 1
          ? [
              {
                text: 'Play next',
                onPress: () => {
                  ui('queue play next', index);
                  TrackPlayer.move(index, current + 1).then(refresh);
                },
              },
            ]
          : []),
        ...(current !== undefined
          ? [
              {
                text: 'Clear what comes after',
                onPress: () => {
                  ui('queue clear after', current);
                  TrackPlayer.removeUpcomingTracks().then(refresh);
                },
              },
            ]
          : []),
      ],
      track.artist,
    );

  return (
    <QueueList
      queue={queue}
      current={current}
      empty="The queue is empty"
      onPlay={index => {
        ui('queue play', `${index} ${queue[index]?.title}`);
        TrackPlayer.skip(index).then(() => TrackPlayer.play());
      }}
      onMenu={menu}
    />
  );
}

function QueueList({
  queue,
  current,
  empty,
  onPlay,
  onMenu,
}: {
  queue: QueuedTrack[];
  current: number | undefined;
  empty: string;
  onPlay: (index: number) => void;
  onMenu: (index: number, track: QueuedTrack) => void;
}) {
  const p = usePalette();
  return (
    <FlatList
      style={{ backgroundColor: p.window }}
      data={queue}
      keyExtractor={(item, index) => `${index}:${item.id}`}
      ListEmptyComponent={
        <Text style={[styles.empty, { color: p.dim }]}>{empty}</Text>
      }
      renderItem={({ item, index }) => {
        const playing = index === current;
        return (
          <Pressable
            onPress={() => onPlay(index)}
            onLongPress={() => onMenu(index, item)}
            style={({ pressed }) => [
              styles.row,
              {
                backgroundColor: pressed
                  ? p.highlight
                  : index % 2
                  ? p.alternate
                  : p.base,
                borderBottomColor: p.line,
                opacity: current !== undefined && index < current ? 0.55 : 1,
              },
            ]}
          >
            <View style={{ flex: 1 }}>
              <Text
                numberOfLines={1}
                style={{
                  color: playing ? p.accent : p.text,
                  fontSize: 15,
                  fontWeight: playing ? '600' : '400',
                }}
              >
                {item.title}
              </Text>
              <Text
                numberOfLines={1}
                style={{ color: p.dim, fontSize: 12, marginTop: 2 }}
              >
                {[item.artist, item.album].filter(Boolean).join(' — ')}
              </Text>
            </View>
            <Text style={[styles.detail, { color: p.dim }]}>
              {formatDuration(item.duration || 0)}
            </Text>
          </Pressable>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  detail: { fontSize: 13, marginLeft: 8, fontVariant: ['tabular-nums'] },
  empty: { textAlign: 'center', marginTop: 40 },
});
