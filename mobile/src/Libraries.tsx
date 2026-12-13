// Where the music comes from, in this order: this device (Android: its music and other audio; iOS: the Music app's
// songs, the app's own folder, a folder picked in Files); Local LAN, the Cute Music servers Bonjour finds (the
// section only when it finds some: no spinner, no "Looking…"); Public servers (when there are some): those typed by
// hand (https:// when no scheme is given) and those known by their public addresses not found on the LAN (a LAN
// server of ours away from home, or a server on the Internet), each removed with its x; the songs saved on the
// phone from a server; last, Connect to Cute Server (its URL). A LAN server with a public address shows it under
// its own ("Away from home: ...": learned once connected, so only when this phone is allowed), with its roaming
// mode: Off (the LAN only), Auto (the LAN when it answers, else the public address), Always (the public address
// only, even on the LAN; App.tsx reach). A server on the Internet has no LAN address: no roaming. (The theme:
// AppMenu.tsx.)

import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  ScrollViewInstance,
  StyleSheet,
  Text,
  TextInputInstance,
  View,
} from 'react-native';

import { Found } from './discovery';
import {
  LOCAL,
  SOURCES,
  Source,
  disabledSources,
  forgetFolder,
  localAvailable,
  localCounts,
  musicAppAccess,
  permitted,
  pickFolder,
  pickedFolder,
  setSourceEnabled,
  sourceAddress,
} from './local';
import {
  Access,
  Part,
  About,
  aboutOf,
  accessAllowed,
  DEMO_SERVER,
  isDemoServer,
  isLanUrl,
  normalizeAddress,
} from './protocol';
import { Known, ROAMING, Roaming, Saved, settings } from './settings';

// where AG CuteMusic for computers comes from (it shares its music: a Cute Music server)
const SERVER_DOWNLOAD =
  'https://download.ag-projects.com/Cute/?app=music&platform=mac';

