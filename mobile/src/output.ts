// Where the music plays, shown by the OUTPUT button with the output's name under or beside it. iOS: the system's
// route picker (modules/ag-audio-output). Android (AudioOutput.kt): our own menu of the outputs Android has (USB
// DACs and S/PDIF adapters included, which its switcher leaves out), the one chosen used by our player only and
// remembered; a USB/HDMI output plugged in offered at once; the system's switcher still there for cast devices.

import { useEffect, useState } from 'react';
import {
  AppState,
  DeviceEventEmitter,
  NativeModules,
  Platform,
} from 'react-native';

import { showActions } from './ActionSheet';
import { ui } from './log';

type Output = { id: number; name: string; kind: string; current: boolean };

const native = NativeModules.AudioOutput as
  | {
      showPicker(): void;
      current(): Promise<string | null>;
      list?(): Promise<Output[]>;
      select?(id: number): Promise<boolean>;
    }
  | undefined;

const listeners = new Set<() => void>(); // the output names shown, read again after a choice
const changed = () => listeners.forEach(read => read());

function choose(output: Output | null) {
  ui('output', output ? output.name : 'automatic');
  native?.select?.(output ? output.id : 0).then(changed, () => {});
}

// Android: the outputs as a menu, the one playing now marked
async function showOutputMenu() {
  let outputs: Output[] = [];
  try {
    outputs = (await native!.list!()) || [];
  } catch {}
  showActions('Output', [
    ...outputs.map(o => ({
      text: `${o.current ? '✓ ' : ''}${o.name}`,
      onPress: () => choose(o),
    })),
    { text: 'Automatic (Android chooses)', onPress: () => choose(null) },
    { text: 'More outputs…', onPress: () => native?.showPicker() },
  ]);
}

if (Platform.OS === 'android' && native?.list) {
  DeviceEventEmitter.addListener(
    'AudioOutputAdded',
    (o: { id: number; name: string }) => {
      ui('output plugged in', o.name);
      showActions(
        `Play through ${o.name}?`,
        [
          {
            text: `Use ${o.name}`,
            onPress: () => choose({ ...o, kind: '', current: false }),
          },
          { text: 'Not now', onPress: () => ui('output', 'not now') },
        ],
        'An audio output was plugged in',
      );
    },
  );
}

export const outputAvailable = !!native;

// Android: the switcher opened by a button of ours; iOS: the button is Apple's own view (OutputButton)
export function showOutputPicker() {
  ui('output picker');
  if (native?.list) {
    showOutputMenu();
  } else {
    native?.showPicker();
  }
}

// The output's name, kept current: every few seconds while shown, and when back from the picker
export function useOutputName(): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!native) {
      return;
    }
    let live = true;
    const read = () =>
      native
        .current()
        .then(value => live && setName(value))
        .catch(() => {});
    read();
    listeners.add(read);
    const timer = setInterval(read, 3000);
    const subscription = AppState.addEventListener(
      'change',
      state => state === 'active' && read(),
    );
    return () => {
      live = false;
      listeners.delete(read);
      clearInterval(timer);
      subscription.remove();
    };
  }, []);
  return name;
}

export const isIOS = Platform.OS === 'ios';
