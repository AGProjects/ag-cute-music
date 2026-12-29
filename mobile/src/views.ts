// The song view's two places (Docked.tsx), top and bottom (landscape: left and right): what is in each, as chosen in
// its panel (ViewsPanel.tsx), kept. One layout for all songs: one without lyrics has another view in their place.

import { useEffect, useState } from 'react';

import { ui } from './log';
import { settings } from './settings';

export type Pane = 'cover' | 'vu' | 'lyrics' | 'knob';
export type Layout = [Pane, Pane | null]; // null: the first one alone
export const PANES: [Pane, string][] = [
  ['cover', 'Cover'],
  ['vu', 'VU meter'],
  ['lyrics', 'Lyrics'],
  ['knob', 'Knob'],
];
const DEFAULT: Layout = ['cover', 'vu'];

// A view chosen for a place (0 the first, 1 the second): the one in the other place is swapped with it. null: the
// choice is none (the only view shown cannot leave the first place empty)
export function choose(
  layout: Layout,
  place: 0 | 1,
  view: Pane | null,
): Layout | null {
  const [first, second] = layout;
  if (place === 0) {
    return view === null ? null : [view, view === second ? first : second];
  }
  if (view === first) {
    return second === null ? null : [second, first];
  }
  return [first, view];
}

// What is shown of it: no lyrics, the cover in their place (the VU meter when the cover is there already)
export function shownOf(layout: Layout, lyrics: boolean): Pane[] {
  const views = layout.filter((v): v is Pane => v !== null);
  if (lyrics) {
    return views;
  }
  const instead: Pane = views.includes('cover') ? 'vu' : 'cover';
  return views.map(v => (v === 'lyrics' ? instead : v));
}

const valid = (value: unknown): value is Layout => {
  const known = (v: unknown) => PANES.some(([key]) => key === v);
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    known(value[0]) &&
    (value[1] === null || (known(value[1]) && value[1] !== value[0]))
  );
};

// Before, layouts gone through by taps, a list for the songs with lyrics and one for the others, the knob a switch:
// the last one shown with lyrics, else the other
const LAYOUTS: Layout[] = [
  ['cover', 'vu'],
  ['vu', 'cover'],
  ['cover', null],
  ['vu', null],
];
const LYRICS_LAYOUTS: Layout[] = [
  ['cover', 'vu'],
  ['cover', 'lyrics'],
  ['vu', 'lyrics'],
  ['cover', null],
  ['vu', null],
  ['lyrics', null],
];
export async function readLayout(): Promise<Layout> {
  const kept = await settings.get<unknown>('dock/views', null);
  if (valid(kept)) {
    return kept;
  }
  const withLyrics = await settings.get<number>('dock/lyrics-layout', -1);
  const without = await settings.get<number>('dock/layout', -1);
  const layout = LYRICS_LAYOUTS[withLyrics] || LAYOUTS[without] || DEFAULT;
  return layout[0] === 'vu' &&
    layout[1] === null &&
    (await settings.get('visuals/amp_knob', false))
    ? ['vu', 'knob']
    : layout;
}

let current: Layout | null = null; // (null: not read yet)

export function useLayout(): [Layout, (layout: Layout) => void] {
  const [layout, setLayout] = useState<Layout>(current || DEFAULT);
  useEffect(() => {
    let live = true;
    if (!current) {
      readLayout().then(kept => {
        current = current || kept;
        if (live) {
          setLayout(current);
        }
      });
    }
    return () => {
      live = false;
    };
  }, []);
  return [
    layout,
    (value: Layout) => {
      ui('views', value.filter(Boolean).join(' + '));
      current = value;
      setLayout(value);
      settings.set('dock/views', value);
    },
  ];
}

// The VU meter's two dials side by side, or one above the other (the default): chosen for each way the screen is held,
// their room being another
type Dials = { portrait: boolean; landscape: boolean }; // true: side by side
const STACKED: Dials = { portrait: false, landscape: false };
let dials: Dials | null = null; // (null: not read yet)

export function useDials(
  landscape: boolean,
): [boolean, (beside: boolean) => void] {
  const [now, setNow] = useState<Dials>(dials || STACKED);
  useEffect(() => {
    let live = true;
    if (!dials) {
      settings.get<Partial<Dials>>('visuals/vu_dials', {}).then(kept => {
        dials = dials || { ...STACKED, ...kept };
        if (live) {
          setNow(dials);
        }
      });
    }
    return () => {
      live = false;
    };
  }, []);
  const way = landscape ? 'landscape' : 'portrait';
  return [
    now[way],
    (beside: boolean) => {
      ui('vu dials', `${beside ? 'side by side' : 'stacked'}, ${way}`);
      dials = { ...(dials || now), [way]: beside };
      setNow(dials);
      settings.set('visuals/vu_dials', dials);
    },
  ];
}
