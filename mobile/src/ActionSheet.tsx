// A menu of choices for a long press: iOS's own action sheet; on Android a sheet from the bottom (its Alert shows
// three buttons at most and drops the rest). showActions() from anywhere; <ActionSheetHost /> once, in the app.

import React, { useEffect, useRef, useState } from 'react';
import {
  ActionSheetIOS,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Slider from '@react-native-community/slider';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { usePalette } from './theme';
import { Icon, IconName } from './icons';

export type Action = {
  text: string;
  onPress: () => void;
  destructive?: boolean;
  section?: string; // a heading above it (Android: shown as one; iOS: before its text)
  checked?: boolean; // the one in use: ticked
  icon?: IconName; // before its text (Android): what it is (an output's kind: Bluetooth, USB...)
  // a slider row instead of a choice (0..1): shown at value() at once, then at what load() gives (unless moved
  // meanwhile); the sheet stays open. iOS's own sheet has none: they go in a sheet of their own (sliderTitle)
  slider?: {
    value: () => number | null;
    load?: () => Promise<number | null>;
    onChange: (position: number) => void;
    onDone?: (position: number) => void;
  };
  sliderTitle?: string; // iOS: the choice opening the sheet of the sliders (the first slider's is used)
};
type Sheet = { title: string; message?: string; actions: Action[] };

const DESTRUCTIVE = '#ff3b30';
let show: ((sheet: Sheet | null) => void) | null = null;

export function showActions(
  title: string,
  actions: Action[],
  message?: string,
) {
  if (!actions.length) {
    return;
  }
  if (Platform.OS === 'ios') {
    // (sliders: one choice opening a sheet of them, ours: iOS's own cannot show them)
    const sliders = actions.filter(a => a.slider);
    if (sliders.length) {
      const at = actions.indexOf(sliders[0]);
      const label = sliders[0].sliderTitle || 'Volume';
      actions = actions.filter(a => !a.slider);
      actions.splice(at, 0, {
        text: `${label}…`,
        section: sliders[0].section,
        onPress: () =>
          show?.({
            title: label,
            actions: sliders.map(a => ({ ...a, section: undefined })),
          }),
      });
      if (at + 1 < actions.length && actions[at + 1].section === undefined) {
        actions[at + 1] = { ...actions[at + 1], section: sliders[0].section };
      }
    }
    const destructive = actions
      .map((a, i) => (a.destructive ? i : -1))
      .filter(i => i >= 0);
    // (no headings there: each one named with its section)
    let section = '';
    const labels = actions.map(a => {
      section = a.section ?? section;
      return (
        (a.checked ? '✓ ' : '') + (section ? `${section}: ${a.text}` : a.text)
      );
    });
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title,
        message,
        options: [...labels, 'Cancel'],
        cancelButtonIndex: actions.length,
        destructiveButtonIndex: destructive.length ? destructive : undefined,
      },
      index => index < actions.length && actions[index].onPress(),
    );
  } else {
    show?.({ title, message, actions });
  }
}

// The sheet shown made anew (what it lists read again meanwhile), when it is still the one titled so (Android; iOS's
// own sheet cannot change once shown)
let shownTitle: string | null = null;
export function updateActions(
  title: string,
  actions: Action[],
  message?: string,
) {
  if (Platform.OS !== 'ios' && shownTitle === title && actions.length) {
    show?.({ title, message, actions });
  }
}

