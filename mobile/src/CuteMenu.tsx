// The Cute apps' menu and About, the same in AG CuteMusic (mobile/src/CuteMenu.tsx) and AG CutePhotos
// (cutephotos/mobile/src/CuteMenu.tsx): keep the two files identical. The three lines at the right of the top bar opens a
// dropdown hanging from it (Android's overflow menu), closed by a tap outside it: Libraries… (the current ones
// named), the app's own items, then (the music app) Theme, Check for updates, About… last. About: a centred panel,
// the icon, the name, the version, what it is, who made it, Close.

import React, { useRef, useState } from 'react';
import {
  Image,
  ImageSourcePropType,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  ViewStyle,
  useWindowDimensions,
} from 'react-native';

// The colors used here: both apps' palettes have them (theme.ts)
export type MenuPalette = {
  window: string;
  base: string;
  line: string;
  text: string;
  dim: string;
  button: string;
  highlight: string;
  accent: string;
};

export type MenuItem = {
  text: string;
  onPress: () => void;
  checked?: boolean; // a choice: ticked or not
  section?: string; // a heading above it
  separator?: boolean; // a line above it
  mark?: string; // a word at its right (Sharing… "on")
  dot?: boolean; // a red dot at its right (something asks for attention)
};

// The top bar's logo: the same size in both apps
export const LOGO_SIZE = 28;

// The top bar's title, right of the logo: the app's name, the library shown under it
export function AppTitle({
  name,
  library,
  color,
  dim,
}: {
  name: string;
  library?: string;
  color: string;
  dim: string;
}) {
  return (
    <View style={styles.title}>
      <Text numberOfLines={1} style={[styles.titleName, { color }]}>
        {name}
      </Text>
      {!!library && (
        <Text numberOfLines={1} style={[styles.titleLibrary, { color: dim }]}>
          {library}
        </Text>
      )}
    </View>
  );
}

// The menu button: three lines
export function MenuLines({ color, dot }: { color: string; dot?: boolean }) {
  return (
    <View style={styles.lines}>
      {[0, 1, 2].map(i => (
        <View key={i} style={[styles.menuLine, { backgroundColor: color }]} />
      ))}
      {dot && <View style={styles.badge} />}
    </View>
  );
}

export function MenuButton({
  p,
  items,
  color,
  dot,
  style,
  onOpen,
}: {
  p: MenuPalette;
  items: MenuItem[];
  color?: string;
  dot?: boolean; // the red dot on the lines
  style?: ViewStyle;
  onOpen?: () => void; // (logging)
}) {
  const button = useRef<any>(null); // (Pressable's host view: measureInWindow)
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(
    null,
  );
  const { width, height } = useWindowDimensions();
  const open = () => {
    onOpen?.();
    button.current?.measureInWindow(
      (x: number, y: number, w: number, h: number) =>
        setAnchor({ top: y + h, right: Math.max(6, width - x - w) }),
    );
  };
  const close = () => setAnchor(null);
  // iOS: an item's action once the menu is gone (onDismiss), not while it fades out: what it opens (iOS's action
  // sheet, a modal) would be presented on a view going away, never shown, and the screen would take no touch
  const pending = useRef<(() => void) | null>(null);
  const run = () => {
    const action = pending.current;
    pending.current = null;
    action?.();
  };
  const choose = (action: () => void) => {
    close();
    if (Platform.OS === 'ios') {
      pending.current = action;
      setTimeout(run, 600); // (onDismiss not called: not left undone)
    } else {
      action();
    }
  };
  return (
    <>
      <Pressable
        ref={button}
        accessibilityLabel="Menu"
        hitSlop={8}
        onPress={open}
        style={({ pressed }) => [
          styles.button,
          { opacity: pressed ? 0.5 : 1 },
          style,
        ]}
      >
        <MenuLines color={color || p.text} dot={dot} />
      </Pressable>
      <Modal
        visible={!!anchor}
        transparent
        animationType="fade"
        onRequestClose={close}
        onDismiss={run}
        statusBarTranslucent
        supportedOrientations={['portrait', 'landscape']}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={close}>
          {anchor && (
            <View
              style={[
                styles.menu,
                {
                  top: anchor.top,
                  right: anchor.right,
                  // (landscape: more items than fit, scrolled)
                  maxHeight: Math.max(120, height - anchor.top - 8),
                  backgroundColor: p.base,
                  borderColor: p.line,
                },
              ]}
            >
              <ScrollView bounces={false}>
                {items.map(item => (
                  <React.Fragment key={item.text}>
                    {item.separator && (
                      <View
                        style={[styles.separator, { backgroundColor: p.line }]}
                      />
                    )}
                    {!!item.section && (
                      <Text style={[styles.section, { color: p.dim }]}>
                        {item.section.toUpperCase()}
                      </Text>
                    )}
                    <Pressable
                      onPress={() => choose(item.onPress)}
                      style={({ pressed }) => [
                        styles.item,
                        item.checked !== undefined && styles.checkable,
                        pressed && { backgroundColor: p.highlight },
                      ]}
                    >
                      {item.checked !== undefined && (
                        <Text style={[styles.check, { color: p.accent }]}>
                          {item.checked ? '✓' : ''}
                        </Text>
                      )}
                      <Text
                        numberOfLines={1}
                        style={[styles.text, { color: p.text }]}
                      >
                        {item.text}
                      </Text>
                      {!!item.mark && (
                        <Text style={[styles.mark, { color: p.accent }]}>
                          {item.mark}
                        </Text>
                      )}
                      {item.dot && <View style={styles.itemDot} />}
                    </Pressable>
                  </React.Fragment>
                ))}
              </ScrollView>
            </View>
          )}
        </Pressable>
      </Modal>
    </>
  );
}

