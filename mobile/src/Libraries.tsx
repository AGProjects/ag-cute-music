// Where the music comes from: this phone (a folder of its music, Music/ at first: the default), or a library on
// the LAN, found (Bonjour) or typed (host or host:port) as the desktop's "Connect to a library..."; away from home,
// those that told their public addresses and are not found on the LAN (reached through them). A LAN library with a
// public address shows it under its own ("Away from home: ...": learned once connected, so only when this phone is
// allowed: the library tells it to no other), with its roaming mode: Off (the LAN only), Auto (the LAN when it
// answers, else the public address), Always (the public address only, even on the LAN: the tunnel tried from home;
// App.tsx reach). (The theme: in the app's menu, AppMenu.tsx.)

import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { Found } from './discovery';
import {
  LOCAL,
  SOURCES,
  Source,
  localAvailable,
  localCounts,
  permitted,
  sourceAddress,
} from './local';
import {
  Access,
  Part,
  aboutOf,
  accessAllowed,
  normalizeAddress,
} from './protocol';
import { Known, ROAMING, Roaming, Saved, settings } from './settings';

const bare = (url: string) => url.replace(/^https?:\/\//, '');
import { usePalette } from './theme';
import { IconButton, Segmented } from './ui';
import { ui } from './log';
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
  connecting,
  error,
  onChoose,
  onClose,
}: {
  found: Found[];
  discoveryError: string | null;
  currentId?: string;
  currentAddress?: string; // where the library shown was reached (its public address: roaming, or away)
  lan?: boolean; // on a LAN now (Wi-Fi); off it, nothing looked for there (network.ts)
  onRoaming: (id: string, mode: Roaming) => void;
  onParts: (id: string) => void; // its libraries chosen (settings parts): the one shown read again
  connecting?: string;
  error?: string | null;
  onChoose: (library: Saved) => void;
  onClose?: () => void;
}) {
  const p = usePalette();
  const [typed, setTyped] = useState<Saved[]>([]);
  const [known, setKnown] = useState<Known>({});
  const [roaming, setRoaming] = useState<Record<string, Roaming>>({});
  // the libraries each server shares (as it tells them, with the access) and those chosen (none: all)
  const [shared, setShared] = useState<Record<string, Part[]>>({});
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
    ...found.map(f => ({
      id: f.id,
      name: f.name,
      address: f.address,
      saved: { id: f.id, name: f.name, address: f.address },
    })),
    ...Object.entries(known)
      .filter(([id, k]) => !found.some(f => f.id === id) && k.public?.length)
      .map(([id, k]) => ({
        id,
        name: k.name,
        address: k.public[0],
        saved: { id, name: k.name, address: k.address, public: k.public },
      })),
  ];
  const targetsNow = useRef(targets);
  targetsNow.current = targets;
  const foundKey = found.map(f => f.id + f.address).join(' ');
  const knownKey = Object.keys(known).join(' ');
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const answers: Record<string, Access | undefined> = {};
      const libraries: Record<string, Part[]> = {};
      await Promise.all(
        targetsNow.current().map(async t => {
          const about = await aboutOf(t.address);
          answers[t.id] = about?.access;
          libraries[t.id] = about?.libraries || [];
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
  }, [foundKey, knownKey]);
  const [text, setText] = useState('');
  const [counts, setCounts] = useState<Record<Source, number> | null>(null);
  const [allowed, setAllowed] = useState(true);
  useSaved(); // (re-rendered as songs are saved or removed)
  const saved = savedLibraries();
  const refreshCounts = async () => {
    const ok = await permitted(false);
    setAllowed(ok);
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
  const chooseSource = (source: Source) => {
    ui('library', `this phone: ${source}`);
    const address = sourceAddress(source);
    onChoose({
      id: address,
      name: source === 'music' ? 'This phone' : source,
      address,
    });
  };

  const add = () => {
    ui('connect to', text);
    const address = normalizeAddress(text);
    if (!address) {
      Alert.alert(
        'Not an address',
        'A host name or IP address, with :port when not 47100',
      );
      return;
    }
    const entry = { name: address.replace(/^https?:\/\//, ''), address };
    const list = [entry, ...typed.filter(t => t.address !== address)].slice(
      0,
      10,
    );
    setTyped(list);
    settings.setTyped(list);
    setText('');
    onChoose(entry);
  };
  const forget = (address: string) => {
    ui('forget', address);
    const list = typed.filter(t => t.address !== address);
    setTyped(list);
    settings.setTyped(list);
  };

  const row = (
    key: string,
    title: string,
    subtitle: string,
    onPress: () => void,
    current: boolean,
    onLongPress?: () => void,
    indent = 0,
    extra?: React.ReactNode,
  ) => (
    <Pressable
      key={key}
      onPress={onPress}
      onLongPress={onLongPress}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: pressed ? p.highlight : p.base,
          borderBottomColor: p.line,
        },
      ]}
    >
      <View style={{ flex: 1, paddingLeft: indent }}>
        <Text
          style={{
            color: current ? p.accent : p.text,
            fontSize: 16,
            fontWeight: current ? '600' : '400',
          }}
        >
          {title}
        </Text>
        <Text style={{ color: p.dim, fontSize: 12, marginTop: 2 }}>
          {subtitle}
        </Text>
        {extra}
      </View>
      {((!!connecting && bare(connecting) === subtitle) ||
        (connecting?.startsWith(LOCAL) && current)) && (
        <ActivityIndicator color={p.dim} />
      )}
    </Pressable>
  );

  // Under a library: this phone's access to it when waiting or refused (approved: nothing), then its other address (the public one on the LAN, the LAN one
  // away: notHere) and the roaming switch, whenever its public address is known (told only once allowed)
  const status = (id: string, lanAddress: string, notHere = false) => {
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
    const roam = away(id, lanAddress, notHere);
    const parts = partsOf(id);
    return line || roam || parts ? (
      <>
        {line}
        {parts}
        {roam}
      </>
    ) : undefined;
  };

  // Whether the library shown was reached through its public address (the tunnel), not its LAN one
  const throughPublic = (id: string) =>
    id === currentId &&
    !!currentAddress &&
    !!known[id]?.public?.includes(currentAddress);
  // A library's first line: the address it is reached at (the one connected to, for the library shown)
  const reachedAt = (id: string, usual: string) =>
    bare(id === currentId && currentAddress ? currentAddress : usual);

  // Its second line: the other address (topology): reached on the LAN, its public one ("Away from home"); reached
  // through the tunnel, its LAN one ("On the LAN"); with the roaming switch where the LAN is there (roamable)
  // A server sharing several libraries: All, or each of them (several may be chosen), as toggles
  const partsOf = (id: string) => {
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
        {chip('All', !picked.length, () => save([]))}
        {parts.map(part =>
          chip(`${part.name} ${part.tracks}`, picked.includes(part.name), () =>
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

  const away = (id: string, lanAddress: string, notHere = false) => {
    const url = known[id]?.public?.[0];
    if (!url) {
      return undefined;
    }
    const mode: Roaming = roaming[id] || 'auto';
    const other =
      throughPublic(id) || notHere
        ? `On the LAN: ${bare(lanAddress)}`
        : `Away from home: ${bare(url)}`;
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
      <>
        <Text style={[styles.status, { color: p.dim }]}>{other}</Text>
        <View style={styles.away}>
          <Text style={{ color: p.dim, fontSize: 12, marginRight: 8 }}>
            Roaming
          </Text>
          <Segmented compact items={ROAMING} value={mode} onChange={choose} />
        </View>
      </>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: p.window }}>
      <View style={[styles.header, { borderBottomColor: p.line }]}>
        <Text style={[styles.heading, { color: p.text }]}>
          Cute Music Libraries
        </Text>
        {onClose && <IconButton name="close" onPress={onClose} label="Close" />}
      </View>
      <ScrollView keyboardShouldPersistTaps="handled">
        {!!error && <Text style={[styles.error]}>{error}</Text>}
        {localAvailable && (
          <>
            <Text style={[styles.section, { color: p.dim }]}>THIS PHONE</Text>
            {!allowed ? (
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
                  `${counts[source]} ${
                    source === 'music' ? 'songs' : `files · ${about}`
                  }`,
                  () => chooseSource(source),
                  currentId === sourceAddress(source),
                ),
              )
            )}
          </>
        )}
        {/* songs of LAN libraries saved on the phone: there away from home */}
        {saved.length > 0 && (
          <>
            <Text style={[styles.section, { color: p.dim }]}>
              SAVED ON THIS PHONE
            </Text>
            {saved.map(c =>
              row(
                `saved:${c.id}`,
                c.name,
                `${c.count} songs`,
                () => {
                  ui('library', `saved ${c.name}`);
                  onChoose({
                    id: `${SAVED}:${c.id}`,
                    name: c.name,
                    address: `${SAVED}:${c.id}`,
                  });
                },
                currentId === `${SAVED}:${c.id}`,
                () =>
                  Alert.alert(c.name, `${c.count} songs saved on this phone`, [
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
                  ]),
              ),
            )}
          </>
        )}
        <Text style={[styles.section, { color: p.dim }]}>
          CUTE MUSIC SERVERS ON LAN
        </Text>
        {!lan && (
          <View style={styles.looking}>
            <Text style={{ color: p.dim, flex: 1 }}>
              No Wi-Fi: not on a LAN, nothing looked for there. Libraries are
              reached through their public addresses (Away from home, below).
            </Text>
          </View>
        )}
        {lan && found.length === 0 && (
          <View style={styles.looking}>
            <ActivityIndicator color={p.dim} />
            <Text style={{ color: p.dim, marginLeft: 10, flex: 1 }}>
              {discoveryError
                ? `Cannot look for libraries: ${discoveryError}`
                : 'Looking… (AG CuteMusic with File → Share my library on the LAN, or --headless)'}
            </Text>
          </View>
        )}
        {found.map(f =>
          row(
            f.key,
            f.name,
            reachedAt(f.id, f.address),
            () => {
              ui('library', `${f.name} ${f.address}`);
              onChoose({ id: f.id, name: f.name, address: f.address });
            },
            f.id === currentId,
            undefined,
            0,
            status(f.id, f.address),
          ),
        )}
        {Object.entries(known)
          .filter(([id]) => !found.some(f => f.id === id))
          .map(([id, k], index) => (
            <React.Fragment key={`away:${id}`}>
              {index === 0 && (
                <Text style={[styles.section, { color: p.dim }]}>
                  AWAY FROM HOME
                </Text>
              )}
              {row(
                `away:${id}`,
                k.name,
                reachedAt(id, k.public[0]),
                () => {
                  ui('library', `${k.name} away`);
                  onChoose({
                    id,
                    name: k.name,
                    address: k.address,
                    public: k.public,
                  });
                },
                id === currentId,
                () =>
                  Alert.alert(k.name, k.public.join('\n'), [
                    {
                      text: 'Forget',
                      style: 'destructive',
                      onPress: () => {
                        const rest = { ...known };
                        delete rest[id];
                        setKnown(rest);
                        settings.setKnown(rest);
                      },
                    },
                    { text: 'Cancel', style: 'cancel' },
                  ]),
                0,
                status(id, k.address, true),
              )}
            </React.Fragment>
          ))}
        <Text style={[styles.section, { color: p.dim }]}>BY ADDRESS</Text>
        <View style={styles.addRow}>
          <TextInput
            value={text}
            onChangeText={setText}
            onSubmitEditing={add}
            placeholder="host or host:port"
            placeholderTextColor={p.placeholder}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="go"
            style={[
              styles.input,
              { color: p.text, backgroundColor: p.base, borderColor: p.line },
            ]}
          />
          <Pressable
            onPress={add}
            style={[styles.button, { backgroundColor: p.button }]}
          >
            <Text style={{ color: p.text }}>Connect</Text>
          </Pressable>
        </View>
        {typed.map(t =>
          row(
            t.address,
            t.name,
            t.address,
            () => {
              ui('library', t.address);
              onChoose(t);
            },
            false,
            () =>
              Alert.alert(t.name, undefined, [
                {
                  text: 'Forget',
                  style: 'destructive',
                  onPress: () => forget(t.address),
                },
                { text: 'Cancel', style: 'cancel' },
              ]),
          ),
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  heading: { fontSize: 17, fontWeight: '600' },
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
  addRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    marginBottom: 6,
  },
  input: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 15,
  },
  button: {
    marginLeft: 8,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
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
});
