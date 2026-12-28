// The Podcasts tab, as the desktop's (cutemusic/podcastsview.py): the shows subscribed to (those starred first), each
// opening in place onto its episodes, the newest first: in bold those come out since it was subscribed to, dimmed
// those played; or, after a search, the shows and the episodes found. The field takes words, or a link: Spotify's,
// Apple Podcasts' or a feed's address; an open show has one of its own, for its episodes. A tap plays an episode; a long press: its other actions, a show's too.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  FlatList,
  Image,
  Linking,
  Platform,
  Pressable,
  RefreshControl,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';

import { showActions } from './ActionSheet';
import { isDownloaded, podcastLibrary, secure } from './episodes';
import { Icon } from './icons';
import { LanPodcasts } from './LanPodcasts';
import { useLanTrouble } from './network';
import { ui } from './log';
import { useNowPlaying } from './now';
import { enqueue, playTracks } from './player';
import { useWaiting } from './waiting';
import {
  OnlySpotify,
  Show,
  download,
  downloadFailure,
  downloading,
  episodesOf,
  findLink,
  isLink,
  isNew,
  isPlayed,
  leftAt,
  myShows,
  preview,
  readFeed,
  refreshPodcasts,
  removeDownload,
  search,
  setPlayed,
  star,
  subscribe,
  subscribed,
  unsubscribe,
  usePodcasts,
} from './podcasts';
import { Track, formatDuration } from './protocol';
import { usePalette } from './theme';

type Row =
  | { kind: 'section'; key: string; title: string }
  | { kind: 'show'; key: string; show: Show; open: boolean }
  | { kind: 'episode'; key: string; track: Track; named: boolean }
  | { kind: 'filter'; key: string; show: Show; left: number; of: number }
  | {
      kind: 'year';
      key: string;
      feed: string;
      year: number; // 0: its episodes have no date
      count: number;
      open: boolean;
      fresh: boolean; // with new episodes
    }
  | { kind: 'reading'; key: string };

const yearOf = (track: Track) =>
  track.published ? new Date(track.published).getFullYear() : 0;
// [year, its episodes], the newest first, those without a date last
const byYear = (episodes: Track[]): [number, Track[]][] => {
  const years = new Map<number, Track[]>();
  for (const track of episodes) {
    const year = yearOf(track);
    const its = years.get(year);
    if (its) {
      its.push(track);
    } else {
      years.set(year, [track]);
    }
  }
  return [...years].sort((a, b) => b[0] - a[0]);
};

// An episode's words, as they are looked for: no capitals nor accents (made once each)
const fold = (text: string) => {
  const low = text.toLowerCase();
  return /[^\x20-\x7e\n]/.test(low)
    ? low.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    : low;
};
const folded = new WeakMap<Track, string>();
const wordsOf = (track: Track) => {
  let words = folded.get(track);
  if (words === undefined) {
    words = fold(`${track.title}\n${track.description || ''}`);
    folded.set(track, words);
  }
  return words;
};
// the episodes with all of the words looked for, in their title or their notes
const matching = (episodes: Track[], looked: string) => {
  const words = fold(looked).split(/\s+/).filter(Boolean);
  return words.length
    ? episodes.filter(track => words.every(w => wordsOf(track).includes(w)))
    : episodes;
};

const day = (at?: number) =>
  at
    ? new Date(at).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year:
          new Date(at).getFullYear() === new Date().getFullYear()
            ? undefined
            : 'numeric',
      })
    : '';

// The (i) of the search field
const aboutSearch = () => {
  ui('podcast search info');
  // (the system's dialog: the sheet shows two lines of it)
  Alert.alert(
    'Where podcasts come from',
    [
      "Search looks in Apple's public podcast directory, by name. No account is needed; Apple receives the words you type.",
      "Episodes come from each podcast's own feed and play from its publisher's server, not from Apple or Spotify.",
      'You can also paste a link: from Spotify, from Apple Podcasts, or a feed address. A podcast that is only on Spotify cannot be played here.',
      'The search under an open podcast looks only in its episodes, on this device.',
    ].join('\n\n'),
    [
      {
        text: 'Apple Podcasts',
        onPress: () => {
          Linking.openURL('https://podcasts.apple.com').catch(() => {});
        },
      },
      { text: 'OK' },
    ],
    { cancelable: true },
  );
};

