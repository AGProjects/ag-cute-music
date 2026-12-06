// Updates of the app installed from its APK (Android, not from a store), as the desktop's (cutemusic/updater.py):
// the feed next to the APK on the download server (FEED_URL, made and uploaded by upload_beta.sh) checked 15 s after
// start, then once a day (also when the app comes back after a day away); a newer build: a dialog with its notes,
// Install / Skip this version / Later; Install: the APK downloaded and checked against the feed's sha256, then
// handed to Android's installer (Updater.kt), which asks to confirm. Not in development builds, not on iOS.
//
// The feed: {"version": "1.4.0", "build": 10400, "url": "https://download.ag-projects.com/Cute/AG-CuteMusic.apk?v=10400",
//            "sha256": "...", "size": 72652913, "notes": "..."}

import {
  Alert,
  AppState,
  DeviceEventEmitter,
  NativeModules,
  Platform,
  ToastAndroid,
} from 'react-native';

import { settings } from './settings';

export const FEED_URL =
  'https://download.ag-projects.com/Cute/AGCuteMusicAndroid.json';
const FIRST_CHECK = 15 * 1000;
const CHECK_EVERY = 24 * 3600 * 1000;

type Feed = {
  version: string;
  build: number;
  url: string;
  sha256: string;
  size?: number;
  notes?: string;
};

const native = NativeModules.Updater as
  | {
      info(): Promise<{
        version: string;
        build: number;
        installer: string | null;
        sideloaded: boolean;
      }>;
      download(url: string, sha256: string): Promise<string>;
      install(path: string): Promise<boolean>;
    }
  | undefined;

let busy = false;

const toast = (text: string) => ToastAndroid.show(text, ToastAndroid.LONG);

// manual: told also when there is nothing newer, and a skipped version offered again
export async function checkForUpdates(manual = false): Promise<void> {
  if (!native || busy) {
    return;
  }
  busy = true;
  try {
    const app = await native.info();
    if (!app.sideloaded) {
      console.log(
        `[updater] installed by ${app.installer}: its store updates it`,
      );
      return;
    }
    settings.set('updater/checked', Date.now());
    const response = await fetch(`${FEED_URL}?t=${Date.now()}`);
    if (!response.ok) {
      throw new Error(`${response.status} ${FEED_URL}`);
    }
    const feed = (await response.json()) as Feed;
    console.log(
      `[updater] this ${app.version} (${app.build}), available ${feed.version} (${feed.build})`,
    );
    if (!(feed.build > app.build) || !feed.url || !feed.sha256) {
      manual &&
        Alert.alert('AG CuteMusic', `${app.version} is the latest version.`);
      return;
    }
    if (!manual && (await settings.get('updater/skipped', 0)) === feed.build) {
      return;
    }
    offer(app.version, feed);
  } catch (e: any) {
    console.warn(`[updater] ${e?.message || e}`);
    manual &&
      Alert.alert(
        'AG CuteMusic',
        `Could not check for updates: ${e?.message || e}`,
      );
  } finally {
    busy = false;
  }
}

function offer(current: string, feed: Feed) {
  const size = feed.size ? ` (${(feed.size / 1e6).toFixed(0)} MB)` : '';
  Alert.alert(
    `AG CuteMusic ${feed.version}`,
    `A new version is available; this is ${current}.${
      feed.notes ? `\n\n${feed.notes.trim()}` : ''
    }`,
    [
      {
        text: 'Skip this version',
        onPress: () => {
          console.log(`[ui] update skipped ${feed.version}`);
          settings.set('updater/skipped', feed.build);
        },
      },
      {
        text: 'Later',
        style: 'cancel',
        onPress: () => console.log('[ui] update later'),
      },
      {
        text: `Install${size}`,
        onPress: () => {
          console.log(`[ui] update install ${feed.version}`);
          install(feed);
        },
      },
    ],
  );
}

async function install(feed: Feed) {
  if (!native || busy) {
    return;
  }
  busy = true;
  let shown = 0; // the last quarter shown
  const subscription = DeviceEventEmitter.addListener(
    'UpdateProgress',
    ({ done, total }: { done: number; total: number }) => {
      const quarter = total > 0 ? Math.floor((done / total) * 4) : 0;
      if (quarter > shown && quarter < 4) {
        shown = quarter;
        toast(`Downloading AG CuteMusic ${feed.version}: ${quarter * 25}%`);
      }
    },
  );
  try {
    toast(`Downloading AG CuteMusic ${feed.version}…`);
    const path = await native.download(feed.url, feed.sha256);
    console.log(`[updater] downloaded ${feed.version}, installing`);
    await native.install(path);
  } catch (e: any) {
    console.warn(`[updater] ${feed.version}: ${e?.message || e}`);
    Alert.alert(
      'AG CuteMusic',
      `The update could not be installed: ${e?.message || e}`,
    );
  } finally {
    subscription.remove();
    busy = false;
  }
}

// Whether this build can update itself: the menu's Check for updates (Android, not a development build)
export const updatesAvailable = () =>
  Platform.OS === 'android' && !!native && !__DEV__;

// Started once, by the app: the checks, at start and daily
export function startUpdater(): () => void {
  if (Platform.OS !== 'android' || !native || __DEV__) {
    return () => {};
  }
  const due = async () => {
    const last = await settings.get('updater/checked', 0);
    if (Date.now() - last >= CHECK_EVERY) {
      checkForUpdates();
    }
  };
  const first = setTimeout(() => checkForUpdates(), FIRST_CHECK);
  const daily = setInterval(due, 3600 * 1000);
  const subscription = AppState.addEventListener(
    'change',
    state => state === 'active' && due(),
  );
  return () => {
    clearTimeout(first);
    clearInterval(daily);
    subscription.remove();
  };
}
