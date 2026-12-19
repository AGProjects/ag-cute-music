// A menu of choices for a long press: iOS's own action sheet; on Android a sheet from the bottom (its Alert shows
// three buttons at most and drops the rest). showActions() from anywhere; <ActionSheetHost /> once, in the app.
// A long list in sections (the devices and their outputs) asks for collapsible: ours on iOS too, each section a
// heading that opens and closes it, the one in use open.

import React, { useEffect, useRef, useState } from 'react';
import {
  ActionSheetIOS,
  Modal,
  useWindowDimensions,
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
    label?: (position: number) => string; // its text as it is moved
  };
  sliderTitle?: string; // iOS: the choice opening the sheet of the sliders (the first slider's is used)
};
type Sheet = {
  title: string;
  message?: string;
  actions: Action[];
  collapsible?: boolean; // sections opened and closed by their heading (ours on iOS too)
  allOpen?: boolean; // ... all open at first
  id: number; // a sheet shown anew (updateActions keeps it: what is open stays open)
};
export type SheetOptions = { collapsible?: boolean; allOpen?: boolean };
let sheets = 0;

const DESTRUCTIVE = '#ff3b30';
let show: ((sheet: Sheet | null) => void) | null = null;

export function showActions(
  title: string,
  actions: Action[],
  message?: string,
  options: SheetOptions = {},
) {
  if (!actions.length) {
    return;
  }
  if (Platform.OS === 'ios' && !options.collapsible) {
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
            id: ++sheets,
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
    show?.({ title, message, actions, ...options, id: ++sheets });
  }
}

// The sheet shown made anew (what it lists read again meanwhile), when it is still the one titled so (ours; iOS's
// own sheet cannot change once shown)
let shownTitle: string | null = null;
let shownId = 0;
export const sheetShown = (title: string) => shownTitle === title;
export function updateActions(
  title: string,
  actions: Action[],
  message?: string,
  options: SheetOptions = {},
) {
  if (shownTitle === title && actions.length) {
    show?.({ title, message, actions, ...options, id: shownId });
  }
}

// The sections of a sheet: [first index, last index + 1], a section starting at an action with a heading (those
// before the first: a section without one)
function sectionsOf(actions: Action[]): [number, number][] {
  const starts = actions
    .map((a, i) => (a.section !== undefined || i === 0 ? i : -1))
    .filter(i => i >= 0);
  return starts.map((start, k) => [start, starts[k + 1] ?? actions.length]);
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
  shownId = sheet ? sheet.id : 0;
  const { height } = useWindowDimensions();
  // collapsible: the sections open (their first index); a sheet shown anew: the one in use, else the first
  const [open, setOpen] = useState<Set<number>>(new Set());
  const sheetId = sheet?.id;
  useEffect(() => {
    if (!sheet?.collapsible) {
      return;
    }
    const sections = sectionsOf(sheet.actions);
    const checked = sheet.actions.findIndex(a => a.checked);
    const start =
      sections.find(([a, b]) => checked >= a && checked < b)?.[0] ??
      sections[0]?.[0] ??
      0;
    setOpen(new Set(sheet.allOpen ? sections.map(([a]) => a) : [start]));
  }, [sheetId]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = (start: number) =>
    setOpen(previous => {
      const next = new Set(previous);
      next.has(start) ? next.delete(start) : next.add(start);
      return next;
    });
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
  // iOS: the choice's action once the sheet is gone (onDismiss), not while it fades out: what it opens (iOS's
  // action sheet, the route picker, a modal) would be presented on a view going away, and the screen stuck
  const pending = useRef<(() => void) | null>(null);
  const run = () => {
    const action = pending.current;
    pending.current = null;
    action?.();
  };
  const choose = (action: Action) => {
    setSheet(null);
    if (Platform.OS === 'ios') {
      pending.current = action.onPress;
      setTimeout(run, 600); // (onDismiss not called: not left undone)
    } else {
      action.onPress();
    }
  };

  return (
    <Modal
      visible={!!sheet}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={close}
      onDismiss={run}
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
              <ScrollView
                ref={scroll}
                style={{
                  maxHeight: sheet.collapsible
                    ? Math.min(600, height * 0.75)
                    : 420,
                }}
              >
                {sheet.actions.map((action, index) => {
                  if (sheet.collapsible) {
                    const [start, end] = sectionsOf(sheet.actions).find(
                      ([a, b]) => index >= a && index < b,
                    )!;
                    const many = end - start > 1;
                    const shut = many && !open.has(start);
                    const inUse = sheet.actions
                      .slice(start, end)
                      .find(a => a.checked);
                    return (
                      <React.Fragment key={index}>
                        {index === start &&
                          sheet.actions[start].section !== undefined && (
                            <Pressable
                              disabled={!many}
                              onPress={() => toggle(start)}
                              style={({ pressed }) => [
                                styles.heading,
                                { borderTopColor: p.line },
                                pressed && { backgroundColor: p.button },
                              ]}
                            >
                              <View style={styles.headingText}>
                                <Text
                                  numberOfLines={1}
                                  style={[
                                    styles.headingTitle,
                                    { color: p.text },
                                  ]}
                                >
                                  {sheet.actions[start].section}
                                </Text>
                                {shut && (
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.headingDetail,
                                      { color: inUse ? p.accent : p.dim },
                                    ]}
                                  >
                                    {inUse
                                      ? `✓ ${inUse.text}`
                                      : `${end - start} choices`}
                                  </Text>
                                )}
                              </View>
                              {many && (
                                <Text
                                  style={[styles.chevron, { color: p.dim }]}
                                >
                                  {shut ? '›' : '⌄'}
                                </Text>
                              )}
                            </Pressable>
                          )}
                        {!shut &&
                          (action.slider ? (
                            <SliderRow action={action} />
                          ) : (
                            <Pressable
                              onPress={() => choose(action)}
                              style={({ pressed }) => [
                                styles.row,
                                styles.itemRow,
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
                                numberOfLines={1}
                                style={[
                                  styles.itemLabel,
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
                                {action.text}
                              </Text>
                              {action.checked && (
                                <Text
                                  style={[styles.tick, { color: p.accent }]}
                                >
                                  ✓
                                </Text>
                              )}
                            </Pressable>
                          ))}
                      </React.Fragment>
                    );
                  }
                  return (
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
                            sheet.actions[headingOfChecked]?.section ===
                              undefined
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
                  );
                })}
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
  const [moved, setMoved] = useState<number | null>(null);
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
    <View style={[styles.row, styles.sliderRow, { borderTopColor: p.line }]}>
      <Text numberOfLines={1} style={[styles.sliderLabel, { color: p.text }]}>
        {moved !== null && slider.label ? slider.label(moved) : action.text}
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
          if (slider.label) {
            setMoved(v);
          }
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
  // collapsible: a section's heading (its name, what is in use in it when closed, a chevron), its rows indented
  heading: {
    flexDirection: 'row',
    alignItems: 'center',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  headingText: { flex: 1 },
  headingTitle: { fontSize: 16, fontWeight: '600' },
  headingDetail: { fontSize: 13, marginTop: 2 },
  chevron: { fontSize: 22, width: 24, textAlign: 'center' },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingLeft: 32,
  },
  itemLabel: { flex: 1, fontSize: 15, marginLeft: 10 },
  tick: { fontSize: 16, fontWeight: '600', marginLeft: 8 },
});
