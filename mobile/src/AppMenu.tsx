// The app's menu: the kebab at the right of the top bars (the player in portrait, the browser), a dropdown with
// Libraries… (where the music comes from: the Libraries view, its current one named), Recorder… (the microphone
// measured and recorded, into the library: the Recorder view, Android for now), Settings… (the Settings
// view: the theme...), Check for updates for the APK installed by hand on
// Android (src/updater.ts), and About: the icon, the name, the version, what it is, who made it. The menu and the
// About panel themselves: CuteMenu.tsx, the same file in AG CutePhotos.
// Context aware: on the player, the song's own actions (App.tsx: useSongMenu: share, show in the library,
// save to this phone, delete a recording...), under its title, Play on…, and the player's volume knob (Settings…' own
// switch, on or off from here too), then Check for updates and About… as in the app's; in the browser, the app's
// menu alone.

import React, { useEffect, useState } from 'react';
import { NativeModules, Platform, ViewStyle } from 'react-native';

import { AboutPanel, MenuButton as CuteMenuButton, MenuItem } from './CuteMenu';
import { ui } from './log';
import { usePalette } from './theme';
import { recorderAvailable } from './recorder';
import { checkForUpdates, updatesAvailable } from './updater';
import { choosePlayer, followedName } from './follow';
import { setAmpKnob, useAmpKnob } from './settings';
import { chooseHandoff } from './server';
import { showTogether } from './together';

let showAbout: (() => void) | null = null;

// Settings… (App.tsx: useSettingsMenu): opens the Settings view
let settingsMenu: { open: () => void } | null = null;
export function useSettingsMenu(open: () => void) {
  settingsMenu = { open };
}

// Recorder… (App.tsx: useRecorderMenu): opens the Recorder view (src/RecorderView.tsx), where there is one
let recorderMenu: { open: () => void } | null = null;
export function useRecorderMenu(open: () => void) {
  recorderMenu = recorderAvailable ? { open } : null;
}

// The song shown's actions (App.tsx: useSongMenu), its title their heading; null: none (the browser, nothing playing)
let songMenu: { title: string; items: MenuItem[] } | null = null;
export function useSongMenu(menu: { title: string; items: MenuItem[] } | null) {
  songMenu = menu && menu.items.length ? menu : null;
}

// Libraries… (App.tsx: useLibrariesMenu): opens the Libraries view
let librariesMenu: { open: () => void; current?: string } | null = null;
export function useLibrariesMenu(open: () => void, current?: string) {
  librariesMenu = { open, current };
}

export function MenuButton({
  color,
  style,
}: {
  color: string;
  style?: ViewStyle;
}) {
  const p = usePalette();
  const ampKnob = useAmpKnob();
  // the music playing here moved to a player on the LAN (server.ts); not while following one (its music)
  const playOn: MenuItem[] = [
    ...(!followedName()
      ? [
          {
            text: 'Play on…',
            onPress: () => {
              ui('play on');
              chooseHandoff();
            },
          },
        ]
      : []),
    // several devices playing the same music in time (together.ts)
    { text: 'Play together…', onPress: () => showTogether() },
  ];
  // last in both menus, the app's and a song's
  const about: MenuItem[] = [
    ...(updatesAvailable()
      ? [
          {
            text: 'Check for updates',
            onPress: () => {
              ui('check for updates');
              checkForUpdates(true);
            },
          },
        ]
      : []),
    {
      text: 'About…',
      onPress: () => {
        ui('about');
        showAbout?.();
      },
    },
  ];
  // a song's menu: its own actions, then Play on…, then the volume knob under the VU meter alone (Docked.tsx),
  // then the updates and About
  const song: MenuItem[] = songMenu
    ? [
        ...songMenu.items.map((item, i) =>
          i === 0 ? { ...item, section: songMenu!.title } : item,
        ),
        ...playOn.map(item => ({ ...item, separator: true })),
        {
          text: 'Show amp volume knob',
          checked: ampKnob,
          separator: true,
          onPress: () => {
            ui('amp volume knob', ampKnob ? 'off' : 'on');
            setAmpKnob(!ampKnob);
          },
        },
        ...about.map((item, i) => ({ ...item, separator: i === 0 })),
      ]
    : [];
  const app: MenuItem[] = [
    ...(librariesMenu
      ? [
          {
            text: 'Libraries…', // (the one shown: marked in the view itself)
            onPress: () => {
              ui('libraries');
              librariesMenu?.open();
            },
          },
        ]
      : []),
    {
      // the players on the LAN (follow.ts): one followed, or this phone's own music
      text: followedName()
        ? `Players… (following ${followedName()})`
        : 'Players…',
      onPress: () => {
        ui('players');
        choosePlayer();
      },
    },
    ...playOn,
    ...(recorderMenu
      ? [
          {
            text: 'Recorder…',
            onPress: () => {
              ui('recorder');
              recorderMenu?.open();
            },
          },
        ]
      : []),
    ...(settingsMenu
      ? [
          {
            text: 'Settings…',
            separator: !!librariesMenu,
            onPress: () => {
              ui('settings');
              settingsMenu?.open();
            },
          },
        ]
      : []),
    ...about,
  ];
  // context aware: a song selected, its actions, the updates and About (the app's other ones: with no song, the browser)
  const items: MenuItem[] = song.length ? song : app;
  return (
    <CuteMenuButton
      p={p}
      items={items}
      color={color}
      style={style}
      onOpen={() => ui('menu', song.length ? 'song' : 'app')}
    />
  );
}

// The version, as Android has it (Updater.kt); on iOS the bundle's (modules/ag-media-library/ios/AGAppInfo.m)
async function appVersion(): Promise<string | null> {
  if (Platform.OS === 'ios') {
    return NativeModules.AppInfo?.version || null;
  }
  try {
    const info = await NativeModules.Updater?.info();
    return info ? info.version : null;
  } catch {
    return null;
  }
}

// <AboutHost /> once, in the app
export function AboutHost() {
  const p = usePalette();
  const [shown, setShown] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    showAbout = () => setShown(true);
    appVersion().then(setVersion);
    return () => {
      showAbout = null;
    };
  }, []);
  return (
    <AboutPanel
      p={p}
      visible={shown}
      onClose={() => setShown(false)}
      icon={require('./assets/icon.png')}
      name="AG CuteMusic"
      version={version}
      text="Cute Music player for the VU meter generation."
      credit="Designed by Adam Lars"
    />
  );
}
