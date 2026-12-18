// Find on my LAN… (the Podcasts tab), as the desktop's (cutemusic/podcastsview.py LanPodcastsDialog): the shows the
// other devices share, device by device, each with a box: those ticked are subscribed to here, once; nothing is kept in
// step afterwards. Each device is asked on its own, again every few seconds while this is open: one that does not
// answer holds nobody up, one that starts sharing shows up by itself.

import React, { useEffect, useRef, useState } from 'react';
import {
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { Section, SwitchRow, ViewHeader, viewStyles } from './CuteView';
import { usePlayers } from './follow';
import { ui } from './log';
import {
  SharedShow,
  myShows,
  sameFeed,
  showsOf,
  subscribe,
  usePodcasts,
} from './podcasts';
import { setSharePodcasts, useSharePodcasts } from './settings';
import { usePalette } from './theme';

const LOOK = 4000; // ms

type Told = SharedShow[] | null | 'silent'; // null: it does not share them; silent: it does not answer

export function LanPodcasts({ onClose }: { onClose: () => void }) {
  const p = usePalette();
  usePodcasts();
  const players = usePlayers();
  const share = useSharePodcasts();
  const [told, setTold] = useState<Record<string, Told>>({});
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const now = useRef(players);
  now.current = players;

  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        onClose();
        return true;
      },
    );
    return () => subscription.remove();
  }, [onClose]);

  const devices = players.map(player => player.address).join(' ');
  useEffect(() => {
    let live = true;
    const asking = new Set<string>();
    const look = () =>
      now.current.forEach(async player => {
        if (asking.has(player.dev)) {
          return;
        }
        asking.add(player.dev);
        let answer: Told;
        try {
          answer = await showsOf(player.address);
        } catch {
          answer = 'silent';
        }
        asking.delete(player.dev);
        if (live) {
          setTold(before =>
            // (a phone gone to sleep meanwhile: its list as it was)
            answer === 'silent' && Array.isArray(before[player.dev])
              ? before
              : { ...before, [player.dev]: answer },
          );
        }
      });
    look();
    const timer = setInterval(look, LOOK);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [devices]);

  const mine = new Set(myShows().map(show => sameFeed(show.feed)));
  const sharing = players
    .map(player => ({ player, shows: told[player.dev] }))
    .filter((d): d is { player: (typeof players)[0]; shows: SharedShow[] } =>
      Array.isArray(d.shows),
    );
  // those not subscribed to here, each once (two devices may share the same)
  const offered = new Map<string, SharedShow>();
  sharing.forEach(({ shows }) =>
    shows.forEach(show => {
      const feed = sameFeed(show.feed);
      if (!mine.has(feed) && !offered.has(feed)) {
        offered.set(feed, show);
      }
    }),
  );
  const chosen = [...offered.keys()].filter(feed => ticked.has(feed));
  const all = !!offered.size && chosen.length === offered.size;

  const tick = (feed: string) => {
    setSaid('');
    setTicked(before => {
      const next = new Set(before);
      if (!next.delete(feed)) {
        next.add(feed);
      }
      return next;
    });
  };

  const go = async () => {
    const wanted = chosen.map(feed => offered.get(feed)!);
    ui('podcasts from the LAN', wanted.map(show => show.title).join(', '));
    const failed: string[] = [];
    for (const [i, show] of wanted.entries()) {
      setBusy(`Subscribing: ${i + 1} of ${wanted.length}…`);
      try {
        await subscribe({ ...show, description: '', link: '' });
      } catch (e: any) {
        console.warn(`[podcasts] ${show.feed}: ${e?.message || e}`);
        failed.push(show.title);
      }
    }
    setBusy(null);
    const done = wanted.length - failed.length;
    setSaid(
      [
        done ? `Subscribed to ${done} podcast${done === 1 ? '' : 's'}.` : '',
        failed.length ? `Could not be read: ${failed.join(', ')}` : '', // (still ticked: tried again)
      ]
        .filter(Boolean)
        .join(' '),
    );
  };

  const named = (state: Told) =>
    players
      .filter(player => told[player.dev] === state)
      .map(player => player.name)
      .join(', ');
  const asked = players.every(player => told[player.dev] !== undefined);
  const lines = [
    busy || said,
    sharing.length
      ? !offered.size && sharing.some(d => d.shows.length) && !said && !busy
        ? 'You are subscribed to all of them already.'
        : ''
      : asked
      ? 'No podcasts shared on the LAN yet. On the other device, open AG CuteMusic and turn on Share my podcasts on the LAN.'
      : 'Looking…',
    named(null) ? `Not sharing: ${named(null)}` : '',
    named('silent') ? `Not answering: ${named('silent')}` : '',
  ].filter(Boolean);

  const button = (text: string, on: boolean, onPress: () => void) => (
    <Pressable
      disabled={!on}
      onPress={onPress}
      style={[
        styles.button,
        { backgroundColor: p.button, opacity: on ? 1 : 0.4 },
      ]}
      accessibilityRole="button"
    >
      <Text style={{ color: p.text, fontSize: 14 }}>{text}</Text>
    </Pressable>
  );

  return (
    <View style={[styles.flex, { backgroundColor: p.window }]}>
      <ViewHeader p={p} title="Podcasts on my LAN" onBack={onClose} />
      <ScrollView style={styles.flex}>
        {sharing.map(({ player, shows }) => (
          <View key={player.dev}>
            <Section
              p={p}
              title={`${player.name}: ${shows.length} podcast${
                shows.length === 1 ? '' : 's'
              }`}
            />
            {[...shows]
              .sort((a, b) => a.title.localeCompare(b.title))
              .map(show => {
                const feed = sameFeed(show.feed);
                const kept = mine.has(feed);
                const on = ticked.has(feed);
                return (
                  <Pressable
                    key={show.feed}
                    disabled={kept || !!busy}
                    onPress={() => tick(feed)}
                    style={[
                      viewStyles.row,
                      { backgroundColor: p.base, borderBottomColor: p.line },
                    ]}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: on, disabled: kept }}
                    accessibilityLabel={show.title}
                  >
                    <Text
                      style={[styles.box, { color: on ? p.accent : p.dim }]}
                    >
                      {kept ? ' ' : on ? '☑' : '☐'}
                    </Text>
                    <View style={styles.flex}>
                      <Text
                        numberOfLines={1}
                        style={{ color: kept ? p.dim : p.text, fontSize: 16 }}
                      >
                        {show.title}
                      </Text>
                      {!!show.author && (
                        <Text
                          numberOfLines={1}
                          style={{ color: p.dim, fontSize: 12 }}
                        >
                          {show.author}
                        </Text>
                      )}
                    </View>
                    {kept && (
                      <Text style={{ color: p.dim, fontSize: 12 }}>
                        Subscribed
                      </Text>
                    )}
                  </Pressable>
                );
              })}
          </View>
        ))}
        <Text style={[styles.said, { color: p.dim }]}>{lines.join('\n')}</Text>
        <SwitchRow
          p={p}
          label="Share my podcasts on the LAN"
          detail="Anyone on this Wi-Fi can see the list"
          value={share}
          onChange={on => {
            ui('share podcasts', on ? 'on' : 'off');
            setSharePodcasts(on);
          }}
        />
      </ScrollView>
      <View style={[styles.bottom, { borderTopColor: p.line }]}>
        {button(
          all ? 'Select none' : 'Select all',
          !!offered.size && !busy,
          () => {
            setSaid('');
            setTicked(all ? new Set() : new Set(offered.keys()));
          },
        )}
        <View style={styles.flex} />
        {button(
          chosen.length ? `Subscribe (${chosen.length})` : 'Subscribe',
          !!chosen.length && !busy,
          go,
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  box: { width: 30, fontSize: 20 },
  said: { fontSize: 13, lineHeight: 19, padding: 12 },
  bottom: {
    flexDirection: 'row',
    padding: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  button: { borderRadius: 8, paddingHorizontal: 14, paddingVertical: 9 },
});