export function ActionSheetHost() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  useEffect(() => {
    show = setSheet;
    return () => {
      show = null;
    };
  }, []);
  shownTitle = sheet ? sheet.title : null;
  const close = () => setSheet(null);
  // a long list: scrolled to the one in use (its section's heading on top), not left at the top
  const scroll = useRef<any>(null); // (a ScrollView)
  const firstChecked = sheet ? sheet.actions.findIndex(a => a.checked) : -1;
  let headingOfChecked = firstChecked;
  while (
    headingOfChecked > 0 &&
    sheet?.actions[headingOfChecked].section === undefined
  ) {
    headingOfChecked--;
  }
  const scrollTo = (y: number) =>
    scroll.current?.scrollTo({ y: Math.max(0, y), animated: false });
  const choose = (action: Action) => {
    setSheet(null);
    action.onPress();
  };

  return (
    <Modal
      visible={!!sheet}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={close}
      supportedOrientations={['portrait', 'landscape']}
    >
      <Pressable style={styles.backdrop} onPress={close}>
        <Pressable
          style={[
            styles.sheet,
            { backgroundColor: p.window, paddingBottom: insets.bottom + 8 },
          ]}
        >
          {sheet && (
            <>
              <Text numberOfLines={2} style={[styles.title, { color: p.text }]}>
                {sheet.title}
              </Text>
              {!!sheet.message && (
                <Text
                  numberOfLines={2}
                  style={[styles.message, { color: p.dim }]}
                >
                  {sheet.message}
                </Text>
              )}
              <ScrollView ref={scroll} style={{ maxHeight: 420 }}>
                {sheet.actions.map((action, index) => (
                  <React.Fragment key={index}>
                    {action.section !== undefined && (
                      <Text
                        onLayout={
                          index === headingOfChecked
                            ? e => scrollTo(e.nativeEvent.layout.y)
                            : undefined
                        }
                        style={[
                          styles.section,
                          { color: p.dim, borderTopColor: p.line },
                        ]}
                      >
                        {action.section}
                      </Text>
                    )}
                    {action.slider ? (
                      <SliderRow action={action} />
                    ) : (
                    <Pressable
                      onPress={() => choose(action)}
                      onLayout={
                        index === firstChecked &&
                        sheet.actions[headingOfChecked]?.section === undefined
                          ? e => scrollTo(e.nativeEvent.layout.y - 40)
                          : undefined
                      }
                      style={({ pressed }) => [
                        styles.row,
                        action.icon && styles.iconRow,
                        { borderTopColor: p.line },
                        pressed && { backgroundColor: p.button },
                      ]}
                    >
                      {action.icon && (
                        <Icon
                          name={action.icon}
                          size={20}
                          color={action.checked ? p.accent : p.dim}
                        />
                      )}
                      <Text
                        style={[
                          styles.label,
                          action.icon && styles.iconLabel,
                          {
                            color: action.destructive
                              ? DESTRUCTIVE
                              : action.checked
                              ? p.accent
                              : p.text,
                          },
                          action.checked && styles.checked,
                        ]}
                      >
                        {action.checked ? `✓ ${action.text}` : action.text}
                      </Text>
                    </Pressable>
                    )}
                  </React.Fragment>
                ))}
                <Pressable
                  onPress={close}
                  style={({ pressed }) => [
                    styles.row,
                    { borderTopColor: p.line },
                    pressed && { backgroundColor: p.button },
                  ]}
                >
                  <Text style={[styles.label, styles.cancel, { color: p.dim }]}>
                    Cancel
                  </Text>
                </Pressable>
              </ScrollView>
            </>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

// A slider in the sheet: its label left, the slider right; at value() at once, then at load()'s unless moved
function SliderRow({ action }: { action: Action }) {
  const p = usePalette();
  const slider = action.slider!;
  const [value, setValue] = useState<number | null>(() => slider.value());
  const touched = useRef(false);
  useEffect(() => {
    let gone = false;
    slider
      .load?.()
      .then(v => {
        if (!gone && !touched.current && v !== null) {
          setValue(v);
        }
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <View
      style={[styles.row, styles.sliderRow, { borderTopColor: p.line }]}
    >
      <Text numberOfLines={1} style={[styles.sliderLabel, { color: p.text }]}>
        {action.text}
      </Text>
      <Slider
        style={styles.slider}
        disabled={value === null}
        minimumValue={0}
        maximumValue={1}
        value={value ?? 0}
        minimumTrackTintColor={p.accent}
        maximumTrackTintColor={p.line}
        thumbTintColor={value === null ? p.dim : p.accent}
        onValueChange={v => {
          touched.current = true;
          slider.onChange(v);
        }}
        onSlidingComplete={v => {
          touched.current = true;
          setValue(v);
          slider.onChange(v);
          slider.onDone?.(v);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  sliderRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 6 },
  sliderLabel: { fontSize: 15, width: 110 },
  slider: { flex: 1, height: 40 },
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  sheet: {
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    paddingTop: 14,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
    marginHorizontal: 16,
  },
  message: {
    fontSize: 11,
    textAlign: 'center',
    marginHorizontal: 16,
    marginTop: 2,
  },
  row: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 14,
    paddingHorizontal: 16,
    marginTop: 0,
  },
  label: { fontSize: 16, textAlign: 'center' },
  section: {
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    paddingTop: 14,
    paddingBottom: 6,
    paddingHorizontal: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  checked: { fontWeight: '600' },
  iconRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconLabel: { marginLeft: 10 },
  cancel: { fontWeight: '600' },
});
