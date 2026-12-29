/**
 * AG CuteMusic for phones and tablets: plays the phone's own music (a folder, Music/ at first), or as an
 * option the music of an AG CuteMusic sharing its library on the LAN (found by Bonjour, or by address). The player: in portrait the desktop's docked column (cover, VU meter,
 * lyrics, play bar), in landscape its Amplifier view or the same column side by side, as chosen last; the browser view to find a song, back to the player from
 * its play bar.
 *
 * @format
 */

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  DeviceEventEmitter,
  Image,
  NativeModules,
  Pressable,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
  useColorScheme,
  useWindowDimensions,
  Platform,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import TrackPlayer from 'react-native-track-player';
import { useNowPlaying, useNowTrack } from './src/now';
import { startFollowing } from './src/follow';
import { startServer } from './src/server';
import { startRooms } from './src/rooms';
import { startSonos } from './src/sonos';
import { useVolumeKeys } from './src/volume';
import { startShared } from './src/shared';

import { Amp } from './src/Amp';
import { Browser } from './src/Browser';
import { Docked } from './src/Docked';
import { InfoView } from './src/InfoView';
import { useDiscovery } from './src/discovery';
import { Libraries } from './src/Libraries';
import { MiniBar } from './src/MiniBar';
import { Reveal } from './src/NowPlayingMenu';
import {
  defaultLocal,
  forgetRows,
  loadLocal,
  localAvailable,
  recordingsLibrary,
  shareTrack,
  sourceOf,
} from './src/local';
import {
  SAVED,
  loadSaved,
  removeSaved,
  savedCount,
  saveTracks,
  savedLibraries,
  savedLibrary,
} from './src/saved';
import { HistoryView } from './src/HistoryView';
import { PodcastsView, ShowEpisode } from './src/PodcastsView';
import { PODCASTS, isPodcast } from './src/episodes';
import {
  download,
  removeDownload,
  startPodcasts,
  useDownload,
} from './src/podcasts';
import { ActionSheetHost, showActions } from './src/ActionSheet';
import {
  AboutHost,
  MenuButton,
  useLibrariesMenu,
  useRecorderMenu,
  useSettingsMenu,
  useSongMenu,
} from './src/AppMenu';
import type { MenuItem } from './src/CuteMenu';
import {
  QueuedTrack,
  registerLibrary,
  reroute,
  hasQueue,
  leaveQueue,
  restoreQueue,
  switchQueue,
  setupPlayer,
  togglePlay,
  useKeepPlayback,
  useLocalArtwork,
  libraryAt,
  libraryOf,
} from './src/player';
import {
  Library,
  Track,
  editTags,
  fetchLibrary,
  renameFolder,
  renameSong,
  servedPath,
  trashSong,
  isDemoServer,
  isLanUrl,
  lanAddressOf,
} from './src/protocol';
import { QueueView } from './src/QueueView';
import {
  Saved,
  setDigitalMeters,
  setAlwaysMemos,
  setLyricsLine,
  setAmpKnob,
  setFollowLan,
  setSharePodcasts,
  useFollowLan,
  useSharePodcasts,
  settings,
  useAlwaysMemos,
  useDigitalMeters,
  useLyricsLine,
  useAmpKnob,
} from './src/settings';
import { DARK, LIGHT, ThemeContext, ThemeName } from './src/theme';
import { LOGO_SIZE } from './src/CuteMenu';
import { Section, SettingRow, SettingsView, SwitchRow } from './src/CuteView';
import {
  Recording,
  askDnd,
  deleteRecording,
  dndAllowed,
  recorderAvailable,
  recorderSettings,
  recordingAt,
  recordingsByPath,
  askPlace,
  recoverRecordings,
  useRecordings,
} from './src/recorder';
import { ui } from './src/log';
import { NeedleInertia } from './src/NeedleInertia';
import { LanNotice } from './src/LanNotice';
import { lanFresh, useLan, useLanTrouble } from './src/network';
import { startUpdater } from './src/updater';
import { Prompt, RecorderView } from './src/RecorderView';

type Tab = 'library' | 'podcasts' | 'queue' | 'history';
const TABS: [Tab, string][] = [
  ['library', 'Library'],
  ['podcasts', 'Podcasts'],
  ['queue', 'Queue'],
  ['history', 'History'],
];

// A LAN library, as its roaming mode says (Libraries; settings: roaming): off, at its LAN address only; auto (the
// default), there, else (away from home) through its public ones (the saved ones, else those it told before, once
// approved: settings' known); always, through its public ones only, even on the LAN (the tunnel tried from home).
// Refused (access) or reached: no other tried. Through a public one: its address on the LAN kept as lan.
async function reach(saved: Saved): Promise<Library> {
  const known = saved.id ? (await settings.known())[saved.id] : undefined;
  const mode = (saved.id && (await settings.roaming())[saved.id]) || 'auto';
  // of a server sharing several libraries, those chosen (Libraries); none: all
  const chosen = saved.id ? (await settings.parts())[saved.id] : undefined;
  const publics = saved.public?.length ? saved.public : known?.public || [];
  const others = publics.filter(url => url !== saved.address);
  if (mode === 'always' && !others.length) {
    throw new Error(
      'roaming always: no public address known yet (connect once nearby, approved)',
    );
  }
  let first: any = null;
  // off any LAN (mobile data alone): its LAN address not even tried
  const lan = await lanFresh();
  // a public address, or one typed by hand that is not on a LAN (a server on the Internet)
  const isPublic = publics.includes(saved.address) || !isLanUrl(saved.address);
  if (!lan && mode === 'off' && !isPublic) {
    throw new Error('roaming off: not nearby (no Wi-Fi)');
  }
  if (!lan && !isPublic && !others.length) {
    throw new Error(
      'not nearby (no Wi-Fi), and no public address known (connect once at home, approved)',
    );
  }
  const tried =
    mode === 'always' || (!lan && !isPublic)
      ? others
      : mode === 'off' && !isPublic
      ? [saved.address]
      : [saved.address, ...others];
  for (const address of tried) {
    try {
      const loaded = await fetchLibrary(address, chosen);
      if (address !== saved.address) {
        ui('library away', `${saved.name} through ${address}`);
        // its LAN address: as kept, else the one asked for when it was not a public one, else as it tells it
        loaded.lan =
          [known?.address, saved.address].find(
            a => a && !publics.includes(a) && isLanUrl(a),
          ) || lanAddressOf(loaded.lanUrls);
      }
      return loaded;
    } catch (e: any) {
      if (e?.name === 'AccessRefused') {
        throw e;
      }
      first = first || e;
    }
  }
  throw first;
}

