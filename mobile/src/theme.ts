// The desktop's palettes (cutemusic/theme.py, visuals.py): dark the default, light and System as settings (Settings…).
// The player (the visualization pane: cover, VU meter, lyrics, controls) follows the theme too; the analog meters'
// faces and the amplifier's body stay as they are (things, not the page).

import { createContext, useContext } from 'react';

export type ThemeName = 'system' | 'light' | 'dark';

export type Palette = {
  dark: boolean;
  window: string;
  base: string;
  alternate: string;
  button: string;
  text: string;
  dim: string;
  placeholder: string;
  line: string;
  highlight: string;
  highlightedText: string;
  accent: string; // the amber of the Original | Negative buttons, the Web tab
  visual: string; // the visualization pane (the player)
  visualText: string;
  visualDim: string;
  visualTrack: string; // a meter's empty track, the cover's frame
  visualHole: string; // the round cover's (a record) middle
  visualSoft: string; // the small buttons' and the lyrics' backgrounds on it
  visualSoftOn: string;
};

const visual = {
  visual: '#101318',
  visualText: '#e8eaf0',
  visualDim: '#8a90a0',
  visualTrack: '#1c2029',
  visualHole: '#06070a',
  visualSoft: 'rgba(255,255,255,0.08)',
  visualSoftOn: 'rgba(255,255,255,0.18)',
  accent: '#f0a030',
};

const visualLight = {
  visual: '#f4f5f7',
  visualText: '#1b1e25',
  visualDim: '#5c6270',
  visualTrack: '#dfe2e8',
  visualHole: '#c9ccd3',
  visualSoft: 'rgba(0,0,0,0.06)',
  visualSoftOn: 'rgba(0,0,0,0.14)',
  accent: '#d98a1c', // the amber, deeper on white
};

export const DARK: Palette = {
  dark: true,
  window: '#1b1e25',
  base: '#14171c',
  alternate: '#1f232b',
  button: '#2a2f3a',
  text: '#e8eaf0',
  dim: '#8a90a0',
  placeholder: '#6c7282',
  line: '#30353f',
  highlight: '#3d6fb8',
  highlightedText: '#ffffff',
  ...visual,
};

export const LIGHT: Palette = {
  dark: false,
  window: '#efefef',
  base: '#ffffff',
  alternate: '#f7f7f7',
  button: '#e2e2e2',
  text: '#1b1e25',
  dim: '#5c6270',
  placeholder: '#8a90a0',
  line: '#d4d4d4',
  highlight: '#308cc6',
  highlightedText: '#ffffff',
  ...visualLight,
};

// The color markers (cutemusic/colors.py): Finder's six
export const MARKERS: [string, string][] = [
  ['red', '#ff3b30'],
  ['orange', '#ff9500'],
  ['yellow', '#ffcc00'],
  ['green', '#34c759'],
  ['blue', '#007aff'],
  ['purple', '#af52de'],
];
export const MARKER_COLOR: Record<string, string> = Object.fromEntries(MARKERS);

export const ThemeContext = createContext<Palette>(DARK);
export const usePalette = () => useContext(ThemeContext);
