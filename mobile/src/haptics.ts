// Haptic feedback (android/.../Haptics.kt, modules/ag-haptics on iOS): the volume knob's notches and its ends
// (KnobApplet.tsx). Nothing where the native side is missing. On iOS, why none can be felt is logged, once each.

import { NativeModules, Platform } from 'react-native';

import { ui } from './log';

const native = NativeModules.Haptics;
let logged: string | null = null;

async function logBlocked() {
  const why: string = native
    ? (await native.blocked?.().catch(() => '')) || ''
    : 'the native module is missing';
  if (why !== logged) {
    logged = why;
    ui('haptics', why ? `not felt: ${why}` : 'available');
  }
}

export const haptics = {
  prepare: () => {
    native?.prepare?.();
    if (Platform.OS === 'ios') {
      logBlocked();
    }
  },
  tick: () => native?.tick?.(),
  stop: () => native?.stop?.(),
};