export type ShowEpisode = { track: Track; seq: number };

export function PodcastsView({
  playingRel,
  onPlay,
  reveal,
}: {
  playingRel?: string;
  onPlay?: () => void; // an episode pressed: what plays shown
  reveal?: ShowEpisode; // the episode to show (the player's menu), seq: once each
}) {
  const p = usePalette();
  const { width, height } = useWindowDimensions();
  const beside = width > height; // landscape
  usePodcasts();
  const { playing } = useNowPlaying();
  const waiting = useWaiting();
  const [text, setText] = useState('');
  const [found, setFound] = useState<{
    shows: Show[];
    episodes: Track[];
  } | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [looked, setLooked] = useState<Record<string, string>>({}); // by feed: what is looked for in an open show
  const [years, setYears] = useState<Record<string, number[]>>({}); // by feed: the years open (unset: the newest)
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lan, setLan] = useState(false); // Find nearby…
  const lanDisabled = useLanTrouble() !== null; // (LanNotice.tsx)
  const [status, setStatus] = useState<{ text: string; link?: string } | null>(
    null,
  );
  const asked = useRef(0); // the last search: an older one's answer is dropped
  const list = useRef<FlatList<Row>>(null);
  const [target, setTarget] = useState<string | null>(null); // an episode to scroll to

  const mine = () => {
    asked.current += 1;
    setBusy(false);
    setFound(null);
    setText('');
    setStatus(null);
  };

  const closeLan = useCallback(() => setLan(false), []);

  // Android's back: from what was found to the shows subscribed to
  useEffect(() => {
    if (!found) {
      return;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        mine();
        return true;
      },
    );
    return () => subscription.remove();
  }, [found]);

  const revealed = useRef(0);
  useEffect(() => {
    const feed = reveal?.track.podcast;
    if (!reveal || !feed || revealed.current === reveal.seq) {
      return;
    }
    revealed.current = reveal.seq;
    setLan(false);
    if (subscribed(feed)) {
      mine();
    } else {
      setStatus(null);
      const show: Show = {
        feed,
        title: reveal.track.album,
        author: reveal.track.artist,
        image: reveal.track.image || '',
        description: '',
        link: '',
      };
      setFound({ shows: [show], episodes: [] });
      read(show);
    }
    setOpen(shown => new Set(shown).add(feed));
    setLooked(all => ({ ...all, [feed]: '' }));
    setTarget(reveal.track.rel);
  }, [reveal]);

  const go = async () => {
    const words = text.trim();
    if (!words) {
      mine();
      return;
    }
    const id = ++asked.current;
    const link = isLink(words);
    ui('podcast search', words);
    setBusy(true);
    setStatus(null);
    try {
      if (link) {
        const answer = await findLink(words);
        if (id !== asked.current) {
          return;
        }
        preview(answer);
        setFound({ shows: [answer.show], episodes: [] });
        setOpen(new Set([answer.show.feed]));
        setTarget(answer.episode?.rel || null);
        setStatus({
          text: answer.episode
            ? `${answer.episode.title}: found in the feed of ${answer.show.title}`
            : `${answer.show.title}: ${answer.episodes.length} episodes`,
        });
      } else {
        const answer = await search(words);
        if (id !== asked.current) {
          return;
        }
        setFound(answer);
        setOpen(new Set());
        setStatus(
          answer.shows.length || answer.episodes.length
            ? null
            : { text: `Nothing found for ${words}` },
        );
        list.current?.scrollToOffset({ offset: 0, animated: false });
      }
    } catch (e: any) {
      console.log(`[podcasts] ${words}: ${e?.message || e}`);
      if (id === asked.current) {
        setStatus(
          e instanceof OnlySpotify
            ? { text: e.message, link: e.link }
            : { text: `Not found: ${e?.message || e}` },
        );
      }
    } finally {
      if (id === asked.current) {
        setBusy(false);
      }
    }
  };

  // a show not subscribed to, opened: its feed read
  const read = async (show: Show) => {
    if (episodesOf(show.feed)) {
      return;
    }
    try {
      const answer = await readFeed(show.feed);
      if (answer) {
        preview(answer);
      }
    } catch (e: any) {
      setStatus({ text: `Cannot read ${show.title}: ${e?.message || e}` });
      setOpen(shown => {
        const next = new Set(shown);
        next.delete(show.feed);
        return next;
      });
    }
  };

  const flip = (show: Show) => {
    const next = new Set(open);
    if (next.has(show.feed)) {
      next.delete(show.feed);
      setLooked(all => ({ ...all, [show.feed]: '' }));
    } else {
      next.add(show.feed);
      read(show);
    }
    ui(next.has(show.feed) ? 'podcast open' : 'podcast close', show.title);
    setOpen(next);
  };

  const subscribeTo = (show: Show) =>
    subscribe(show).then(
      () => setStatus({ text: `Subscribed to ${show.title}` }),
      e => setStatus({ text: `Cannot read ${show.title}: ${e?.message || e}` }),
    );

  // an address sent or copied: the system's sheet has both
  const shareLink = (title: string, link: string) => ({
    text: 'Share the link…',
    onPress: () => {
      ui('podcast share', link);
      Share.share({ message: link, title }).catch(() => {});
    },
  });

  const showMenu = (show: Show) => {
    const kept = subscribed(show.feed);
    const episodes = episodesOf(show.feed);
    showActions(
      show.title,
      [
        ...(kept
          ? [
              {
                text: kept.starred
                  ? 'Remove the star'
                  : 'Star (on top of the list)',
                onPress: () => star(show.feed, !kept.starred),
              },
              {
                text: 'Mark all as played',
                onPress: () => {
                  ui('podcast played', show.title);
                  setPlayed(episodes || [], true);
                },
              },
            ]
          : []),
        kept
          ? {
              text: 'Unsubscribe',
              destructive: true,
              onPress: () => unsubscribe(show.feed),
            }
          : { text: 'Subscribe', onPress: () => subscribeTo(show) },
        shareLink(show.title, show.feed),
      ],
      [show.author, show.description.slice(0, 300)].filter(Boolean).join('\n'),
    );
  };

  const episodeMenu = (track: Track) => {
    const here = isDownloaded(track.rel);
    const coming = downloading(track.rel) !== null;
    const played = isPlayed(track);
    showActions(
      track.title,
      [
        {
          text: 'Play',
          onPress: () => play(track),
        },
        {
          text: 'Play next',
          onPress: () => enqueue(podcastLibrary, [track], true),
        },
        {
          text: 'Add to queue',
          onPress: () => enqueue(podcastLibrary, [track], false),
        },
        here || coming
          ? {
              text: here ? 'Remove the download' : 'Stop the download',
              onPress: () => removeDownload(track),
            }
          : { text: 'Download', onPress: () => download([track]) },
        {
          text: played ? 'Mark as not played' : 'Mark as played',
          onPress: () => {
            ui(played ? 'episode not played' : 'episode played', track.title);
            setPlayed([track], !played);
          },
        },
        shareLink(track.title, track.link || track.stream || ''),
      ],
      [track.album, track.description?.slice(0, 300)]
        .filter(Boolean)
        .join('\n'),
    );
  };

  const play = (track: Track) => {
    ui('podcast play', `${track.album}: ${track.title}`);
    onPlay?.();
    if (track.rel === playingRel && (playing || waiting?.busy)) {
      return; // (it plays, or is about to: its view, not started again)
    }
    playTracks(podcastLibrary, [track], 0, false);
  };

  const rows: Row[] = [];
  const add = (shows: Show[]) => {
    for (const show of shows) {
      const isOpen = open.has(show.feed);
      rows.push({ kind: 'show', key: show.feed, show, open: isOpen });
      if (isOpen) {
        const episodes = episodesOf(show.feed);
        if (!episodes) {
          rows.push({ kind: 'reading', key: `${show.feed}|reading` });
        }
        const text_ = looked[show.feed] || '';
        const left = matching(episodes || [], text_);
        if (episodes && (episodes.length > 5 || text_)) {
          rows.push({
            kind: 'filter',
            key: `${show.feed}|filter`,
            show,
            left: left.length,
            of: episodes.length,
          });
        }
        const put = (track: Track) =>
          rows.push({
            kind: 'episode',
            key: `${show.feed}|${track.rel}`,
            track,
            named: false,
          });
        // by year, when they are of several: the newest open (all of them, looking for an episode)
        const groups = byYear(left);
        if (groups.length < 2) {
          left.forEach(put);
        } else {
          const shown = years[show.feed] || [groups[0][0]];
          for (const [year, its] of groups) {
            const yearOpen =
              !!text_ ||
              shown.includes(year) ||
              (!!target && its.some(track => track.rel === target));
            rows.push({
              kind: 'year',
              key: `${show.feed}|year ${year}`,
              feed: show.feed,
              year,
              count: its.length,
              open: yearOpen,
              fresh: its.some(isNew),
            });
            if (yearOpen) {
              its.forEach(put);
            }
          }
        }
      }
    }
  };
  if (found) {
    if (found.shows.length && found.episodes.length) {
      rows.push({ kind: 'section', key: 'shows', title: 'Shows' });
    }
    add(found.shows);
    if (found.episodes.length) {
      rows.push({ kind: 'section', key: 'episodes', title: 'Episodes' });
      found.episodes.forEach(track =>
        rows.push({
          kind: 'episode',
          key: `found|${track.rel}`,
          track,
          named: true,
        }),
      );
    }
  } else {
    add(myShows());
  }

  const rowsNow = useRef(rows);
  rowsNow.current = rows;
  // the episode looked for, once its show's are there
  const at = target
    ? rows.findIndex(
        r => r.kind === 'episode' && !r.named && r.track.rel === target,
      )
    : -1;
  useEffect(() => {
    if (at < 0) {
      return;
    }
    // (its year stays open after)
    const shown = rowsNow.current;
    const row = shown[at];
    const feed = row?.kind === 'episode' ? row.track.podcast || '' : '';
    const opened = shown.flatMap(r =>
      r.kind === 'year' && r.feed === feed && r.open ? [r.year] : [],
    );
    if (opened.length) {
      setYears(all => ({ ...all, [feed]: opened }));
    }
    const timer = setTimeout(() => {
      list.current?.scrollToIndex({
        index: at,
        viewPosition: 0.3,
        animated: false,
      });
      setTimeout(() => setTarget(null), 2500); // (lit meanwhile)
    }, 150);
    return () => clearTimeout(timer);
  }, [at]);

  if (lan && !lanDisabled) {
    return <LanPodcasts onClose={closeLan} />;
  }

  const anyOpen = rows.some(r => r.kind === 'show' && r.open);
  const mineCount = myShows().length;

  const renderItem = ({ item }: { item: Row }) => {
    if (item.kind === 'section') {
      return (
        <Text
          style={[styles.section, { color: p.dim, borderBottomColor: p.line }]}
        >
          {item.title.toUpperCase()}
        </Text>
      );
    }
    if (item.kind === 'filter') {
      const { feed, title } = item.show;
      const value = looked[feed] || '';
      return (
        <View
          style={[
            styles.row,
            styles.inside,
            { backgroundColor: p.alternate, borderBottomColor: p.line },
          ]}
        >
          <Icon name="search" size={14} color={p.placeholder} />
          <TextInput
            value={value}
            onChangeText={now => setLooked(all => ({ ...all, [feed]: now }))}
            onEndEditing={() => ui('podcast episodes filter', value)}
            placeholder="Search its episodes"
            placeholderTextColor={p.placeholder}
            accessibilityLabel={`Search the episodes of ${title}`}
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            clearButtonMode="while-editing"
            style={[styles.input, { color: p.text }]}
          />
          <Text style={[styles.detail, { color: p.dim }]}>
            {value ? `${item.left} of ${item.of}` : `${item.of} episodes`}
          </Text>
        </View>
      );
    }
    if (item.kind === 'year') {
      const { feed, year, count, open: isOpen, fresh } = item;
      return (
        <Pressable
          onPress={() => {
            ui(isOpen ? 'podcast year close' : 'podcast year open', year);
            const shown = rows
              .filter(
                (r): r is Extract<Row, { kind: 'year' }> =>
                  r.kind === 'year' && r.feed === feed && r.open,
              )
              .map(r => r.year);
            setTarget(null);
            setYears(all => ({
              ...all,
              [feed]: isOpen ? shown.filter(y => y !== year) : [...shown, year],
            }));
          }}
          disabled={!!looked[feed]}
          accessibilityRole="button"
          accessibilityState={{ expanded: isOpen }}
          accessibilityLabel={`${year || 'No date'}, ${count} episodes`}
          style={({ pressed }) => [
            styles.row,
            styles.inside,
            {
              backgroundColor: pressed ? p.highlight : p.base,
              borderBottomColor: p.line,
            },
          ]}
        >
          <View
            style={{
              transform: [{ rotate: isOpen ? '90deg' : '0deg' }],
              marginRight: 8,
            }}
          >
            <Icon name="chevron" size={12} color={p.dim} />
          </View>
          <Text
            style={[
              styles.words,
              {
                color: p.text,
                fontSize: 15,
                fontWeight: fresh ? '700' : '500',
              },
            ]}
          >
            {year || 'No date'}
          </Text>
          <Text style={[styles.detail, { color: p.dim }]}>{count}</Text>
        </Pressable>
      );
    }
    if (item.kind === 'reading') {
      return (
        <View style={styles.reading}>
          <ActivityIndicator color={p.dim} />
        </View>
      );
    }
    if (item.kind === 'show') {
      const { show } = item;
      const kept = subscribed(show.feed);
      const fresh = kept
        ? (episodesOf(show.feed) || []).filter(isNew).length
        : 0;
      return (
        <Pressable
          onPress={() => flip(show)}
          onLongPress={() => showMenu(show)}
          style={({ pressed }) => [
            styles.row,
            {
              backgroundColor: pressed ? p.highlight : p.base,
              borderBottomColor: p.line,
            },
          ]}
        >
          <View
            style={{
              transform: [{ rotate: item.open ? '90deg' : '0deg' }],
              marginRight: 8,
            }}
          >
            <Icon name="chevron" size={14} color={p.dim} />
          </View>
          {show.image ? (
            <Image
              source={{ uri: secure(show.image) }}
              style={[styles.cover, { backgroundColor: p.alternate }]}
            />
          ) : (
            <View style={[styles.cover, { backgroundColor: p.alternate }]} />
          )}
          <View style={styles.words}>
            <Text numberOfLines={1} style={[styles.show, { color: p.text }]}>
              {show.title}
            </Text>
            <Text numberOfLines={1} style={[styles.small, { color: p.dim }]}>
              {[
                fresh ? `${fresh} new` : '',
                show.author,
                show.newest ? day(show.newest) : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>
          {kept ? (
            <Pressable
              onPress={() => star(show.feed, !kept.starred)}
              hitSlop={10}
              style={styles.star}
              accessibilityRole="button"
              accessibilityLabel={
                kept.starred
                  ? `Remove the star of ${show.title}`
                  : `Star ${show.title}`
              }
            >
              <Text
                style={{
                  fontSize: 22,
                  color: kept.starred ? p.accent : p.dim,
                }}
              >
                {kept.starred ? '★' : '☆'}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              onPress={() => subscribeTo(show)}
              hitSlop={8}
              style={[styles.button, { backgroundColor: p.button }]}
              accessibilityRole="button"
            >
              <Text style={{ color: p.text, fontSize: 13 }}>Subscribe</Text>
            </Pressable>
          )}
        </Pressable>
      );
    }
    const { track } = item;
    const playing = track.rel === playingRel;
    const lit = track.rel === target;
    const played = isPlayed(track);
    const left = leftAt(track.rel);
    const coming = downloading(track.rel);
    const failure = downloadFailure(track.rel);
    return (
      <Pressable
        onPress={() => play(track)}
        onLongPress={() => episodeMenu(track)}
        style={({ pressed }) => [
          styles.row,
          !item.named && styles.inside,
          {
            backgroundColor: pressed || lit ? p.highlight : p.alternate,
            borderBottomColor: p.line,
          },
        ]}
      >
        <View style={styles.words}>
          <Text
            numberOfLines={2}
            style={{
              fontSize: 15,
              color: lit
                ? p.highlightedText
                : playing
                ? p.accent
                : played
                ? p.dim
                : p.text,
              fontWeight: playing || isNew(track) ? '600' : '400',
            }}
          >
            {track.title}
          </Text>
          <Text
            numberOfLines={1}
            style={[styles.small, { color: lit ? p.highlightedText : p.dim }]}
          >
            {[
              item.named ? track.album : '',
              day(track.published),
              left ? `left at ${formatDuration(left)}` : '',
              coming !== null ? `downloading ${Math.round(coming * 100)}%` : '',
              failure ? `not downloaded: ${failure}` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </View>
        {isDownloaded(track.rel) && (
          <View style={styles.mark}>
            <Icon name="saved" size={13} color={p.accent} />
          </View>
        )}
        {!!track.duration && (
          <Text style={[styles.detail, { color: p.dim }]}>
            {formatDuration(track.duration)}
          </Text>
        )}
      </Pressable>
    );
  };

  // how many shows, and Find nearby…: a line under the list, in landscape beside the search
  const count = mineCount
    ? `${mineCount} show${mineCount === 1 ? '' : 's'}`
    : '';
  const nearby = !lanDisabled && (
    <Pressable
      onPress={() => {
        ui('podcasts', 'find on the LAN');
        setLan(true);
      }}
      hitSlop={6}
      style={[styles.button, { backgroundColor: p.button }]}
      accessibilityRole="button"
    >
      <Text style={{ color: p.text, fontSize: 13 }}>Find nearby…</Text>
    </Pressable>
  );

  return (
    <View style={[styles.flex, { backgroundColor: p.window }]}>
      <View style={styles.top}>
        {!!found && (
          <Pressable
            onPress={mine}
            hitSlop={6}
            style={[styles.button, styles.back, { backgroundColor: p.button }]}
            accessibilityRole="button"
            accessibilityLabel="Back to my shows"
          >
            <Text style={{ color: p.text, fontSize: 13 }}>‹ My shows</Text>
          </Pressable>
        )}
        <View
          style={[
            styles.field,
            { backgroundColor: p.base, borderColor: p.line },
          ]}
        >
          <Icon name="search" size={16} color={p.placeholder} />
          <TextInput
            value={text}
            onChangeText={setText}
            onSubmitEditing={go}
            returnKeyType="search"
            placeholder="Search podcasts"
            placeholderTextColor={p.placeholder}
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
            style={[styles.input, { color: p.text }]}
          />
          {busy && <ActivityIndicator size="small" color={p.dim} />}
          <Pressable
            onPress={aboutSearch}
            hitSlop={10}
            style={[styles.about, { borderColor: p.dim }]}
            accessibilityRole="button"
            accessibilityLabel="Where podcasts are searched"
          >
            <Text allowFontScaling={false} style={[styles.i, { color: p.dim }]}>
              i
            </Text>
          </Pressable>
        </View>
        {anyOpen && (
          <Pressable
            onPress={() => {
              ui('podcasts', 'collapse all');
              setOpen(new Set());
            }}
            hitSlop={6}
            style={[styles.button, { backgroundColor: p.button }]}
            accessibilityRole="button"
            accessibilityLabel="Collapse all the shows"
          >
            <Text style={{ color: p.text, fontSize: 13 }}>Collapse</Text>
          </Pressable>
        )}
        {!found && beside && nearby}
        {!found && beside && !!count && (
          <Text style={[styles.count, { color: p.dim }]}>{count}</Text>
        )}
      </View>
      {!!status && (
        <View style={styles.status}>
          <Text style={[styles.flex, { color: p.dim, fontSize: 13 }]}>
            {status.text}
          </Text>
          {!!status.link && (
            <Pressable
              onPress={() => {
                ui('open in Spotify', status.link);
                Linking.openURL(status.link!).catch(() => {});
              }}
              style={[styles.button, { backgroundColor: p.button }]}
              accessibilityRole="button"
            >
              <Text style={{ color: p.text, fontSize: 13 }}>
                Open in Spotify
              </Text>
            </Pressable>
          )}
        </View>
      )}
      <FlatList
        ref={list}
        data={rows}
        keyExtractor={row => row.key}
        renderItem={renderItem}
        keyboardShouldPersistTaps="handled"
        // (rows not measured yet, far down a long show: near it first, then there)
        onScrollToIndexFailed={info => {
          list.current?.scrollToOffset({
            offset: info.averageItemLength * info.index,
            animated: false,
          });
          setTimeout(
            () =>
              list.current?.scrollToIndex({
                index: Math.min(info.index, rows.length - 1),
                viewPosition: 0.3,
                animated: false,
              }),
            120,
          );
        }}
        refreshControl={
          found || !mineCount ? undefined : (
            <RefreshControl
              refreshing={refreshing}
              tintColor={p.dim}
              onRefresh={async () => {
                ui('podcasts', 'look for new episodes');
                setRefreshing(true);
                await refreshPodcasts(true);
                setRefreshing(false);
              }}
            />
          )
        }
        ListEmptyComponent={
          busy ? undefined : (
            <Text style={[styles.empty, { color: p.dim }]}>
              {found
                ? ''
                : 'No shows yet: search for one above,\nor paste a link to it'}
            </Text>
          )
        }
      />
      {!found && !beside && (
        <View style={[styles.foot, { borderTopColor: p.line }]}>
          <Text style={[styles.flex, { color: p.dim, fontSize: 13 }]}>
            {count}
          </Text>
          {nearby}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  field: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 8,
  },
  input: {
    flex: 1,
    paddingVertical: Platform.OS === 'ios' ? 7 : 3,
    paddingHorizontal: 6,
    fontSize: 15,
  },
  about: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 6,
  },
  i: {
    fontSize: 12,
    lineHeight: 15,
    includeFontPadding: false,
    textAlign: 'center',
    fontWeight: '700',
  },
  button: {
    marginLeft: 8,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  count: { fontSize: 13, marginLeft: 10 },
  back: { marginLeft: 0, marginRight: 8 },
  status: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingBottom: 8,
  },
  foot: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  section: {
    fontSize: 11,
    fontWeight: '600',
    paddingHorizontal: 12,
    paddingTop: 12,
    paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  inside: { paddingLeft: 34 },
  cover: { width: 44, height: 44, borderRadius: 4, marginRight: 10 },
  words: { flex: 1 },
  show: { fontSize: 16, fontWeight: '600' },
  small: { fontSize: 12, marginTop: 2 },
  star: { paddingHorizontal: 8, paddingVertical: 4 },
  mark: { marginLeft: 6 },
  detail: { fontSize: 13, marginLeft: 8, fontVariant: ['tabular-nums'] },
  reading: { paddingVertical: 14, alignItems: 'center' },
  empty: { textAlign: 'center', marginTop: 40, lineHeight: 22 },
});