// Its public addresses kept (forgotten when it has none any more)
async function rememberPublic(
  id: string,
  name: string,
  address: string,
  urls: string[],
) {
  const known = await settings.known();
  if ([address, ...urls].some(isDemoServer)) {
    // the demo server: never kept (Libraries' own section); one kept before, forgotten
    if (known[id]) {
      delete known[id];
      settings.setKnown(known);
    }
    return;
  }
  if (urls.length) {
    known[id] = { name, address, public: urls };
  } else if (known[id] && !known[id].public.includes(address)) {
    delete known[id];
  } else {
    return;
  }
  settings.setKnown(known);
}

// A keyboard's space, as the play button (Android: MainActivity.kt, not while typing in a field); nothing while the
// Recorder is open (what plays was paused for it). A component of its own: only it is rendered as the music stops
function SpaceKey({ active }: { active: boolean }) {
  const { playing } = useNowPlaying();
  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener('SpaceKey', () => {
      ui('space key', active ? undefined : 'ignored: the recorder is open');
      if (active) {
        togglePlay(!!playing);
      }
    });
    return () => subscription.remove();
  }, [active, playing]);
  return null;
}

function Main() {
  const system = useColorScheme();
  const [theme, setTheme] = useState<ThemeName>('dark');
  const [themeRead, setThemeRead] = useState(false); // (the one kept)
  const palette =
    theme === 'system'
      ? system === 'light'
        ? LIGHT
        : DARK
      : theme === 'light'
      ? LIGHT
      : DARK;
  // Android's own bars as the app, not as the phone (SystemBars.kt)
  useEffect(() => {
    if (themeRead) {
      NativeModules.SystemBars?.setTheme?.(theme, palette.dark);
    }
  }, [themeRead, theme, palette.dark]);
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  useEffect(
    () => ui('orientation', landscape ? 'landscape' : 'portrait'),
    [landscape],
  );
  // the player in landscape: the Amplifier, or the song's view as in portrait (Docked.tsx, side by side), as chosen
  // there last by their buttons, not by turning the device (one used in landscape only: a Cosmo Communicator);
  // null: not read yet
  const [ampChosen, setAmpChosen] = useState<boolean | null>(null);
  useEffect(() => {
    settings.get('view/landscape_amp', true).then(setAmpChosen);
  }, []);
  const chooseAmp = (on: boolean) => {
    ui('landscape view', on ? 'amplifier' : 'song');
    setAmpChosen(on);
    settings.set('view/landscape_amp', on);
  };

  const lan = useLan();
  const lanDisabled = useLanTrouble() !== null; // (LanNotice): Settings… without what is for the LAN
  const { found, error: discoveryError } = useDiscovery(lan);
  // the players on the LAN, followed as the setting says (src/follow.ts); off the LAN, none
  useEffect(() => startFollowing(lan), [lan]);
  useEffect(() => startSonos(lan), [lan]);
  useEffect(() => startRooms(lan), [lan]);
  useVolumeKeys(); // (the phone a remote: its volume keys the music's, volume.ts)
  // this phone's player on the LAN: followed and controlled by the others (src/server.ts)
  useEffect(() => {
    startServer(lan);
  }, [lan]);
  const [library, setLibrary] = useState<Library | null>(null);
  // of a server sharing several libraries, those chosen when not all (shown after its name: "ag-ubuntu1 · Albums")
  const [shownParts, setShownParts] = useState<string[]>([]);
  const [connecting, setConnecting] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [view, setView] = useState<'player' | 'browser'>('player');
  const [reveal, setReveal] = useState<Reveal | undefined>(); // the play bar's Artist / Album / Year / Song
  const [episode, setEpisode] = useState<ShowEpisode | undefined>(); // the song menu's Show in Podcasts
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false); // Info… (the song's menu)
  const sharePodcasts = useSharePodcasts();
  const [recorderOpen, setRecorderOpen] = useState(false); // the menu's Recorder…
  const [myName, setMyName] = useState(''); // Settings…: the recordings' artist
  // Settings…: the phone in Do Not Disturb while recording (Android), and whether the app has that access yet (looked
  // at again when the user comes back from Android's page for it)
  const [silenceRecording, setSilenceRecording] = useState(false);
  const [dndOk, setDndOk] = useState(false);
  const [savePlace, setSavePlace] = useState(true); // Settings…: the recordings' location
  const [placeRefused, setPlaceRefused] = useState(false);
  useEffect(() => {
    if (!settingsOpen) {
      return;
    }
    recorderSettings.artist().then(setMyName);
    recorderSettings.silence().then(setSilenceRecording);
    recorderSettings.place().then(setSavePlace);
    dndAllowed().then(setDndOk);
    const sub = AppState.addEventListener(
      'change',
      s => s === 'active' && dndAllowed().then(setDndOk),
    );
    return () => sub.remove();
  }, [settingsOpen]);
  const digitalMeters = useDigitalMeters();
  const lyricsLine = useLyricsLine(); // Settings… (the menu)
  const ampKnob = useAmpKnob(); // Settings…: the Amp's VOLUME knob under the VU meter alone
  const alwaysMemos = useAlwaysMemos(); // Settings…: this device's voice memos in every library
  // this device's voice memos (the Recorder's), shown in a library of another (a LAN one, saved songs): as songs
  // of this device's (origin: played, covered, referred to from it), read again as recordings come and go
  const recordings = useRecordings();
  const recordingsKey = recordings
    .map(r => `${r.id}:${r.name}:${r.file}`)
    .join('|');
  const [memos, setMemos] = useState<Track[]>([]);
  useEffect(() => {
    if (
      !alwaysMemos ||
      !recorderAvailable ||
      !library ||
      sourceOf(library.address) !== null ||
      !recordingsKey
    ) {
      setMemos([]);
      return;
    }
    let live = true;
    (async () => {
      try {
        const where = await recordingsLibrary(null, false);
        if (!where) {
          live && setMemos([]);
          return;
        }
        const device = await loadLocal(where.address);
        registerLibrary(device);
        const found = device.tracks
          .filter(t => recordingAt(t.rel))
          .map(t => ({ ...t, origin: device }));
        if (live) {
          setMemos(found);
          console.log(
            `[library] ${found.length} voice memos of this device shown in ${library.name}`,
          );
        }
      } catch (e: any) {
        console.warn(`[library] voice memos not shown: ${e?.message || e}`);
        live && setMemos([]);
      }
    })();
    return () => {
      live = false;
    };
  }, [alwaysMemos, library, recordingsKey]);
  const shownLibrary = useMemo(
    () =>
      library && memos.length
        ? { ...library, tracks: [...library.tracks, ...memos] }
        : library,
    [library, memos],
  );
  const followLan = useFollowLan(); // Settings…: the LAN players followed (src/follow.ts)
  const [tab, setTab] = useState<Tab>('library');
  const last = useRef<Saved | null>(null);
  const tried = useRef(new Set<string>());
  const active = useNowTrack() as QueuedTrack | undefined;
  useLocalArtwork();
  useKeepPlayback(); // the history, and the queue kept for the next start

  const connect = useCallback(async function connect(
    saved: Saved,
    quiet = false,
  ): Promise<void> {
    const local = sourceOf(saved.address) !== null; // this phone's music, or one of its other sources
    const kept = saved.address.startsWith(`${SAVED}:`); // songs of a LAN library saved on the phone
    if (!local && !kept) {
      tried.current.add(saved.address);
    }
    setConnecting(saved.address);
    setError(null);
    ui(
      'connecting',
      `${saved.name} ${saved.address}${quiet ? ' (quiet)' : ''}`,
    );
    try {
      // a library turned off in Libraries (a server, a typed URL, a saved one): not connected to (at start: the
      // phone's own music meanwhile)
      const off = local ? [] : await settings.disabledServers();
      if ([saved.id, saved.address].some(key => key && off.includes(key))) {
        throw new Error('turned off (Libraries)');
      }
      const loaded = local
        ? await loadLocal(saved.address)
        : kept
        ? (await loadSaved(), savedLibrary(saved.address))
        : await reach(saved);
      registerLibrary(loaded);
      await switchQueue(loaded, quiet); // its own queue, the one left saved (at start: what was played last)
      if (!local && !kept) {
        reroute(loaded); // its songs queued at another of its addresses: through this one now
      }
      // how many songs: of the libraries chosen of a server sharing several (their counts as it tells them)
      const chosenParts = saved.id
        ? (await settings.parts())[saved.id]
        : undefined;
      const parts = (loaded.parts || []).filter(
        part => !chosenParts?.length || chosenParts.includes(part.name),
      );
      ui(
        'library loaded',
        `${loaded.name}: ${loaded.tracks.length} songs` +
          (loaded.parts && loaded.parts.length > 1
            ? ` (${parts
                .map(part => `${part.name} ${part.tracks}`)
                .join(', ')})`
            : '') +
          (local || kept ? '' : ` through ${loaded.address}`),
      );
      setLibrary(loaded);
      setShownParts(
        loaded.parts &&
          loaded.parts.length > 1 &&
          parts.length < loaded.parts.length
          ? parts.map(part => part.name)
          : [],
      );
      setPicking(false);
      const lan =
        loaded.lan ||
        (loaded.public?.includes(saved.address)
          ? lanAddressOf(loaded.lanUrls)
          : undefined) ||
        saved.address;
      last.current = {
        id: loaded.id,
        name: loaded.name,
        address: lan,
        folder: saved.folder,
        public: loaded.public?.length ? loaded.public : saved.public,
      };
      settings.setLastLibrary(last.current);
      if (!local && !kept) {
        rememberPublic(loaded.id, loaded.name, lan, loaded.public || []);
      }
    } catch (e: any) {
      ui(
        'library failed',
        `${saved.name} ${saved.address}: ${
          e?.name === 'AbortError' ? 'no answer' : e?.message || e
        }`,
      );
      if (!quiet || local) {
        setError(
          `${saved.name}: ${
            e?.name === 'AbortError' ? 'no answer' : e?.message || e
          }`,
        );
      }
      if (quiet && !local && !kept && saved.id) {
        // away from home: what was saved from it, when there is some
        await loadSaved();
        if (savedLibraries().some(c => c.id === saved.id)) {
          setConnecting(undefined);
          connect(
            {
              id: `${SAVED}:${saved.id}`,
              name: saved.name,
              address: `${SAVED}:${saved.id}`,
            },
            true,
          );
          return;
        }
      }
      const fallback =
        quiet && !local && !kept && localAvailable
          ? await defaultLocal()
          : null;
      if (fallback) {
        // the LAN library used last is not there (away from home): the phone's own music meanwhile
        setConnecting(undefined);
        connect(fallback, true);
        return;
      }
      // (at start with nothing to connect to: what was played last stays shown, Libraries a tap away)
      if (!quiet || !(await hasQueue())) {
        setPicking(true);
      }
    } finally {
      setConnecting(undefined);
    }
  },
  []);

  // updates from the download server (the APK installed by hand: src/updater.ts)
  useEffect(() => startUpdater(), []);
  useEffect(() => startPodcasts(), []);
  // libraries are no longer turned off (Libraries: the radio alone): any left off from before, on again
  useEffect(() => {
    (async () => {
      const sources = await settings.disabledSources();
      const servers = await settings.disabledServers();
      if (sources.length || servers.length) {
        console.log(
          `[library] turned on again (no more turning off): ${[
            ...sources,
            ...servers,
          ].join(', ')}`,
        );
        await settings.setDisabledSources([]);
        await settings.setDisabledServers([]);
      }
    })();
  }, []);

  useEffect(() => {
    // the player, then the queue as it was left: the last song, where it was, paused
    setupPlayer()
      .then(restoreQueue)
      .catch(e => setError(`Player: ${e?.message || e}`));
    settings.get<ThemeName>('view/theme', 'dark').then(kept => {
      setTheme(kept);
      setThemeRead(true);
    });
    settings.lastLibrary().then(saved => {
      last.current = saved;
      if (saved) {
        connect(saved, true);
        return;
      }
      (localAvailable ? defaultLocal() : Promise.resolve(null)).then(first =>
        first ? connect(first, true) : setPicking(true),
      );
    });
  }, [connect]);

  // the library used last, found again at another address (DHCP)
  useEffect(() => {
    const wanted = last.current;
    if (library || connecting || !wanted?.id) {
      return;
    }
    const match = found.find(
      f => f.id === wanted.id && !tried.current.has(f.address),
    );
    if (match) {
      connect({ id: match.id, name: match.name, address: match.address }, true);
    }
  }, [found, library, connecting, connect]);

  useEffect(() => {
    if (!recorderOpen) {
      return;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        setRecorderOpen(false);
        return true;
      },
    );
    return () => subscription.remove();
  }, [recorderOpen]);

  useEffect(() => {
    if (!settingsOpen) {
      return;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        setSettingsOpen(false);
        return true;
      },
    );
    return () => subscription.remove();
  }, [settingsOpen]);

  useEffect(() => {
    if (!infoOpen) {
      return;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        setInfoOpen(false);
        return true;
      },
    );
    return () => subscription.remove();
  }, [infoOpen]);

  useEffect(() => {
    if (!picking) {
      return;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        setPicking(false);
        setView('browser'); // (as ‹: the main view)
        return true;
      },
    );
    return () => subscription.remove();
  }, [picking]);

  // the player in landscape: Android's back (the bars hidden by the Amplifier, a keyboard's Esc) to the browser
  const covered = recorderOpen || infoOpen || settingsOpen || picking;
  useEffect(() => {
    if (view !== 'player' || !landscape || covered) {
      return;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        ui('browser', 'back');
        setView('browser');
        return true;
      },
    );
    return () => subscription.remove();
  }, [view, landscape, covered]);

  // (the browser: the top level, Android's back leaves the app there as anywhere else's top level)

  const chooseTheme = (value: ThemeName) => {
    setTheme(value);
    settings.set('view/theme', value);
  };
  useSettingsMenu(() => setSettingsOpen(true));
  useRecorderMenu(() => setRecorderOpen(true));
  // where the user is, with the library shown and its songs (the release logs: release-logs.sh)
  const libraryNow = library
    ? `${library.name}: ${library.tracks.length} songs${
        shownParts.length ? ` (${shownParts.join(', ')})` : ''
      }, ${library.kind || 'remote'} ${library.address}`
    : connecting
    ? `connecting to ${connecting}`
    : 'no library';
  const screen = recorderOpen
    ? 'recorder'
    : picking
    ? 'libraries'
    : infoOpen
    ? 'info'
    : settingsOpen
    ? 'settings'
    : view === 'player'
    ? 'player'
    : `browser ${tab}`;
  useEffect(() => {
    ui('screen', `${screen} · ${libraryNow}`);
  }, [screen, libraryNow]);
  const libraryLabel = library
    ? [library.name, ...shownParts].join(' · ')
    : undefined;
  useLibrariesMenu(() => setPicking(true), libraryLabel);

  // The menu on the player: what plays's own actions above the app's (AppMenu: useSongMenu); the browser's: the
  // app's alone. A recording of the Recorder's (the phone's My Memos) can be deleted there.
  const song = active?.source;
  const songLibrary = libraryOf(active);
  const downloadedSong = useDownload(song?.rel); // (a podcast's episode)
  const [memo, setMemo] = useState<Recording | null>(null);
  useEffect(() => {
    let live = true;
    setMemo(null);
    // (by its path, not its genre: a recording queued before it had its tags is one too)
    if (song && songLibrary?.kind === 'local') {
      recordingsByPath().then(
        recordings => live && setMemo(recordings.get(song.rel) || null),
      );
    }
    return () => {
      live = false;
    };
  }, [song, songLibrary]);
  const reloadLocal = () => {
    forgetRows();
    if (library?.kind === 'local') {
      connect(
        { id: library.id, name: library.name, address: library.address },
        true,
      );
    }
  };
  // audio shared from another app (Telegram...): into this phone's music, played (src/shared.ts)
  const reloadLocalRef = useRef(reloadLocal);
  reloadLocalRef.current = reloadLocal;
  useEffect(() => startShared(() => reloadLocalRef.current()), []);
  // a recording left unsaved by a crash: saved now (src/recorder.ts), and shown
  useEffect(() => {
    recoverRecordings()
      .then(n => n && reloadLocalRef.current())
      .catch(e => ui('recordings not recovered', e?.message || String(e)));
  }, []);

  // A server's songs changed there (it gave this phone write rights: Browser's Edit tags…, Rename…): asked here,
  // sent to it (protocol.ts editTags, renameSong), the library shown with them as they are now
  const [tagging, setTagging] = useState<{
    tracks: Track[];
    title: string;
  } | null>(null);
  const [renaming, setRenaming] = useState<Track | null>(null);
  const [renamingFolder, setRenamingFolder] = useState<Track | null>(null);
  const changed = (updated: Map<string, Track>) => {
    setLibrary(shown => {
      if (!shown) {
        return shown;
      }
      const next = {
        ...shown,
        tracks: shown.tracks.map(t => updated.get(t.rel) || t),
      };
      registerLibrary(next);
      return next;
    });
  };
  const tagFields = (tracks: Track[]) => {
    const one = tracks.length === 1;
    const values: Record<string, (t: Track) => string> = {
      title: t => t.title || '',
      artist: t => t.artist || '',
      albumartist: t => t.albumartist || '',
      album: t => t.album || '',
      genre: t => (t.genres || []).join('; '),
      year: t => (t.year ? String(t.year) : ''),
      track: t => (t.track ? String(t.track) : ''),
      disc: t => (t.disc ? String(t.disc) : ''),
    };
    const labels: [string, string][] = [
      ['title', 'Title'],
      ['artist', 'Artist'],
      ['albumartist', 'Album artist'],
      ['album', 'Album'],
      ['genre', 'Genre (several: separated by ;)'],
      ['year', 'Year'],
      ['track', 'Track'],
      ['disc', 'Disc'],
    ];
    // (a song's own title and track number: for one song only)
    return labels
      .filter(([key]) => one || (key !== 'title' && key !== 'track'))
      .map(([key, label]) => {
        const seen = new Set(tracks.map(values[key]));
        const same = seen.size === 1;
        return {
          key,
          same,
          field: {
            label,
            initial: same ? [...seen][0] : '',
            numeric: ['year', 'track', 'disc'].includes(key),
            placeholder: same ? undefined : 'Multiple values',
          },
        };
      });
  };
  const saveTags = async (tracks: Track[], values: string[]) => {
    const fields = tagFields(tracks);
    const changes: Record<string, string> = {};
    fields.forEach(({ key, same, field }, i) => {
      const value = values[i].trim();
      // (differing ones: changed only when something is typed; the same: emptied removes the tag)
      if (same ? value !== field.initial : !!value) {
        changes[key] = value;
      }
    });
    if (!Object.keys(changes).length || !library) {
      return;
    }
    if (changes.year && !/^\d{4}$/.test(changes.year)) {
      showActions(
        'Edit tags',
        [{ text: 'OK', onPress: () => {} }],
        'The year: four digits',
      );
      return;
    }
    ui('edit tags', `${tracks.length} songs: ${JSON.stringify(changes)}`);
    const updated = new Map<string, Track>();
    const errors: string[] = [];
    for (const track of tracks) {
      const answer = await editTags(library, track.rel, changes);
      if (answer.ok && answer.track) {
        updated.set(track.rel, answer.track);
      } else {
        errors.push(`${track.title || track.rel}: ${answer.error}`);
      }
    }
    changed(updated);
    if (errors.length) {
      console.warn(`[library] tags not written: ${errors.join(' | ')}`);
      showActions(
        'Edit tags',
        [{ text: 'OK', onPress: () => {} }],
        `${errors.length} of ${tracks.length} not changed: ${errors[0]}`,
      );
    }
  };
  const saveName = async (track: Track, name: string) => {
    const base = (track.rel.split('/').pop() || '').replace(/\.[^.]+$/, '');
    if (!library || !name.trim() || name.trim() === base) {
      return;
    }
    ui('rename song', `${track.rel} -> ${name.trim()}`);
    const answer = await renameSong(library, track.rel, name.trim());
    if (!answer.ok || !answer.track) {
      console.warn(`[library] ${track.rel} not renamed: ${answer.error}`);
      showActions(
        'Rename',
        [{ text: 'OK', onPress: () => {} }],
        String(answer.error),
      );
      return;
    }
    changed(new Map([[track.rel, answer.track]]));
  };

  // The folder of a song renamed on its server (write rights there): its songs replaced, by their path before
  const saveFolderName = async (track: Track, name: string) => {
    const folder = track.rel.slice(0, track.rel.lastIndexOf('/'));
    if (!library || !name.trim() || name.trim() === folder.split('/').pop()) {
      return;
    }
    ui('rename folder', `${folder} -> ${name.trim()}`);
    const answer = await renameFolder(library, track.rel, name.trim());
    if (!answer.ok) {
      console.warn(`[library] ${folder} not renamed: ${answer.error}`);
      showActions(
        'Rename folder',
        [{ text: 'OK', onPress: () => {} }],
        String(answer.error),
      );
      return;
    }
    console.log(
      `[library] folder ${folder} -> ${answer.path} (${
        answer.tracks?.length || 0
      } songs)`,
    );
    changed(new Map((answer.tracks || []).map(t => [t.old, t.track])));
  };

  // A server's songs moved to its Trash (write rights there), once confirmed: out of the queue and the library shown
  const trashSongs = (tracks: Track[], title: string) => {
    const shown = library;
    if (!shown) {
      return;
    }
    const what = tracks.length === 1 ? `“${title}”` : `${tracks.length} songs`;
    showActions(
      `Delete ${what}?`,
      [
        {
          text: 'Delete',
          destructive: true,
          onPress: async () => {
            ui('delete songs', `${tracks.length} on ${shown.name}`);
            const gone = new Set<string>();
            const errors: string[] = [];
            for (const track of tracks) {
              const answer = await trashSong(shown, track.rel);
              if (answer.ok) {
                gone.add(track.rel);
              } else {
                errors.push(`${track.title || track.rel}: ${answer.error}`);
              }
            }
            // (out of the queue first: not played while it goes)
            try {
              const queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
              const indexes = queue
                .map((q, i) =>
                  q.library === shown.address && gone.has(q.rel) ? i : -1,
                )
                .filter(i => i >= 0);
              if (indexes.length === queue.length && queue.length) {
                await TrackPlayer.reset();
              } else if (indexes.length) {
                await TrackPlayer.remove(indexes);
              }
            } catch {}
            setLibrary(current => {
              if (!current) {
                return current;
              }
              const next = {
                ...current,
                tracks: current.tracks.filter(t => !gone.has(t.rel)),
              };
              registerLibrary(next);
              return next;
            });
            console.log(
              `[library] ${gone.size} songs moved to the Trash on ${shown.name}` +
                (errors.length ? `, not: ${errors.join(' | ')}` : ''),
            );
            if (errors.length) {
              showActions(
                'Delete',
                [{ text: 'OK', onPress: () => {} }],
                `${errors.length} of ${tracks.length} not deleted: ${errors[0]}`,
              );
            }
          },
        },
      ],
      `Moved to the Trash on ${shown.name}: taken out of its library (put back there by hand)`,
    );
  };

  const deleteMemo = (r: Recording) =>
    showActions(
      `Delete “${r.name}”?`,
      [
        {
          text: 'Delete recording',
          destructive: true,
          onPress: async () => {
            try {
              // off the queue first, where it is there: not played while its file goes
              const queue = (await TrackPlayer.getQueue()) as QueuedTrack[];
              const index = queue.findIndex(
                t => t.rel === r.file && sourceOf(t.library || '') !== null,
              );
              if (index >= 0) {
                const current = await TrackPlayer.getActiveTrackIndex();
                if (queue.length === 1) {
                  await TrackPlayer.reset();
                } else {
                  if (index === current) {
                    await (index < queue.length - 1
                      ? TrackPlayer.skipToNext()
                      : TrackPlayer.skipToPrevious());
                  }
                  await TrackPlayer.remove(index);
                }
              }
              await deleteRecording(r);
              reloadLocal();
            } catch (e: any) {
              setError(`Cannot delete ${r.name}: ${e?.message || e}`);
            }
          },
        },
      ],
      'Its audio, levels and photos are removed from the phone. This cannot be undone.',
    );
  const songItems: MenuItem[] = [];
  if (song && view === 'player') {
    songItems.push({
      text: 'Info…',
      onPress: () => {
        ui('info', song.rel);
        setInfoOpen(true);
      },
    });
    songItems.push({
      text: 'Share…',
      onPress: () => {
        ui('share', song.rel);
        shareTrack(songLibrary, song).catch(e =>
          ui('not shared', e?.message || String(e)),
        );
      },
    });
    if (library && active?.library === library.address) {
      songItems.push({
        text: 'Show in library',
        onPress: () => {
          ui('reveal', `song: ${song.rel}`);
          setReveal({ what: 'song', track: song, seq: Date.now() });
          setTab('library');
          setView('browser');
        },
      });
    }
    if (isPodcast(songLibrary)) {
      songItems.push(
        {
          text: 'Show in Podcasts',
          onPress: () => {
            ui('reveal', `episode: ${song.title}`);
            setEpisode({ track: song, seq: Date.now() });
            setTab('podcasts');
            setView('browser');
          },
        },
        {
          text: downloadedSong ? 'Remove the download' : 'Download',
          onPress: () =>
            downloadedSong ? removeDownload(song) : download([song]),
        },
      );
    } else if (songLibrary && songLibrary.kind !== 'local') {
      const saveId =
        songLibrary.kind === 'saved' ? songLibrary.savedFrom! : songLibrary.id;
      const saved = savedCount(saveId, [song]) > 0;
      if (!saved && songLibrary.kind !== 'saved') {
        songItems.push({
          text: 'Save to this phone',
          onPress: () => {
            ui('save to phone', song.rel);
            saveTracks(songLibrary, [song]);
          },
        });
      } else if (saved) {
        songItems.push({
          text: 'Remove from this phone',
          onPress: () => {
            ui('remove from phone', song.rel);
            removeSaved(saveId, [song]);
          },
        });
      }
    }
    if (memo) {
      songItems.push({
        text: 'Delete recording…',
        onPress: () => {
          ui('recording delete asked', memo.name);
          deleteMemo(memo);
        },
      });
    }
  }
  useSongMenu(songItems);

  const libraries = (
    <Libraries
      found={found}
      discoveryError={discoveryError}
      currentId={library?.id}
      currentAddress={library?.address}
      lan={lan}
      onRoaming={(id, mode) => {
        // the library shown: connected again as the mode says (its queued songs moved there: player.ts reroute)
        ui('roaming', `${id} ${mode}`);
        if (library?.id === id) {
          connect({
            id,
            name: library.name,
            address: library.lan || library.address,
            public: library.public,
          });
        }
      }}
      onParts={id => {
        // its libraries chosen again: the one shown read again with them
        if (library?.id === id) {
          connect({
            id,
            name: library.name,
            address: library.lan || library.address,
            public: library.public,
          });
        }
      }}
      onTurnedOff={async key => {
        // the library shown turned off: left (its queue kept), the first local source on instead, else none
        const shown =
          library &&
          [library.id, library.address, library.lan, ...(library.public || [])]
            .filter(Boolean)
            .includes(key);
        if (!shown) {
          return;
        }
        ui('library', `${library!.name} turned off: left`);
        await leaveQueue();
        setLibrary(null);
        last.current = null;
        settings.set('library/last', null);
        const first = localAvailable ? await defaultLocal() : null;
        if (first && first.address !== key) {
          connect(first, true);
        }
      }}
      connecting={connecting}
      error={error}
      onChoose={saved => connect(saved)}
      onClose={library ? () => setPicking(false) : undefined}
      onBack={() => {
        // back to the main view: the library's browser (not the player's one song)
        ui('libraries', 'back');
        setPicking(false);
        setView('browser');
      }}
    />
  );

  // the library shown (its libraries chosen of a server sharing several): a tap, the Libraries view; a line of its
  // own under the tabs, in landscape on theirs
  const libraryLine = tab === 'library' && !!libraryLabel && (
    <Pressable
      onPress={() => {
        ui('libraries', 'from the browser');
        setPicking(true);
      }}
      style={[
        styles.libraryLine,
        landscape ? styles.libraryBeside : { borderBottomColor: palette.line },
      ]}
      accessibilityRole="button"
      accessibilityLabel={`Library: ${libraryLabel}`}
    >
      <Text
        numberOfLines={1}
        style={[styles.libraryName, { color: palette.dim }]}
      >
        {libraryLabel}
      </Text>
      <Text style={{ color: palette.dim }}>›</Text>
    </Pressable>
  );
  const browserSide = (
    <View style={{ flex: 1, backgroundColor: palette.window }}>
      <View style={[styles.tabs, { borderBottomColor: palette.line }]}>
        {/* the app's logo, on the left of the bar, as in AG CutePhotos */}
        <Image
          source={require('./src/assets/icon.png')}
          style={styles.logo}
          accessibilityLabel="AG CuteMusic"
        />
        {TABS.map(([key, label]) => (
          <Pressable
            key={key}
            onPress={() => {
              ui('tab', key);
              setTab(key);
            }}
            style={[
              styles.tab,
              tab === key && { borderBottomColor: palette.highlight },
            ]}
          >
            <Text
              style={{
                color: tab === key ? palette.text : palette.dim,
                fontSize: 14,
                fontWeight: tab === key ? '600' : '400',
              }}
            >
              {label}
            </Text>
          </Pressable>
        ))}
        {(landscape && libraryLine) || <View style={styles.flex} />}
        {/* (the browser: the top level, no ‹; the song playing: a tap on the play bar below) */}
        <MenuButton color={palette.text} />
      </View>
      {!landscape && libraryLine}
      {tab === 'podcasts' ? (
        <PodcastsView
          playingRel={active?.library === PODCASTS ? active.rel : undefined}
          reveal={episode}
          onPlay={() => setView('player')}
        />
      ) : tab === 'queue' ? (
        <QueueView />
      ) : tab === 'history' ? (
        <HistoryView />
      ) : library ? (
        <Browser
          library={shownLibrary || library}
          onDeleteRecording={deleteMemo}
          onEditTags={(tracks, title) => {
            ui('edit tags', `${title}: ${tracks.length} songs`);
            setTagging({ tracks, title });
          }}
          onTrash={(tracks, title) => {
            ui('delete songs asked', `${title}: ${tracks.length}`);
            trashSongs(tracks, title);
          }}
          onRenameFolder={track => {
            ui('rename folder asked', track.rel);
            setRenamingFolder(track);
          }}
          onRename={track => {
            ui('rename song', track.rel);
            setRenaming(track);
          }}
          playingRel={
            active &&
            (active.library === library.address ||
              memos.some(m => m.origin?.address === active.library))
              ? active.rel
              : undefined
          }
          reveal={reveal}
        />
      ) : (
        <View style={styles.center}>
          {connecting ? (
            <ActivityIndicator color={palette.dim} />
          ) : (
            <Pressable
              onPress={() => {
                ui('libraries', 'from no library');
                setPicking(true);
              }}
              hitSlop={10}
            >
              <Text style={{ color: palette.dim }}>No library</Text>
              <Text style={{ color: palette.accent, marginTop: 8 }}>
                Choose one…
              </Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );

  const player = view === 'player';
  return (
    <ThemeContext.Provider value={palette}>
      <StatusBar barStyle={palette.dark ? 'light-content' : 'dark-content'} />
      <SafeAreaView
        edges={['top', 'left', 'right', 'bottom']}
        style={{
          flex: 1,
          backgroundColor:
            player && !picking && !settingsOpen && !recorderOpen && !infoOpen
              ? palette.visual
              : palette.window,
        }}
      >
        {recorderOpen ? (
          // Recorder…: a view of its own, as Settings (its recordings go to the library's Recordings)
          <RecorderView
            onClose={() => {
              ui('recorder', 'closed');
              setRecorderOpen(false);
              // the phone's music read again: the recordings just saved in it (by year, album, My Memos)
              if (library?.kind === 'local') {
                connect(
                  {
                    id: library.id,
                    name: library.name,
                    address: library.address,
                  },
                  true,
                );
              }
            }}
            onShowInLibrary={async file => {
              // the recordings where they are shown, nothing turned on: the library shown when it has them (this
              // device's, or any with "Always show my voice memos"), else one of this device's that is on
              setRecorderOpen(false);
              const here =
                !!library &&
                (sourceOf(library.address) !== null || alwaysMemos);
              let address = library?.address;
              if (!here) {
                const where = await recordingsLibrary(library?.address, false);
                if (!where) {
                  ui('library', 'recordings: no library of this device on');
                  setError(
                    'Your recordings are in this device’s libraries, all turned off (Libraries)',
                  );
                  setTab('library');
                  setView('browser');
                  return;
                }
                ui('library', `recordings in ${where.name}`);
                forgetRows();
                await connect({
                  id: where.address,
                  name: where.name,
                  address: where.address,
                });
                address = where.address;
              } else {
                ui('library', `recordings in ${library!.name}, as shown`);
              }
              const track = file
                ? libraryAt(address || '')?.tracks.find(t => t.rel === file) ||
                  memos.find(t => t.rel === file)
                : undefined;
              if (track) {
                setReveal({ what: 'song', track, seq: Date.now() });
              }
              setTab('library');
              setView('browser');
            }}
          />
        ) : infoOpen ? (
          // Info…: what plays, in detail
          <InfoView
            onClose={() => {
              ui('info', 'closed');
              setInfoOpen(false);
            }}
          />
        ) : settingsOpen ? (
          // Settings…: a view of its own, as Libraries
          <SettingsView
            p={palette}
            title="Cute Music settings"
            theme={theme}
            onTheme={value => {
              ui('theme', value);
              chooseTheme(value);
            }}
            onClose={() => setSettingsOpen(false)}
          >
            <Section p={palette} title="Player" />
            <SwitchRow
              p={palette}
              label="Lyrics line"
              detail="Always show it"
              value={lyricsLine}
              onChange={on => {
                ui('lyrics line', on ? 'on' : 'off');
                setLyricsLine(on);
              }}
            />
            {!lanDisabled && (
              <SwitchRow
                p={palette}
                label="Follow nearby players"
                detail="Follow the player that starts last"
                value={followLan}
                onChange={on => {
                  ui('follow the LAN players', on ? 'on' : 'off');
                  setFollowLan(on);
                }}
              />
            )}
            {!lanDisabled && (
              <>
                <Section p={palette} title="Podcasts" />
                <SwitchRow
                  p={palette}
                  label="Share my podcasts nearby"
                  detail="Anyone on this Wi-Fi can see the list"
                  value={sharePodcasts}
                  onChange={on => {
                    ui('share podcasts', on ? 'on' : 'off');
                    setSharePodcasts(on);
                  }}
                />
              </>
            )}
            <Section p={palette} title="Recorder" />
            <SettingRow
              p={palette}
              label="Your name"
              detail="The recordings' artist"
            >
              <TextInput
                value={myName}
                onChangeText={setMyName}
                onEndEditing={() => {
                  ui('recorder artist', myName);
                  recorderSettings.setArtist(myName);
                }}
                placeholder="Name"
                placeholderTextColor={palette.placeholder}
                style={[
                  styles.nameField,
                  { color: palette.text, borderColor: palette.line },
                ]}
              />
            </SettingRow>
            {recorderAvailable && (
              <SwitchRow
                p={palette}
                label="Always show my voice memos"
                detail="In every library, not only this one's"
                value={alwaysMemos}
                onChange={on => {
                  ui('always show memos', on ? 'on' : 'off');
                  setAlwaysMemos(on);
                }}
              />
            )}
            {recorderAvailable && (
              <SwitchRow
                p={palette}
                label="Save the location"
                detail={
                  savePlace && placeRefused
                    ? 'Allow Location in this app’s settings'
                    : 'Where each recording was made, kept on this device'
                }
                value={savePlace}
                onChange={async on => {
                  ui('recorder location', on ? 'on' : 'off');
                  setSavePlace(on);
                  recorderSettings.setPlace(on);
                  setPlaceRefused(on && !(await askPlace(true)));
                }}
              />
            )}
            {Platform.OS === 'android' && recorderAvailable && (
              <SwitchRow
                p={palette}
                label="Silence the phone while recording"
                detail={
                  silenceRecording && !dndOk
                    ? 'Allow Do Not Disturb access (switch off and on)'
                    : 'Do Not Disturb, alarms only'
                }
                value={silenceRecording}
                onChange={on => {
                  ui('recorder silence', on ? 'on' : 'off');
                  setSilenceRecording(on);
                  recorderSettings.setSilence(on);
                  if (on) {
                    dndAllowed().then(ok => {
                      setDndOk(ok);
                      if (!ok) {
                        ui(
                          'recorder silence',
                          'asking for Do Not Disturb access',
                        );
                        askDnd();
                      }
                    });
                  }
                }}
              />
            )}
            <Section p={palette} title="Meters" />
            <NeedleInertia />
            <SwitchRow
              p={palette}
              label="Digital VU meters"
              detail="Don't do it"
              value={digitalMeters}
              onChange={on => {
                ui('digital meters', on ? 'on' : 'off');
                setDigitalMeters(on);
              }}
            />
            <SwitchRow
              p={palette}
              label="Show amp volume knob"
              detail="Under the VU meter alone"
              value={ampKnob}
              onChange={on => {
                ui('amp volume knob', on ? 'on' : 'off');
                setAmpKnob(on);
              }}
            />
          </SettingsView>
        ) : picking ? (
          // Libraries…: a view of its own, in place of the player or the browser (as in AG CutePhotos)
          libraries
        ) : player ? (
          landscape && ampChosen === null ? null : landscape && ampChosen ? (
            <Amp
              onBrowse={() => setView('browser')}
              onSong={() => chooseAmp(false)}
              onLibraries={() => setPicking(true)}
              active={!picking}
            />
          ) : (
            <Docked
              onBrowse={() => setView('browser')}
              landscape={landscape}
              onAmp={landscape ? () => chooseAmp(true) : undefined}
              browsable={!!library && active?.library === library.address}
              onReveal={(what, track) => {
                ui('reveal', `${what}: ${track.rel}`);
                if (track.podcast) {
                  setEpisode({ track, seq: Date.now() });
                  setTab('podcasts');
                } else {
                  setReveal({ what, track, seq: Date.now() });
                  setTab('library');
                }
                setView('browser');
              }}
              active={!picking}
              library={libraryLabel}
            />
          )
        ) : (
          <>
            {browserSide}
            <MiniBar
              onOpen={() => {
                ui('player');
                setView('player');
              }}
            />
            <LanNotice />
          </>
        )}
      </SafeAreaView>
      {tagging && (
        <Prompt
          title={
            tagging.tracks.length > 1
              ? `Edit tags: ${tagging.title}`
              : 'Edit tags'
          }
          message={
            tagging.tracks.length > 1
              ? `${tagging.tracks.length} songs, on ${library?.name}`
              : `Shown as: ${tagging.title}\nFile: ${
                  library
                    ? servedPath(library, tagging.tracks[0].rel)
                    : tagging.tracks[0].rel
                }\nOn ${library?.name}`
          }
          fields={tagFields(tagging.tracks).map(f => f.field)}
          ok="Save"
          onDone={values => {
            const { tracks } = tagging;
            setTagging(null);
            if (values) {
              saveTags(tracks, values);
            }
          }}
        />
      )}
      {renaming && (
        <Prompt
          title="Rename"
          message={`${renaming.rel.split('/').pop()}, on ${
            library?.name
          }: its folder and extension kept`}
          fields={[
            {
              label: 'Name',
              initial: (renaming.rel.split('/').pop() || '').replace(
                /\.[^.]+$/,
                '',
              ),
            },
          ]}
          ok="Rename"
          onDone={values => {
            const track = renaming;
            setRenaming(null);
            if (values) {
              saveName(track, values[0]);
            }
          }}
        />
      )}
      {renamingFolder && (
        <Prompt
          title="Rename folder"
          message={`${renamingFolder.rel.slice(
            0,
            renamingFolder.rel.lastIndexOf('/'),
          )}, on ${library?.name}: its songs go with it`}
          fields={[
            {
              label: 'Folder name',
              initial:
                renamingFolder.rel
                  .slice(0, renamingFolder.rel.lastIndexOf('/'))
                  .split('/')
                  .pop() || '',
            },
          ]}
          ok="Rename"
          onDone={values => {
            const track = renamingFolder;
            setRenamingFolder(null);
            if (values) {
              saveFolderName(track, values[0]);
            }
          }}
        />
      )}
      <SpaceKey active={!recorderOpen} />
      <ActionSheetHost />
      <AboutHost />
    </ThemeContext.Provider>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Main />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  logo: { width: LOGO_SIZE, height: LOGO_SIZE, marginRight: 6 },
  tabs: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 48,
    paddingLeft: 12,
    paddingRight: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tab: {
    flexShrink: 0,
    paddingHorizontal: 7,
    paddingVertical: 10,
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  libraryLine: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  libraryBeside: { flex: 1, marginLeft: 8, borderBottomWidth: 0 },
  libraryName: { flex: 1, fontSize: 13 },
  flex: { flex: 1 },
  nameField: {
    minWidth: 140,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    fontSize: 15,
  },
});
