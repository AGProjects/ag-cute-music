// The Cute apps' full-screen views (Libraries…): the same in AG CuteMusic (mobile/src/CuteView.tsx) and AG
// CutePhotos (cutephotos/mobile/src/CuteView.tsx): keep the two files identical. A header (‹ back at the left, the title, ✕ at the
// right), section titles in capitals, rows, the Off | Auto | Always roaming choice, the "by address" field; Settings…
// (the theme first, then the app's own settings: children).

import React from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TextInputInstance,
  View,
  ViewStyle,
} from 'react-native';

import type { MenuPalette } from './CuteMenu';

export type ViewPalette = MenuPalette & {
  placeholder: string;
  highlightedText: string;
};

// The header: ‹ back (onBack), the view's title, the view's own controls (children: right of the title), ✕ closing
// it (none: it cannot be closed yet, nothing chosen)
export function ViewHeader({
  p,
  title,
  onClose,
  onBack,
  children,
}: {
  p: ViewPalette;
  title: string;
  onClose?: () => void;
  onBack?: () => void;
  children?: React.ReactNode;
}) {
  return (
    <View style={[styles.header, { borderBottomColor: p.line }]}>
      {onBack && (
        <Pressable
          accessibilityLabel="Back"
          hitSlop={8}
          onPress={onBack}
          style={styles.back}
        >
          <View
            style={[
              styles.chevron,
              styles.chevronTop,
              { backgroundColor: p.text },
            ]}
          />
          <View
            style={[
              styles.chevron,
              styles.chevronBottom,
              { backgroundColor: p.text },
            ]}
          />
        </Pressable>
      )}
      <Text numberOfLines={1} style={[styles.heading, { color: p.text }]}>
        {title}
      </Text>
      {children}
      {onClose && (
        <Pressable
          accessibilityLabel="Close"
          hitSlop={8}
          onPress={onClose}
          style={styles.close}
        >
          <View
            style={[
              styles.cross,
              { backgroundColor: p.text, transform: [{ rotate: '45deg' }] },
            ]}
          />
          <View
            style={[
              styles.cross,
              { backgroundColor: p.text, transform: [{ rotate: '-45deg' }] },
            ]}
          />
        </Pressable>
      )}
    </View>
  );
}

export function Section({ p, title }: { p: ViewPalette; title: string }) {
  return (
    <Text style={[styles.section, { color: p.dim }]}>
      {title.toUpperCase()}
    </Text>
  );
}