// 4219 -> 4,219
const thousands = (n: number) =>
  String(Math.round(n || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const bare = (url: string) => url.replace(/^https?:\/\//, '');
import { usePalette } from './theme';
import { AddressField, Choice, ViewHeader } from './CuteView';
import { ui } from './log';
import { showActions } from './ActionSheet';
import {
  SAVED,
  removeSaved,
  savedLibraries,
  savedLibrary,
  useSaved,
} from './saved';

export function Libraries({
  found,
  discoveryError,
  currentId,
  currentAddress,
  lan = true,
  onRoaming,
  onParts,
  onTurnedOff,
  connecting,
  error,
  onChoose,
  onClose,
  onBack,
}: {
  found: Found[];
  discoveryError: string | null;
  currentId?: string;
  currentAddress?: string; // where the library shown was reached (its public address: roaming, or away)
  lan?: boolean; // on a LAN now (Wi-Fi); off it, nothing looked for there (network.ts)
  onRoaming: (id: string, mode: Roaming) => void;
  onParts: (id: string) => void; // its libraries chosen (settings parts): the one shown read again
  onTurnedOff?: (key: string) => void; // a library turned off (its id, URL, saved:<id> or local source's address)
  connecting?: string;
  error?: string | null;
  onChoose: (library: Saved) => void;
  onClose?: () => void;
  onBack?: () => void; // back to the player (always: with no library shown too)
}) {
  const p = usePalette();
  // (Bonjour not looking: in the logs only, the LAN section shown only with servers found)
  useEffect(() => {
    if (discoveryError) {
      console.warn(`[libraries] cannot look for libraries: ${discoveryError}`);
    }
  }, [discoveryError]);
  const [typed, setTyped] = useState<Saved[]>([]);
  // the demo server, as it answers (none: not on, no section)
  const [demo, setDemo] = useState<About | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const about = await aboutOf(DEMO_SERVER);
      if (!live) {
        return;
      }
      setDemo(about.error ? null : about);
      timer = setTimeout(look, 30000);
    };
    look();
    return () => {
      live = false;
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, []);
  // the libraries turned off (their checkboxes), by key: a server's id, a typed one's URL, a saved one's saved:<id>;
  // not asked for their access, not connected to
  const [offServers, setOffServers] = useState<string[]>([]);
  const offServersNow = useRef<string[]>([]);
  offServersNow.current = offServers;
  const [known, setKnown] = useState<Known>({});
  const [roaming, setRoaming] = useState<Record<string, Roaming>>({});
  // the libraries each server shares (as it tells them, with the access) and those chosen (none: all)
  const [shared, setShared] = useState<Record<string, Part[]>>({});
  // what each server told last (its summary: songs, libraries, version; or why it did not answer), by id (a typed
  // one's: its URL)
  const [abouts, setAbouts] = useState<Record<string, About>>({});
  const [chosen, setChosen] = useState<Record<string, string[]>>({});
  // this phone's access to each library found on the LAN, asked again every few seconds while one waits for
  // approval (every 30 s else); one approved while this view is open: connected to at once
  const [access, setAccess] = useState<Record<string, Access | undefined>>({});
  const asked = useRef<Record<string, Access | undefined>>({});
  // asked: the libraries found on the LAN (at their LAN address), and those known not found (at their public one)
  const targets = (): {
    id: string;
    name: string;
    address: string;
    saved: Saved;
  }[] => [
    ...found
      .filter(f => !offServersNow.current.includes(f.id))
      .map(f => ({
        id: f.id,
        name: f.name,
        address: f.address,
        saved: { id: f.id, name: f.name, address: f.address },
      })),
    ...Object.entries(known)
      .filter(
        ([id, k]) =>
          !found.some(f => f.id === id) &&
          k.public?.length &&
          !offServersNow.current.includes(id),
      )
      .map(([id, k]) => ({
        id,
        name: k.name,
        address: k.public[0],
        saved: { id, name: k.name, address: k.address, public: k.public },
      })),
    // typed by hand, not among those (asked at their URL: their summary)
    ...typed
      .filter(
        t =>
          !offServersNow.current.includes(t.address) &&
          !found.some(f => f.address === t.address) &&
          !Object.values(known).some(
            k => k.public?.includes(t.address) || k.address === t.address,
          ),
      )
      .map(t => ({
        id: t.address,
        name: t.name,
        address: t.address,
        saved: t,
      })),
  ];
  const targetsNow = useRef(targets);
  targetsNow.current = targets;
  const foundKey = found.map(f => f.id + f.address).join(' ');
  const knownKey = Object.keys(known).join(' ');
  const typedKey = typed.map(t => t.address).join(' ');
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const answers: Record<string, Access | undefined> = {};
      const libraries: Record<string, Part[]> = {};
      const told: Record<string, About> = {};
      await Promise.all(
        targetsNow.current().map(async t => {
          const about = await aboutOf(t.address);
          answers[t.id] = about.access;
          libraries[t.id] = about.libraries;
          told[t.id] = about;
        }),
      );
      if (!live) {
        return;
      }
      for (const t of targetsNow.current()) {
        const before = asked.current[t.id]?.state;
        const now = answers[t.id]?.state;
        if (before !== now) {
          ui('access', `${t.name}: ${now || 'unknown'}`);
        }
        if (
          before === 'pending' &&
          accessAllowed(answers[t.id]) &&
          answers[t.id]
        ) {
          onChoose(t.saved); // approved meanwhile: connected
        }
      }
      asked.current = answers;
      setAccess(answers);
      setShared(libraries);
      setAbouts(told);
      const waiting = Object.values(answers).some(a => a?.state === 'pending');
      timer = setTimeout(look, waiting ? 4000 : 30000);
    };
    look();
    return () => {
      live = false;
      if (timer) {
        clearTimeout(timer);
      }
    };
    // asked again when the libraries found or known change (the rest read through refs)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [foundKey, knownKey, typedKey, offServers.join(' ')]);
  const [text, setText] = useState('');
  // a public server's URL being changed: replaced by the one connected to (a known one forgotten: it tells its own)
  const [editing, setEditing] = useState<{
    address: string;
    id?: string;
  } | null>(null);
  const scroll = useRef<ScrollViewInstance>(null);
  const field = useRef<TextInputInstance>(null);
  // the field at the bottom in sight over the keyboard: the list's end padded by the keyboard's height (wherever
  // this view sits on the screen), then scrolled to its end
  const [keyboard, setKeyboard] = useState(0);
  const toEnd = () =>
    setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 120);
  useEffect(() => {
    const ios = Platform.OS === 'ios';
    const shown = Keyboard.addListener(
      ios ? 'keyboardWillShow' : 'keyboardDidShow',
      e => {
        setKeyboard(e.endCoordinates.height);
        if (field.current?.isFocused()) {
          toEnd();
        }
      },
    );
    const hidden = Keyboard.addListener(
      ios ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setKeyboard(0),
    );
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, []);
  const [counts, setCounts] = useState<Record<Source, number> | null>(null);
  const [allowed, setAllowed] = useState(true);
  useSaved(); // (re-rendered as songs are saved or removed)
  const saved = savedLibraries();
  const [off, setOff] = useState<Source[]>([]); // this device's sources turned off (their checkboxes)
  // A source's checkbox (key: local:<source>): turned on or off, its songs read again
  useEffect(() => {
    settings.disabledServers().then(setOffServers);
  }, []);
  // (open: the library, opened when turned on with none shown)
  const toggleServer = (key: string, name: string, open?: Saved) => {
    const on = offServers.includes(key);
    ui('library', `${name} ${on ? 'on' : 'off'}`);
    const next = on
      ? offServers.filter(other => other !== key)
      : [...offServers, key];
    setOffServers(next);
    // (saved before App connects: connect() reads it)
    return settings.setDisabledServers(next).then(() => {
      if (!on) {
        onTurnedOff?.(key); // the one shown: left
      } else if (open) {
        // turned on: opened, its songs read (whatever was shown before: the one turned on is what is wanted)
        ui('library', `${name}: turned on, opened`);
        onChoose(open);
      }
    });
  };
  const toggleSource = async (key: string) => {
    const source = key.replace(/^local:/, '') as Source;
    const on = off.includes(source);
    ui('library', `this phone: ${source} ${on ? 'on' : 'off'}`);
    await setSourceEnabled(source, on);
    setOff(await disabledSources());
    refreshCounts();
    if (!on) {
      onTurnedOff?.(sourceAddress(source)); // the one shown: left
    } else {
      chooseSource(source); // turned on: opened, its songs read
    }
  };
  const [musicAccess, setMusicAccess] = useState('notDetermined'); // (iOS) the Music app's songs
  const [folder, setFolder] = useState<string | null>(null); // (iOS) the folder picked in Files
  const refreshCounts = async () => {
    setOff(await disabledSources());
    const ok = await permitted(false);
    setAllowed(ok);
    if (Platform.OS === 'ios') {
      setMusicAccess(await musicAppAccess(false));
      setFolder(await pickedFolder());
    }
    setCounts(ok ? await localCounts() : null);
  };
  useEffect(() => {
    settings.typed().then(setTyped);
    settings.roaming().then(setRoaming);
    settings.parts().then(setChosen);
    if (localAvailable) {
      refreshCounts();
    }
  }, []);
  useEffect(() => {
    // the public addresses as kept now: learned at each connection (App.tsx rememberPublic)
    const timer = setTimeout(() => settings.known().then(setKnown), 300);
    return () => clearTimeout(timer);
  }, [currentId, currentAddress]);
  const sourceLabel = (source: Source) =>
    Platform.OS === 'ios'
      ? source === 'folder'
        ? folder || 'Folder'
        : SOURCES.find(([key]) => key === source)![1]
      : source === 'music'
      ? 'This phone'
      : source;
  const chooseSource = (source: Source) => {
    ui('library', `this phone: ${source}`);
    const address = sourceAddress(source);
    onChoose({ id: address, name: sourceLabel(source), address });
  };
  // (iOS) a folder chosen in Files: shown at once
  const chooseFolder = async () => {
    ui('library', 'this phone: picking a folder');
    const name = await pickFolder();
    if (name) {
      ui('library', `this phone: folder ${name}`);
      setFolder(name);
      chooseSource('folder');
    }
    refreshCounts();
  };
  const songs = (n: number) => `${n} song${n === 1 ? '' : 's'}`;
  // (iOS) this device's three sources: the Music app's songs (allowed first), the app's own folder, a folder in Files
  const iosRows = () => {
    const n = (source: Source) => (counts ? counts[source] : 0);
    const isOn = (source: Source) => !off.includes(source);
    // a source turned off: dimmed, not chosen, its checkbox the only way back
    const choose = (source: Source) => () =>
      isOn(source)
        ? chooseSource(source)
        : toggleSource(`local:${source}`).then(() => chooseSource(source)); // (turned on, and opened)
    const about = (source: Source, text: string) =>
      isOn(source) ? text : 'Turned off';
    const rows: React.ReactNode[] = [];
    rows.push(
      musicAccess === 'authorized'
        ? row(
            'local:music',
            'Music app',
            about(
              'music',
              `${songs(
                n('music'),
              )} on this device (not Apple Music nor iCloud-only ones)`,
            ),
            choose('music'),
            currentId === sourceAddress('music'),
            undefined,
            0,
            undefined,
            undefined,
            undefined,
            isOn('music'),
          )
        : row(
            'local:music',
            'Music app',
            musicAccess === 'notDetermined'
              ? 'Allow AG CuteMusic to play the Music app’s songs on this device'
              : 'Not allowed: Settings › AG CuteMusic › Media & Apple Music',
            async () => {
              ui('library', 'this phone: asking for the Music app');
              const answer = await musicAppAccess(true);
              setMusicAccess(answer);
              await refreshCounts();
              if (answer === 'authorized') {
                chooseSource('music');
              }
            },
            false,
          ),
    );
    rows.push(
      row(
        'local:files',
        'AG CuteMusic folder',
        about(
          'files',
          `${songs(n('files'))} · On My ${
            Platform.OS === 'ios' && Platform.isPad ? 'iPad' : 'iPhone'
          } › AG CuteMusic: copy music in with Files, or Finder on a Mac`,
        ),
        choose('files'),
        currentId === sourceAddress('files'),
        undefined,
        0,
        undefined,
        undefined,
        undefined,
        isOn('files'),
      ),
    );
    rows.push(
      folder
        ? row(
            'local:folder',
            folder,
            about(
              'folder',
              `${songs(
                n('folder'),
              )} · a folder in Files (long press: another, or forget it)`,
            ),
            choose('folder'),
            currentId === sourceAddress('folder'),
            () =>
              Alert.alert(folder, undefined, [
                { text: 'Choose another folder…', onPress: chooseFolder },
                {
                  text: 'Forget this folder',
                  style: 'destructive',
                  onPress: async () => {
                    ui('library', 'this phone: folder forgotten');
                    await forgetFolder();
                    setFolder(null);
                    refreshCounts();
                  },
                },
                { text: 'Cancel', style: 'cancel' },
              ]),
            0,
            undefined,
            undefined,
            undefined,
            isOn('folder'),
          )
        : row(
            'local:folder',
            'Choose a folder…',
            'Music in Files: iCloud Drive, a USB drive, a server',
            chooseFolder,
            false,
          ),
    );
    return rows;
  };

  const add = () => {
    ui('connect to', text);
    const address = normalizeAddress(text);
    if (!address) {
      Alert.alert(
        'Not an address',
        'A host name or IP address, with :port when not 443 (https:// is used when none is given; http:// on the LAN: its port, 47100 by default)',
      );
      return;
    }
    const entry = { name: address.replace(/^https?:\/\//, ''), address };
    const list = [
      entry,
      ...typed.filter(
        t => t.address !== address && t.address !== editing?.address,
      ),
    ].slice(0, 10);
    setTyped(list);
    settings.setTyped(list);
    if (editing?.id && known[editing.id]) {
      const rest = { ...known };
      delete rest[editing.id];
      setKnown(rest);
      settings.setKnown(rest);
    }
    setText('');
    setEditing(null);
    onChoose(entry);
  };
  // A public server removed (asked first): its addresses kept (known) and typed forgotten
  const removePublic = (
    name: string,
    id: string | undefined,
    addresses: string[],
  ) =>
    Alert.alert(`Remove ${name}?`, addresses.map(bare).join('\n'), [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () => {
          ui('remove', `${name} ${addresses.join(' ')}`);
          if (id && known[id]) {
            const rest = { ...known };
            delete rest[id];
            setKnown(rest);
            settings.setKnown(rest);
          }
          const list = typed.filter(t => !addresses.includes(t.address));
          setTyped(list);
          settings.setTyped(list);
        },
      },
    ]);
  // A typed server's URL changed: put in the field at the bottom (Connect replaces it)
  const edit = (address: string, id?: string) => {
    ui('edit', address);
    setEditing({ address, id });
    setText(address);
    field.current?.focus(); // (the keyboard up, the field over it: toEnd)
    toEnd();
  };
  // Public servers: those known by their public addresses not found on the LAN (a LAN server of ours away from
  // home, or a server on the Internet), then those typed by hand not among them
  // those not found on the LAN now: a server with a LAN address (ours, away from home: reached at its public one)
  // goes in Local LAN; Public servers are only those with none (servers on the Internet)
  const notFound = Object.entries(known).filter(
    ([id, k]) =>
      k.public?.length &&
      !found.some(f => f.id === id || f.address === k.address),
  );
  const lanKnown = notFound.filter(([, k]) => isLanUrl(k.address));
  // (the demo server: only in its own section, never among the public servers)
  const publicKnown = notFound.filter(
    ([, k]) =>
      !isLanUrl(k.address) &&
      !isDemoServer(k.address) &&
      !k.public.some(isDemoServer),
  );
  const otherTyped = typed.filter(
    t =>
      !Object.values(known).some(
        k => k.public?.includes(t.address) || k.address === t.address,
      ) && !found.some(f => f.address === t.address),
  );
  const lanTyped = otherTyped.filter(t => isLanUrl(t.address));
  const publicTyped = otherTyped.filter(
    t => !isLanUrl(t.address) && !isDemoServer(t.address),
  );
  const lanShown = (lan ? found.length : 0) + lanKnown.length + lanTyped.length;

  // (the library shown: in its own section, marked there: its radio, SHOWN, the tint and bar)
  const row = (...args: Parameters<typeof rowElement>) => rowElement(...args);
  // A library's row: tapped, shown in the browser (its radio on the right); held, its menu (Edit, Remove). The radio
  // the only control on it (libraries are no longer turned off: App.tsx turns on any left off from before).
  const rowElement = (
    key: string,
    title: string,
    subtitle: string,
    onPress: () => void,
    current: boolean,
    onLongPress?: () => void,
    indent = 0,
    extra?: React.ReactNode,
    onRemove?: () => void,
    onEdit?: () => void,
    checked?: boolean, // its checkbox (this device's sources, LAN servers): on or off; off, dimmed and not chosen
    onCheck?: () => void, // (else this device's source of the key)
    addresses?: string[], // a server's (shown collapsed: status): the spinner while connecting to one of them
    expandKey?: string, // (the key its addresses are opened by: its id; else the row's key)
  ) => (
    <Pressable
      key={key}
      onPress={onPress}
      onLongPress={() => {
        const items: {
          text: string;
          onPress: () => void;
          destructive?: boolean;
        }[] = [];
        if (onEdit) {
          items.push({ text: 'Edit address…', onPress: onEdit });
        }
        const remove = onRemove || onLongPress;
        if (remove) {
          items.push({ text: 'Remove…', onPress: remove, destructive: true });
        }
        if (items.length) {
          ui('library menu', title);
          showActions(title, items);
        }
      }}
      style={({ pressed }) => [
        styles.row,
        {
          // the one shown in the browser: tinted, an accent bar on its left (a checkbox only says available)
          backgroundColor: pressed ? p.highlight : current ? p.button : p.base,
          borderBottomColor: p.line,
          borderLeftColor: current ? p.accent : 'transparent',
        },
        styles.rowBar,
      ]}
    >
      <View style={{ flex: 1, paddingLeft: indent }}>
        <View style={styles.titleLine}>
          <Text
            style={{
              color: checked === false ? p.dim : current ? p.accent : p.text,
              fontSize: 16,
              fontWeight: current ? '600' : '400',
              flexShrink: 1,
            }}
          >
            {title}
          </Text>
          {current && (
            <Text
              style={[styles.shown, { color: p.accent, borderColor: p.accent }]}
            >
              SHOWN
            </Text>
          )}
          {/* a server's addresses, shown and hidden (status) */}
          {!!addresses?.length && checked !== false && (
            <Pressable
              onPress={() => toggleAddresses(expandKey || key)}
              hitSlop={10}
              style={styles.expander}
              accessibilityRole="button"
              accessibilityLabel="Addresses"
              accessibilityState={{
                expanded: expanded.includes(expandKey || key),
              }}
            >
              <Text style={{ color: p.dim, fontSize: 13 }}>
                {expanded.includes(expandKey || key) ? '▾' : '▸'}
              </Text>
            </Pressable>
          )}
        </View>
        {!!subtitle && (
          <Text style={{ color: p.dim, fontSize: 12, marginTop: 2 }}>
            {subtitle}
          </Text>
        )}
        {extra}
      </View>
      {/* the one shown: a radio of its own, on the right (the checkbox on the left only says available) */}
      {checked !== undefined && checked !== false && (
        <View
          style={[styles.radio, { borderColor: current ? p.accent : p.dim }]}
          accessibilityLabel={current ? `${title}: shown` : `${title}: show it`}
        >
          {current && (
            <View style={[styles.radioDot, { backgroundColor: p.accent }]} />
          )}
        </View>
      )}
      {((!!connecting &&
        [subtitle, ...(addresses || [])].some(
          a => !!a && bare(a) === bare(connecting),
        )) ||
        (connecting?.startsWith(LOCAL) && current)) && (
        <ActivityIndicator color={p.dim} />
      )}
    </Pressable>
  );

  // A known server's row (a LAN one of ours away, or a server on the Internet), a typed one's
  const knownRow = (id: string, k: Known[string]) => {
    const on = !offServers.includes(id);
    // its addresses (collapsed): a LAN server's LAN one then its Internet ones, a public server's URLs
    const addresses = isLanUrl(k.address) ? [k.address, ...k.public] : k.public;
    return row(
      `public:${id}`,
      k.name,
      on ? '' : 'Turned off',
      async () => {
        if (!on) {
          await toggleServer(id, k.name); // (a tap on one turned off: on, and opened)
        }
        ui('library', `${k.name} public`);
        onChoose({
          id,
          name: k.name,
          address: k.address,
          public: k.public,
        });
      },
      id === currentId,
      () => removePublic(k.name, id, [...k.public, k.address]),
      0,
      on ? status(id, k.address, addresses) : undefined,
      () => removePublic(k.name, id, [...k.public, k.address]),
      // (a LAN server of ours, its addresses as it tells them: nothing to edit; a server on the Internet: its URL)
      isLanUrl(k.address) ? undefined : () => edit(k.public[0], id),
      on,
      () =>
        toggleServer(id, k.name, {
          id,
          name: k.name,
          address: k.address,
          public: k.public,
        }),
      addresses,
      id,
    );
  };
  const typedRow = (t: Saved) => {
    const on = !offServers.includes(t.address);
    return row(
      `typed:${t.address}`,
      t.name,
      on ? '' : 'Turned off',
      async () => {
        if (!on) {
          await toggleServer(t.address, t.name);
        }
        ui('library', t.address);
        onChoose(t);
      },
      !!currentAddress && currentAddress === t.address,
      () => removePublic(t.name, undefined, [t.address]),
      0,
      on ? status(t.address, t.address, [t.address]) : undefined,
      () => removePublic(t.name, undefined, [t.address]),
      () => edit(t.address),
      on,
      () => toggleServer(t.address, t.name, t),
      [t.address],
      t.address,
    );
  };

  // A server's summary, as it told it last: its songs, its version (several libraries: their pills say it, All
  // with the total); not answering: why
  const summary = (id: string) => {
    const about = abouts[id];
    if (!about) {
      return <Text style={[styles.status, { color: p.dim }]}>Asking…</Text>;
    }
    if (about.error) {
      return (
        <Text style={[styles.status, styles.refused]}>
          Not answering: {about.error}
        </Text>
      );
    }
    const parts = about.libraries;
    if (parts.length > 1) {
      return null; // (its libraries' pills say it: All with the total)
    }
    const total =
      about.tracks ?? parts.reduce((sum, part) => sum + (part.tracks || 0), 0);
    let text = `${thousands(total)} songs`;
    if (parts.length === 1) {
      text += ` in ${parts[0].name}`;
    }
    if (about.version) {
      text += `  ·  AG CuteMusic ${about.version}`;
    }
    return <Text style={[styles.status, { color: p.dim }]}>{text}</Text>;
  };
  // A card's lines under its first address (a LAN server: its LAN one; a public server: its URL): a LAN server's
  // Internet address, the summary, this phone's access when waiting or refused, its libraries (pills), its roaming
  // (pills)
  const [expanded, setExpanded] = useState<string[]>([]); // the cards whose addresses are shown
  const toggleAddresses = (id: string) =>
    setExpanded(
      expanded.includes(id)
        ? expanded.filter(other => other !== id)
        : [...expanded, id],
    );
  const status = (id: string, lanAddress: string, addresses: string[]) => {
    const state = access[id];
    const line =
      state?.state === 'pending' ? (
        <Text style={[styles.status, { color: p.accent }]}>
          {state.message || 'Waiting for approval'}
        </Text>
      ) : state?.state === 'denied' || state?.state === 'revoked' ? (
        <Text style={[styles.status, styles.refused]}>
          {state.message || `Access ${state.state}`}
        </Text>
      ) : null; // approved or allowed: nothing to say
    const open = expanded.includes(id);
    return (
      <>
        {/* when opened (the ▸ by its name): its addresses (LAN first, then Internet), its pills' counts, its
            roaming */}
        {open &&
          addresses.map(address => (
            <Text
              key={address}
              style={[styles.status, styles.address, { color: p.dim }]}
            >
              {inUse(id, address)}
            </Text>
          ))}
        {summary(id)}
        {line}
        {partsOf(id, open)}
        {open && roamingChoice(id, lanAddress)}
      </>
    );
  };

  // An address as shown on its card, marked when the library shown was reached at it
  const inUse = (id: string, address: string) =>
    id === currentId && currentAddress === address
      ? `${address}  ·  in use`
      : address;

  // Its second line: the other address (topology): reached on the LAN, its public one ("Away from home"); reached
  // through the tunnel, its LAN one ("On the LAN"); with the roaming switch where the LAN is there (roamable)
  // A server sharing several libraries: All, or each of them (several may be chosen), as toggles
  // (counts: the songs in each, with All's total: only on a card opened)
  const partsOf = (id: string, counts = false) => {
    const parts = shared[id] || [];
    if (parts.length < 2) {
      return undefined;
    }
    const picked = (chosen[id] || []).filter(name =>
      parts.some(part => part.name === name),
    );
    const save = (next: string[]) => {
      const all = { ...chosen };
      if (!next.length || next.length === parts.length) {
        delete all[id]; // all of them: nothing kept
      } else {
        all[id] = next;
      }
      const count = (names: string[]) =>
        parts
          .filter(part => !names.length || names.includes(part.name))
          .reduce((sum, part) => sum + part.tracks, 0);
      ui(
        'libraries chosen',
        `${id}: ${next.join(', ') || 'all'}, ${count(next)} songs`,
      );
      setChosen(all);
      settings.setParts(all);
      onParts(id);
    };
    const chip = (label: string, on: boolean, press: () => void) => (
      <Pressable
        key={label}
        onPress={press}
        hitSlop={4}
        style={[
          styles.chip,
          { borderColor: p.line, backgroundColor: on ? p.highlight : p.button },
        ]}
      >
        <Text style={{ color: on ? p.highlightedText : p.text, fontSize: 12 }}>
          {label}
        </Text>
      </Pressable>
    );
    return (
      <View style={[styles.away, styles.chips]}>
        {chip(
          counts
            ? `All ${thousands(
                parts.reduce((sum, part) => sum + part.tracks, 0),
              )}`
            : 'All',
          !picked.length,
          () => save([]),
        )}
        {parts.map(part =>
          chip(
            counts ? `${part.name} ${thousands(part.tracks)}` : part.name,
            picked.includes(part.name),
            () =>
              save(
                picked.includes(part.name)
                  ? picked.filter(name => name !== part.name)
                  : [...picked, part.name],
              ),
          ),
        )}
      </View>
    );
  };

  // A LAN server's roaming (with a public address known): Off, Auto, Always
  const roamingChoice = (id: string, lanAddress: string) => {
    if (!known[id]?.public?.length || !isLanUrl(lanAddress)) {
      return undefined; // (a server on the Internet: no LAN address, no roaming)
    }
    const mode: Roaming = roaming[id] || 'auto';
    const choose = (next: Roaming) => {
      if (next === mode) {
        return;
      }
      const all = { ...roaming, [id]: next };
      if (next === 'auto') {
        delete all[id]; // the default
      }
      setRoaming(all);
      settings.setRoaming(all);
      onRoaming(id, next);
    };
    return (
      <Choice
        p={p}
        label="Roaming"
        items={ROAMING}
        value={mode}
        onChange={next => {
          ui('roaming', next);
          choose(next);
        }}
      />
    );
  };

  // What the view lists, on and off (the release logs): once its lists are read, and again when they change
  const onOff = (key: string) => (offServers.includes(key) ? 'off' : 'on');
  const listing = [
    `device: ${
      counts
        ? SOURCES.filter(
            ([source]) =>
              Platform.OS === 'ios' || source === 'music' || counts[source] > 0,
          )
            .map(
              ([source, label]) =>
                `${source === 'folder' ? folder || 'no folder' : label} ${
                  off.includes(source) ? 'off' : `on ${counts[source]} songs`
                }${
                  Platform.OS === 'ios' &&
                  source === 'music' &&
                  musicAccess !== 'authorized'
                    ? ` (${musicAccess})`
                    : ''
                }`,
            )
            .join(', ')
        : 'not read yet'
    }`,
    `LAN: ${
      [
        ...(lan ? found : []).map(f => `${f.name} ${onOff(f.id)}`),
        ...lanKnown.map(([id, k]) => `${k.name} ${onOff(id)} (not seen)`),
        ...lanTyped.map(t => `${t.address} ${onOff(t.address)}`),
      ].join(', ') || 'none'
    }`,
    `public: ${
      [
        ...publicKnown.map(([id, k]) => `${k.name} ${onOff(id)}`),
        ...publicTyped.map(t => `${t.address} ${onOff(t.address)}`),
      ].join(', ') || 'none'
    }`,
    `saved: ${
      saved
        .map(c => `${c.name} ${onOff(`${SAVED}:${c.id}`)} ${c.count} songs`)
        .join(', ') || 'none'
    }`,
    `demo: ${
      demo ? `${onOff(DEMO_SERVER)} ${demo.tracks ?? 0} songs` : 'not online'
    }`,
  ].join(' | ');
  useEffect(() => {
    const timer = setTimeout(() => ui('libraries listed', listing), 1500);
    return () => clearTimeout(timer);
  }, [listing]);

  // ‹ with no library shown: the first one turned on opened on the way back, in the order listed (this device's
  // sources with songs, Local LAN, public servers, saved ones, the demo server)
  const firstOn = (): Saved | undefined => {
    if (counts) {
      const source = SOURCES.find(
        ([key]) => !off.includes(key) && counts[key] > 0,
      )?.[0];
      if (source) {
        return {
          id: sourceAddress(source),
          name: sourceLabel(source),
          address: sourceAddress(source),
        };
      }
    }
    const f = (lan ? found : []).find(x => !offServers.includes(x.id));
    if (f) {
      return { id: f.id, name: f.name, address: f.address };
    }
    const k = [...lanKnown, ...publicKnown].find(
      ([id]) => !offServers.includes(id),
    );
    if (k) {
      const [id, known_] = k;
      return {
        id,
        name: known_.name,
        address: known_.address,
        public: known_.public,
      };
    }
    const t = [...lanTyped, ...publicTyped].find(
      x => !offServers.includes(x.address),
    );
    if (t) {
      return t;
    }
    const c = saved.find(x => !offServers.includes(`${SAVED}:${x.id}`));
    if (c) {
      return {
        id: `${SAVED}:${c.id}`,
        name: c.name,
        address: `${SAVED}:${c.id}`,
      };
    }
    if (demo && !offServers.includes(DEMO_SERVER)) {
      return { name: 'AG CuteMusic Demo', address: DEMO_SERVER };
    }
    return undefined;
  };
  const back = () => {
    if (!currentId && !connecting) {
      const first = firstOn();
      ui(
        'libraries',
        first ? `back: opening ${first.name}` : 'back: none turned on',
      );
      if (first) {
        onChoose(first);
      }
    }
    onBack?.();
  };

  return (
    <View style={{ flex: 1, backgroundColor: p.window }}>
      <ViewHeader
        p={p}
        title="Cute Music Libraries"
        onBack={back}
        onClose={onClose}
      />

      <ScrollView
        ref={scroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: keyboard ? keyboard + 24 : 0 }}
        onContentSizeChange={() =>
          keyboard && field.current?.isFocused() && toEnd()
        }
      >
        {!!error && <Text style={[styles.error]}>{error}</Text>}
        {(() => {
          // (the sections first, so the shown library's row is known: then on top, the sections under it)
          const sections = (
            <>
              {localAvailable && (
                <>
                  <Text style={[styles.section, { color: p.dim }]}>
                    {Platform.OS === 'ios' ? 'THIS DEVICE' : 'THIS PHONE'}
                  </Text>
                  {Platform.OS === 'ios' ? (
                    counts === null ? (
                      <ActivityIndicator color={p.dim} style={styles.waiting} />
                    ) : (
                      iosRows()
                    )
                  ) : !allowed ? (
                    <Pressable
                      onPress={async () => {
                        await permitted(true);
                        refreshCounts();
                      }}
                      style={[
                        styles.row,
                        { backgroundColor: p.base, borderBottomColor: p.line },
                      ]}
                    >
                      <Text style={{ color: p.text, fontSize: 16 }}>
                        Allow AG CuteMusic to read the music on this phone
                      </Text>
                    </Pressable>
                  ) : counts === null ? (
                    <ActivityIndicator color={p.dim} style={styles.waiting} />
                  ) : (
                    // its music, and its other audio as sources of their own (those with some)
                    SOURCES.filter(
                      ([source]) => source === 'music' || counts[source] > 0,
                    ).map(([source, label, about]) =>
                      row(
                        `local:${source}`,
                        source === 'music' ? 'This phone' : label,
                        off.includes(source)
                          ? 'Turned off'
                          : `${counts[source]} ${
                              source === 'music' ? 'songs' : `files · ${about}`
                            }`,
                        () =>
                          off.includes(source)
                            ? toggleSource(`local:${source}`).then(() =>
                                chooseSource(source),
                              )
                            : chooseSource(source),
                        currentId === sourceAddress(source),
                        undefined,
                        0,
                        undefined,
                        undefined,
                        undefined,
                        !off.includes(source),
                      ),
                    )
                  )}
                </>
              )}
              {/* the servers Bonjour found, then ours not seen now (reached at their public addresses) and those typed
            with a LAN address: the section only when there are some */}
              {lanShown > 0 && (
                <Text style={[styles.section, { color: p.dim }]}>
                  LOCAL LAN
                </Text>
              )}
              {lan &&
                found.map(f => {
                  const on = !offServers.includes(f.id);
                  return row(
                    f.key,
                    f.name,
                    on ? '' : 'Turned off',
                    async () => {
                      if (!on) {
                        await toggleServer(f.id, f.name);
                      }
                      ui('library', `${f.name} ${f.address}`);
                      onChoose({ id: f.id, name: f.name, address: f.address });
                    },
                    f.id === currentId,
                    undefined,
                    0,
                    on
                      ? status(f.id, f.address, [
                          f.address,
                          ...(known[f.id]?.public || []),
                        ])
                      : undefined,
                    undefined,
                    undefined,
                    on,
                    () =>
                      toggleServer(f.id, f.name, {
                        id: f.id,
                        name: f.name,
                        address: f.address,
                      }),
                    [f.address],
                    f.id,
                  );
                })}
              {lanKnown.map(([id, k]) => knownRow(id, k))}
              {lanTyped.map(typedRow)}
              {publicKnown.length + publicTyped.length > 0 && (
                <Text style={[styles.section, { color: p.dim }]}>
                  PUBLIC SERVERS
                </Text>
              )}
              {publicKnown.map(([id, k]) => knownRow(id, k))}
              {publicTyped.map(typedRow)}
              {/* songs of LAN libraries saved on the phone: there away from home */}
              {saved.length > 0 && (
                <>
                  <Text style={[styles.section, { color: p.dim }]}>
                    SAVED ON THIS PHONE
                  </Text>
                  {saved.map(c => {
                    const key = `${SAVED}:${c.id}`;
                    const on = !offServers.includes(key);
                    return row(
                      `saved:${c.id}`,
                      c.name,
                      on ? `${c.count} songs` : 'Turned off',
                      async () => {
                        if (!on) {
                          await toggleServer(key, c.name);
                        }
                        ui('library', `saved ${c.name}`);
                        onChoose({
                          id: `${SAVED}:${c.id}`,
                          name: c.name,
                          address: `${SAVED}:${c.id}`,
                        });
                      },
                      currentId === `${SAVED}:${c.id}`,
                      () =>
                        Alert.alert(
                          c.name,
                          `${c.count} songs saved on this phone`,
                          [
                            {
                              text: 'Remove them all from this phone',
                              style: 'destructive',
                              onPress: () =>
                                removeSaved(
                                  c.id,
                                  savedLibrary(`${SAVED}:${c.id}`).tracks,
                                ),
                            },
                            { text: 'Cancel', style: 'cancel' },
                          ],
                        ),
                      0,
                      undefined,
                      undefined,
                      undefined,
                      on,
                      () =>
                        toggleServer(key, c.name, {
                          id: key,
                          name: c.name,
                          address: key,
                        }),
                    );
                  })}
                </>
              )}
              {/* the demo server: only while it answers */}
              {!!demo && (
                <>
                  <Text style={[styles.section, { color: p.dim }]}>
                    DEMO CUTE SERVER
                  </Text>
                  {row(
                    'demo',
                    'AG CuteMusic Demo',
                    offServers.includes(DEMO_SERVER)
                      ? 'Turned off'
                      : `${thousands(demo.tracks ?? 0)} free songs${
                          demo.version
                            ? `  ·  AG CuteMusic ${demo.version}`
                            : ''
                        }`,
                    async () => {
                      if (offServers.includes(DEMO_SERVER)) {
                        await toggleServer(DEMO_SERVER, 'AG CuteMusic Demo'); // (on, and opened)
                      }
                      ui('library', 'demo server');
                      onChoose({
                        name: 'AG CuteMusic Demo',
                        address: DEMO_SERVER,
                      });
                    },
                    !!currentAddress && currentAddress === DEMO_SERVER,
                    undefined,
                    0,
                    <Text style={[styles.status, { color: p.dim }]}>
                      Free music: albums by independent artists and netlabels,
                      from the Internet Archive (archive.org), shared under
                      Creative Commons licenses.
                    </Text>,
                    undefined,
                    undefined,
                    !offServers.includes(DEMO_SERVER),
                    () =>
                      toggleServer(DEMO_SERVER, 'AG CuteMusic Demo', {
                        name: 'AG CuteMusic Demo',
                        address: DEMO_SERVER,
                      }),
                    [DEMO_SERVER],
                  )}
                </>
              )}
              {/* last: a new server, by its URL */}
              <View style={styles.connectHeader}>
                <Text
                  style={[
                    styles.section,
                    styles.connectTitle,
                    { color: p.dim },
                  ]}
                >
                  {editing
                    ? 'CHANGE THE SERVER’S URL'
                    : 'CONNECT TO CUTE SERVER'}
                </Text>
                {editing && (
                  <Pressable
                    onPress={() => {
                      setEditing(null);
                      setText('');
                    }}
                    hitSlop={10}
                  >
                    <Text style={[styles.section, { color: p.accent }]}>
                      Cancel
                    </Text>
                  </Pressable>
                )}
              </View>
              <AddressField
                p={p}
                value={text}
                onChange={setText}
                onSubmit={add}
                placeholder="CuteServer URL"
                inputRef={field}
                onFocus={toEnd}
              />
              <Pressable
                onPress={() => {
                  ui('link', SERVER_DOWNLOAD);
                  Linking.openURL(SERVER_DOWNLOAD);
                }}
                hitSlop={8}
                style={styles.download}
                accessibilityRole="link"
              >
                <Text style={{ color: p.accent }}>
                  Get your own free Cute Music server
                </Text>
              </Pressable>
            </>
          );
          return (
            <>
              <Text style={[styles.showingHint, styles.hint, { color: p.dim }]}>
                Tap a library to show it instead. Hold it to edit or remove it.
              </Text>
              {sections}
            </>
          );
        })()}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  // the library shown: its bar, its badge, its radio, in its own section
  rowBar: { borderLeftWidth: 4 },
  radio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 10,
  },
  radioDot: { width: 10, height: 10, borderRadius: 5 },
  showingHint: { fontSize: 12, marginTop: 4 },
  hint: { paddingHorizontal: 16, paddingBottom: 4 },
  shown: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.5,
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    marginLeft: 8,
    overflow: 'hidden',
  },
  section: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 20,
    marginBottom: 6,
    marginHorizontal: 12,
  },
  looking: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  error: { color: '#ff6b5a', marginHorizontal: 12, marginTop: 12 },
  waiting: { margin: 10 },
  away: { flexDirection: 'row', alignItems: 'center', marginTop: 6 },
  status: { fontSize: 12, marginTop: 4 },
  chips: { flexWrap: 'wrap' },
  chip: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 9,
    paddingVertical: 3,
    marginRight: 6,
    marginBottom: 4,
  },
  refused: { color: '#ff6b5a' },
  remove: { marginLeft: 10, padding: 4 },
  titleLine: { flexDirection: 'row', alignItems: 'center' },
  expander: { marginLeft: 8, paddingHorizontal: 4 },
  address: { marginLeft: 14, marginTop: 2 },
  download: { marginHorizontal: 12, marginTop: 10, marginBottom: 20 },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 5,
    borderWidth: 1.5,
    marginRight: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  connectHeader: { flexDirection: 'row', alignItems: 'center' },
  connectTitle: { flex: 1 },
});
