// Audio shared to the app from another one (Android: Telegram's Share -> AG CuteMusic: a podcast, a voice note, a
// song). The native side (SharedAudio.kt) copies each file into the phone's music (Music/AG CuteMusic/Shared/), so
// it is a song of This phone like any other; here it is found in the media index and played at once: on this phone,
// or, following a player on the LAN, on that player (player.ts: the song sent; it fetches it from this phone).

import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

import { showActions } from './ActionSheet';
import { LOCAL, forgetRows, loadLocal } from './local';
import { ui } from './log';
import { playTracks } from './player';
import type { Track } from './protocol';

const native = Platform.OS === 'android' ? NativeModules.SharedAudio : null;

type Copied = { id?: number; path?: string; name?: string; error?: string };

// The copied files' songs, once the media index has read them (it may take a moment after the copy)
async function find(copied: Copied[]): Promise<Track[]> {
  const ids = new Set(copied.map(c => String(c.id)));
  const paths = new Set(copied.map(c => c.path));
  for (let attempt = 0; attempt < 8; attempt++) {
    forgetRows();
    try {
      const library = await loadLocal(LOCAL);
      const found = library.tracks.filter(
        t => ids.has(String(t.mediaId)) || paths.has(t.rel),
      );
      if (found.length >= copied.length) {
        return found;
      }
    } catch (e: any) {
      console.warn(`[shared] ${e?.message || e}`);
      return [];
    }
    await new Promise<void>(resolve => setTimeout(resolve, 750));
  }
  return [];
}

async function received(items: Copied[], changed: () => void) {
  const failed = items.filter(item => item.error);
  const copied = items.filter(item => !item.error);
  for (const item of failed) {
    console.warn(`[shared] ${item.name}: ${item.error}`);
  }
  if (failed.length) {
    showActions(
      'Not added',
      [{ text: 'OK', onPress: () => {} }],
      failed.map(item => `${item.name}: ${item.error}`).join('\n'),
    );
  }
  if (!copied.length) {
    return;
  }
  ui('shared', copied.map(item => item.name).join(', '));
  const tracks = await find(copied);
  changed(); // the library shown read again (this phone's: the new songs in it)
  if (!tracks.length) {
    console.warn(
      `[shared] ${copied.length} copied, not in the media index yet`,
    );
    return;
  }
  const library = await loadLocal(LOCAL);
  await playTracks(library, tracks, 0, false);
}

// Started once (App.tsx): those shared before it listened, then each share as it comes
export function startShared(changed: () => void): () => void {
  if (!native) {
    return () => {};
  }
  const emitter = new NativeEventEmitter(native);
  const subscription = emitter.addListener('SharedAudio', (items: any) =>
    received(items as Copied[], changed),
  );
  native
    .take()
    .then((items: Copied[]) => items.length && received(items, changed))
    .catch(() => {});
  return () => subscription.remove();
}
