// What the song view shows, in its two places: a row of choices for each under its name and a small drawing of the
// screen with that place filled, seen at once in the views over it. In the play bar's place while open (Docked.tsx), so it hides none of them.

import React, { useEffect, useRef } from 'react';
import { BackHandler, Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from './icons';
import { usePalette } from './theme';
import { Layout, PANES, Pane, choose, shownOf } from './views';

export function ViewsPanel({
  layout,
  onChange,
  onClose,
  hasLyrics,
  landscape = false,
}: {
  layout: Layout;
  onChange: (layout: Layout) => void;
  onClose: () => void;
  hasLyrics: boolean; // the song playing's
  landscape?: boolean; // the places side by side
}) {
  const p = usePalette();
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      close.current();
      return true;
    });
    return () => sub.remove();
  }, []);

  const names = landscape ? ['Left', 'Right'] : ['Top', 'Bottom'];
  // the screen, the place a row is for filled in (all of it: the first view alone)
  const drawing = (place: 0 | 1) => (
    <View
      style={[
        styles.screen,
        landscape && styles.screenWide,
        { borderColor: p.visualDim },
      ]}
    >
      {([0, 1] as const).map(i => {
        const filled = layout[1] === null ? place === 0 : i === place;
        return (
          <View
            key={i}
            style={[styles.part, filled && { backgroundColor: p.accent }]}
          />
        );
      })}
    </View>
  );
  const row = (place: 0 | 1) => {
    const choices: [Pane | null, string][] = [...PANES, [null, 'None']];
    return (
      <>
        <View style={styles.heading}>
          {drawing(place)}
          <Text
            numberOfLines={1}
            style={[styles.place, { color: p.visualText }]}
          >
            {place === 0 && layout[1] === null
              ? 'The only view'
              : `${names[place]} view`}
          </Text>
        </View>
        <View style={styles.row}>
          {choices.map(([view, text]) => {
            if (view === null && place === 0) {
              return <View key={text} style={styles.choice} />; // (never empty)
            }
            const on = layout[place] === view;
            const next = choose(layout, place, view);
            return (
              <Pressable
                key={text}
                accessibilityRole="button"
                accessibilityLabel={`${names[place]}: ${text}`}
                accessibilityState={{ selected: on, disabled: !next }}
                disabled={!next}
                onPress={() => !on && next && onChange(next)}
                style={[
                  styles.choice,
                  { backgroundColor: on ? p.highlight : p.visualSoft },
                  !next && styles.off,
                ]}
              >
                <Text
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.7}
                  style={[
                    styles.text,
                    styles.choiceText,
                    { color: on ? p.highlightedText : p.visualText },
                  ]}
                >
                  {text}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </>
    );
  };
  const swapped = choose(layout, 0, layout[1]);
  const instead = shownOf(layout, false)[layout.indexOf('lyrics')];
  return (
    <View style={styles.panel}>
      <View style={styles.header}>
        <Text style={[styles.title, { color: p.visualText }]}>Song screen</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Swap the views"
          disabled={!swapped}
          hitSlop={8}
          onPress={() => swapped && onChange(swapped)}
          style={[
            styles.button,
            { backgroundColor: p.visualSoft },
            !swapped && styles.off,
          ]}
        >
          <View style={landscape && styles.sideways}>
            <Icon name="swap" size={16} color={p.visualText} />
          </View>
          <Text style={[styles.text, styles.swap, { color: p.visualText }]}>
            Swap
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Done"
          hitSlop={8}
          onPress={onClose}
          style={[styles.button, { backgroundColor: p.highlight }]}
        >
          <Text style={[styles.text, { color: p.highlightedText }]}>Done</Text>
        </Pressable>
      </View>
      {row(0)}
      {row(1)}
      {/* (its line always there: the views over it keep their size) */}
      <Text numberOfLines={1} style={[styles.note, { color: p.visualDim }]}>
        {layout.includes('lyrics') && !hasLyrics
          ? `No lyrics for this song: ${
              instead === 'vu' ? 'the VU meter' : 'the cover'
            } instead`
          : ' '}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { paddingHorizontal: 12, paddingTop: 10, paddingBottom: 12 },
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  title: { flex: 1, fontSize: 16, fontWeight: '600' },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 34,
    paddingHorizontal: 14,
    borderRadius: 8,
    marginLeft: 10,
  },
  swap: { marginLeft: 6 },
  sideways: { transform: [{ rotate: '90deg' }] },
  heading: { flexDirection: 'row', alignItems: 'center', marginBottom: 5 },
  screen: {
    width: 15,
    height: 22,
    borderWidth: 1.5,
    borderRadius: 3,
    padding: 1.5,
  },
  screenWide: { width: 24, height: 15, flexDirection: 'row' },
  part: { flex: 1, borderRadius: 1 },
  place: { flex: 1, marginLeft: 8, fontSize: 13, fontWeight: '600' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 10,
    marginLeft: -4,
  },
  choice: {
    flex: 1,
    height: 40,
    marginLeft: 4,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  text: { fontSize: 13, fontWeight: '500' },
  choiceText: { fontSize: 11, paddingHorizontal: 3 },
  off: { opacity: 0.35 },
  note: { fontSize: 12, height: 16 },
});
