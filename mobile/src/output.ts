// Where the music plays, shown by the OUTPUT button with the output's name under or beside it. iOS: the system's
// route picker (modules/ag-audio-output). Android (AudioOutput.kt): our own menu of the outputs Android has (USB
// DACs and S/PDIF adapters included, which its switcher leaves out), the one chosen used by our player only and
// remembered; a USB/HDMI output plugged in offered at once; the system's switcher still there for cast devices.
// When Android's audio will not reach a USB device (a FiiO player's firmware), the last resort: "USB direct", the
// device driven by the app itself (android/usbaudio: bit-perfect, at each song's rate, no volume), never chosen by
// itself; once chosen, used again whenever it is plugged in, until another output is chosen.

import { useEffect, useState } from 'react';
import {
  AppState,
  DeviceEventEmitter,
  NativeModules,
  Platform,
} from 'react-native';

import { Action, showActions } from './ActionSheet';
import { IconName } from './icons';
import { logOutput } from './service';
import { ui } from './log';
import { PREFIX as SONOS, useSonos } from './sonos';

type Output = { id: number; name: string; kind: string; current: boolean };

const native = NativeModules.AudioOutput as
  | {
      showPicker(): void;
      current(): Promise<string | null>;
      list?(): Promise<Output[]>;
      routed?(): Promise<string | null>;
      usbDevices?(): Promise<string[] | null>;
      select?(id: number): Promise<boolean>;
    }
  | undefined;

const listeners = new Set<() => void>(); // the output names shown, read again after a choice
const changed = () => listeners.forEach(read => read());

function choose(output: Output | null) {
  ui('output', output ? output.name : 'automatic');
  native?.select?.(output ? output.id : 0).then(
    () => {
      changed();
      setTimeout(logOutput, 1000); // where it really went
    },
    () => {},
  );
}

// Android: the outputs as a menu, the one playing now marked
async function showOutputMenu() {
  let outputs: Output[] = [];
  let routed: string | null = null;
  try {
    outputs = (await native!.list!()) || [];
    routed = (await native!.routed?.()) ?? null;
  } catch {}
  const chosen = outputs.find(o => o.current)?.name;
  const usb = (await native!.usbDevices?.().catch(() => null)) ?? null;
  ui('output menu', { chosen, routed, usb });
  const android = outputs.filter(o => o.kind !== 'direct');
  const direct = outputs.filter(o => o.kind === 'direct');
  showActions(
    'Output',
    [
      ...android.map(o => ({
        text: `${o.current ? '✓ ' : ''}${o.name}`,
        onPress: () => choose(o),
      })),
      { text: 'Automatic (Android chooses)', onPress: () => choose(null) },
      { text: 'More outputs…', onPress: () => native?.showPicker() },
      // USB direct: the one device plugged in chosen at once; several: a menu of them; none: told so
      ...(direct.length === 1
        ? [
            {
              text: `${direct[0].current ? '✓ ' : ''}${direct[0].name}`,
              onPress: () => choose(direct[0]),
            },
          ]
        : native?.usbDevices
        ? [
            {
              text: `${direct.some(o => o.current) ? '✓ ' : ''}USB direct…`,
              onPress: () => showDirectMenu(direct),
            },
          ]
        : []),
    ],
    // what Android really does with the music, when it is not what was chosen
    routed && chosen && routed !== chosen
      ? `Android using ${routed}, not ${chosen}`
      : routed
      ? `Android using ${routed}`
      : 'Android using: not known (nothing playing?)',
  );
}

// The last resort: a USB audio device driven by the app itself, bypassing Android's audio
function showDirectMenu(direct: Output[]) {
  ui('output direct menu', direct.length);
  if (!direct.length) {
    showActions(
      'USB direct',
      [{ text: 'OK', onPress: () => {} }],
      'No USB audio device is connected',
    );
    return;
  }
  showActions(
    'USB direct',
    direct.map(o => ({
      text: `${o.current ? '✓ ' : ''}${o.name}`,
      onPress: () => choose(o),
    })),
    "Bypasses Android's audio when it does not reach the device: bit-perfect, at each song's own rate, volume on the amplifier",
  );
}

if (Platform.OS === 'android' && native?.list) {
  // the direct output opened, closed (unplugged, another output chosen), failed or not allowed
  DeviceEventEmitter.addListener(
    'AudioOutputDirect',
    (e: { event: string; name: string }) => {
      console.log(`[player] usb direct ${e.event}: ${e.name}`);
      changed();
    },
  );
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

// Android: this phone's outputs as rows of the Devices sheet (server.ts), the one in use ticked, so they are seen
// at once, not behind "Choose its output…"; then Automatic, More outputs… and USB direct as in the menu above.
// null where there is no list of them (iOS: the system's picker)
const OUTPUT_ICONS: Record<string, IconName> = {
  speaker: 'speaker',
  headphones: 'headset',
  usb: 'usb',
  bluetooth: 'bluetooth',
  hdmi: 'wave',
  line: 'wave',
};
export async function localOutputActions(): Promise<Action[] | null> {
  if (!native?.list) {
    return null;
  }
  let outputs: Output[] = [];
  try {
    outputs = (await native.list()) || [];
  } catch {
    return null;
  }
  const android = outputs.filter(o => o.kind !== 'direct');
  const direct = outputs.filter(o => o.kind === 'direct');
  return [
    ...android.map(o => ({
      text: o.name,
      icon: OUTPUT_ICONS[o.kind] || ('speaker' as IconName),
      checked: o.current,
      onPress: () => choose(o),
    })),
    {
      text: 'Automatic (Android chooses)',
      icon: 'default' as IconName,
      onPress: () => choose(null),
    },
    ...(direct.length === 1
      ? [
          {
            text: direct[0].name,
            icon: 'usb' as IconName,
            checked: direct[0].current,
            onPress: () => choose(direct[0]),
          },
        ]
      : native.usbDevices
      ? [
          {
            text: 'USB direct…',
            icon: 'usb' as IconName,
            checked: direct.some(o => o.current),
            onPress: () => showDirectMenu(direct),
          },
        ]
      : []),
    { text: 'More outputs…', onPress: () => native.showPicker() },
  ];
}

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
  const sonos = useSonos(); // (a Sonos room played on: its name)
  return sonos.room ? SONOS + sonos.room : name;
}

export const isIOS = Platform.OS === 'ios';