export function AboutPanel({
  p,
  visible,
  onClose,
  icon,
  name,
  version,
  text,
  credit,
}: {
  p: MenuPalette;
  visible: boolean;
  onClose: () => void;
  icon: ImageSourcePropType;
  name: string;
  version?: string | null;
  text: string;
  credit?: string; // a line of its own between the text and "Made by" ("Designed by ...")
}) {
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
      supportedOrientations={['portrait', 'landscape']}
    >
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable
          style={[styles.panel, { backgroundColor: p.window }]}
          onPress={() => {}}
        >
          <Image source={icon} style={styles.icon} />
          <Text style={[styles.name, { color: p.text }]}>{name}</Text>
          {!!version && (
            <Text selectable style={[styles.line, { color: p.text }]}>
              Version {version}
            </Text>
          )}
          <Text style={[styles.about, { color: p.text }]}>{text}</Text>
          {!!credit && (
            <Text style={[styles.credit, { color: p.text }]}>{credit}</Text>
          )}
          <Text style={[styles.small, { color: p.dim }]}>
            Made by AG Projects
          </Text>
          <Pressable
            onPress={onClose}
            style={[styles.close, { backgroundColor: p.button }]}
          >
            <Text style={{ color: p.text, fontSize: 15 }}>Close</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  title: { flex: 1, justifyContent: 'center' },
  titleName: { fontSize: 15, fontWeight: '600', letterSpacing: 0.3 },
  titleLibrary: { fontSize: 12, marginTop: 1 },
  button: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  lines: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 3,
  },
  menuLine: { width: 18, height: 2, borderRadius: 1 },
  badge: {
    position: 'absolute',
    right: -2,
    top: -1,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#c0392b',
  },
  menu: {
    position: 'absolute',
    minWidth: 200,
    maxWidth: 320,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
    elevation: 8,
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 12,
  },
  checkable: { paddingLeft: 10 },
  check: { width: 22, fontSize: 15, fontWeight: '700' },
  text: { fontSize: 15, flexShrink: 1 },
  mark: { fontSize: 12, marginLeft: 12 },
  itemDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#c0392b',
    marginLeft: 8,
  },
  section: {
    fontSize: 11,
    fontWeight: '600',
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 2,
  },
  separator: { height: StyleSheet.hairlineWidth, marginVertical: 6 },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  panel: {
    width: '100%',
    maxWidth: 360,
    borderRadius: 14,
    paddingHorizontal: 24,
    paddingTop: 22,
    paddingBottom: 16,
    alignItems: 'center',
  },
  icon: { width: 96, height: 96, marginBottom: 10 },
  name: { fontSize: 22, fontWeight: '700' },
  line: { fontSize: 14, marginTop: 4 },
  about: { fontSize: 14, textAlign: 'center', marginTop: 22, lineHeight: 20 },
  small: { fontSize: 12, marginTop: 22, textAlign: 'center' },
  credit: { fontSize: 14, textAlign: 'center', marginTop: 22 },
  close: {
    marginTop: 18,
    borderRadius: 8,
    paddingHorizontal: 28,
    paddingVertical: 9,
  },
});
