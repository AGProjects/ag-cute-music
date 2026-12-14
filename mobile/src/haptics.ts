// Haptic feedback (android/.../Haptics.kt, modules/ag-haptics on iOS): the volume knob's notches and its ends
// (KnobApplet.tsx). Nothing where the native side is missing.

import { NativeModules } from 'react-native';

const native = NativeModules.Haptics;

export const haptics = {
  prepare: () => native?.prepare?.(),
  tick: () => native?.tick?.(),
  stop: () => native?.stop?.(),
};
