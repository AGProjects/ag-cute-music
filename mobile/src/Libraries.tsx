// Where the music comes from: this phone (a folder of its music, Music/ at first: the default), or a library on
// the LAN, found (Bonjour) or typed (host or host:port) as the desktop's "Connect to a library..."; away from home,
// those that told their public addresses and are not found on the LAN (reached through them). A LAN library with a
// public address shows it under its own ("Away from home: ...": learned once connected, so only when this phone is
// allowed: the library tells it to no other), with Enable roaming: that library reached only
// through it, even on the LAN (the tunnel tried from home; App.tsx reach). (The theme: in the app's menu, AppMenu.tsx.)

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
import { Access, accessAllowed, accessOf, normalizeAddress } from './protocol';
import { Known, Saved, settings } from './settings';

const bare = (url: string) => url.replace(/^https?:\/\//, '');
import { usePalette } from './theme';
import { IconButton } from './ui';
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
  onRoaming,
  connecting,
  error,
  onChoose,
  onClose,
}: {
  found: Found[];
  discoveryError: string | null;
  currentId?: string;
  currentAddress?: string; // where the library shown was reached (its public address: roaming, or away)
  onRoaming: (id: string, on: boolean) => void;
  connecting?: string;
  error?: string | null;
  onChoose: (library: Saved) => void;
  onClose?: () => void;
}) {
  const p = usePalette();
  const [typed, setTyped] = useState<Saved[]>([]);
  const [known, setKnown] = useState<Known>({});
  const [roaming, setRoaming] = useState<Record<string, boolean>>({});
  // this phone's access to each library found on the LAN, asked again every few seconds while one waits for
  // approval (every 30 s else); one approved while this view is open: connected to at once
  const [access, setAccess] = useState<Record<string, Access | undefined>>({});
  const asked = useRef<Record<string, Access | undefined>>({});
  const foundNow = useRef(found);
  foundNow.current = found;
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const answers: Record<string, Access | undefined> = {};
      await Promise.all(
        foundNow.current.map(async f => {
          answers[f.id] = await accessOf(f.address);
        }),
      );
      if (!live) {
        return;
      }
      for (const f of foundNow.current) {
        const before = asked.current[f.id]?.state;
        const now = answers[f.id]?.state;
        if (before !== now) {
          ui('access', `${f.name}: ${now || 'unknown'}`);
        }
        if (
          before === 'pending' &&
          accessAllowed(answers[f.id]) &&
          answers[f.id]
        ) {
          onChoose({ id: f.id, name: f.name, address: f.address }); // approved meanwhile: connected
        }
      }
      asked.current = answers;
      setAccess(answers);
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
    // asked again when the libraries found change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [found.map(f => f.id + f.address).join(' ')]);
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

  // A LAN library's address away from home (told once this phone is allowed), and its roaming switch
  // Under a LAN library: this phone's access to it, then its address away from home and the roaming switch (offered
  // once access is allowed; while on, always, to turn it off)
  const status = (id: string, lan: string) => {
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
      ) : state?.state === 'approved' ? (
        <Text style={[styles.status, { color: p.dim }]}>
          Access approved{state.number ? ` (client ${state.number})` : ''}
        </Text>
      ) : null;
    const allowed = accessAllowed(state) && !!state;
    // its public address only once allowed (or roaming on: to turn it off)
    const roam = allowed || roaming[id] ? away(id, allowed, lan) : undefined;
    return line || roam ? (
      <>
        {line}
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
  const away = (id: string, allowed: boolean, lan: string, roamable = true) => {
    const url = known[id]?.public?.[0];
    if (!url) {
      return undefined;
    }
    const on = !!roaming[id];
    const other =
      throughPublic(id) || !roamable
        ? `On the LAN: ${bare(lan)}`
        : `Away from home: ${bare(url)}`;
    const toggle = () => {
      const next = { ...roaming, [id]: !on };
      if (on) {
        delete next[id];
      }
      setRoaming(next);
      settings.setRoaming(next);
      onRoaming(id, !on);
    };
    return (
      <View style={styles.away}>
        <Text style={{ color: p.dim, fontSize: 12, flex: 1 }}>{other}</Text>
        {roamable && (allowed || on) && (
          <Pressable
            onPress={toggle}
            hitSlop={6}
            style={[
              styles.roaming,
              { backgroundColor: on ? p.accent : p.button },
            ]}
          >
            <Text
              style={{
                color: on ? '#000' : p.text,
                fontSize: 12,
                fontWeight: '600',
              }}
            >
              {on ? 'Roaming on' : 'Enable roaming'}
            </Text>
          </Pressable>
        )}
      </View>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: p.window }}>
      <View style={[styles.header, { borderBottomColor: p.line }]}>
        <Text style={[styles.heading, { color: p.text }]}>Libraries</Text>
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
          ON THE LAN · FOUND
        </Text>
        {found.length === 0 && (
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
                away(id, true, k.address, false),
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
  refused: { color: '#ff6b5a' },
  roaming: {
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
    marginLeft: 8,
  },
});