// Off | Auto | Always (a setting inside a row): segments as wide as their labels
export function Choice<T extends string>({
  p,
  items,
  value,
  onChange,
  label,
  style,
}: {
  p: ViewPalette;
  items: [T, string][];
  value: T;
  onChange: (value: T) => void;
  label?: string; // its name, at its left
  style?: ViewStyle;
}) {
  return (
    <View style={[styles.choiceRow, style]}>
      {!!label && (
        <Text style={[styles.choiceLabel, { color: p.dim }]}>{label}</Text>
      )}
      <View style={[styles.choice, { borderColor: p.line }]}>
        {items.map(([key, text], index) => {
          const on = key === value;
          return (
            <Pressable
              key={key}
              hitSlop={6}
              onPress={() => key !== value && onChange(key)}
              style={[
                styles.segment,
                index > 0 && {
                  borderLeftWidth: StyleSheet.hairlineWidth,
                  borderLeftColor: p.line,
                },
                { backgroundColor: on ? p.highlight : p.button },
              ]}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: on ? p.highlightedText : p.text,
                  fontSize: 12,
                  fontWeight: '500',
                }}
              >
                {text}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

// host or host:port, Connect
export function AddressField({
  p,
  value,
  onChange,
  onSubmit,
  placeholder,
  onFocus,
  inputRef,
}: {
  p: ViewPalette;
  value: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
  placeholder: string;
  onFocus?: () => void;
  inputRef?: React.Ref<TextInputInstance>;
}) {
  return (
    <View style={styles.addRow}>
      <TextInput
        ref={inputRef}
        value={value}
        onFocus={onFocus}
        onChangeText={onChange}
        onSubmitEditing={onSubmit}
        placeholder={placeholder}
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
        onPress={onSubmit}
        style={[styles.button, { backgroundColor: p.button }]}
      >
        <Text style={{ color: p.text }}>Connect</Text>
      </Pressable>
    </View>
  );
}

export type ThemeName = 'system' | 'dark' | 'light';
export const THEMES: [ThemeName, string][] = [
  ['system', 'System'],
  ['dark', 'Dark'],
  ['light', 'Light'],
];

// Settings…: the theme, then the app's own (children: SettingRow, SwitchRow under a Section)
export function SettingsView({
  p,
  title = 'Settings',
  theme,
  onTheme,
  onClose,
  children,
}: {
  p: ViewPalette;
  title?: string; // the app's own ("Cute Music settings")
  theme: ThemeName;
  onTheme: (theme: ThemeName) => void;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  return (
    <View style={[styles.view, { backgroundColor: p.window }]}>
      <ViewHeader p={p} title={title} onClose={onClose} />
      <ScrollView keyboardShouldPersistTaps="handled">
        <Section p={p} title="Appearance" />
        <SettingRow p={p} label="Theme">
          <Choice
            p={p}
            items={THEMES}
            value={theme}
            onChange={onTheme}
            style={styles.inRow}
          />
        </SettingRow>
        {children}
      </ScrollView>
    </View>
  );
}

// A setting: its name (and what it does, smaller) at the left, its control at the right
export function SettingRow({
  p,
  label,
  detail,
  children,
}: {
  p: ViewPalette;
  label: string;
  detail?: string;
  children: React.ReactNode;
}) {
  return (
    <View
      style={[
        viewStyles.row,
        { backgroundColor: p.base, borderBottomColor: p.line },
      ]}
    >
      <View style={styles.settingText}>
        <Text style={{ color: p.text, fontSize: 16 }}>{label}</Text>
        {!!detail && (
          <Text numberOfLines={1} style={[viewStyles.status, { color: p.dim }]}>
            {detail}
          </Text>
        )}
      </View>
      {children}
    </View>
  );
}

// On or off
export function SwitchRow({
  p,
  label,
  detail,
  value,
  onChange,
}: {
  p: ViewPalette;
  label: string;
  detail?: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <SettingRow p={p} label={label} detail={detail}>
      <Switch
        value={value}
        onValueChange={onChange}
        trackColor={{ false: p.button, true: p.highlight }}
        thumbColor={value ? p.highlightedText : p.dim}
      />
    </SettingRow>
  );
}

// The layout both views use (rows, notes)
export const viewStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  looking: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  status: { fontSize: 12, marginTop: 4 },
  error: { color: '#ff6b5a', marginHorizontal: 12, marginTop: 12 },
});

const styles = StyleSheet.create({
  view: { flex: 1 },
  settingText: { flex: 1, marginRight: 12 },
  inRow: { marginTop: 0 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: 48,
    paddingLeft: 12,
    paddingRight: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  heading: { fontSize: 17, fontWeight: '600', flexShrink: 1, flexGrow: 1 },
  close: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  back: {
    width: 30,
    height: 34,
    marginLeft: -6,
    marginRight: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // ‹ drawn: two bars meeting at its left point
  chevron: {
    position: 'absolute',
    width: 12,
    height: 2,
    borderRadius: 1,
    left: 8,
  },
  chevronTop: { top: 12.8, transform: [{ rotate: '-45deg' }] },
  chevronBottom: { top: 19.2, transform: [{ rotate: '45deg' }] },
  cross: { position: 'absolute', width: 17, height: 2, borderRadius: 1 },
  section: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 20,
    marginBottom: 6,
    marginHorizontal: 12,
  },
  choiceRow: { flexDirection: 'row', alignItems: 'center', marginTop: 6 },
  choiceLabel: { fontSize: 12, marginRight: 8 },
  choice: {
    flexDirection: 'row',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    overflow: 'hidden',
  },
  segment: {
    paddingVertical: 3,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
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
});
