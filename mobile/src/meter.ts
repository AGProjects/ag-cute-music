// The meters' movement, as the desktop's (visuals.VUMeter, amp.AmpView): the level with VU-like ballistics (fast
// up, ~300 ms down), the peak held a moment, the needles a mass on a spring with their 0 VU following the music's
// loudness, the spectrum's bars falling slowly. Run with the screen's refresh (at most FRAME apart) while shown and
// something moves, a few times a second at rest.
// The needles are native Animated values (AnalogFaces.tsx turns two small views with them): moving them renders no
// view. With the analog meter shown, the views are rendered again only when a PEAK lamp changes.

import { useEffect, useRef, useState } from 'react';
import { Animated, AppState } from 'react-native';

import { FLOOR, Frame } from './levels';

export const VU_MIN = -20;
export const VU_MAX = 3;
export const SWEEP = 42;
export const PEAK_VU = 1;

export function needleRatio(vu: number) {
  const v = Math.max(VU_MIN - 1.5, Math.min(VU_MAX + 1, vu));
  const low = 10 ** (VU_MIN / 20);
  const high = 10 ** (VU_MAX / 20);
  return (10 ** (v / 20) - low) / (high - low);
}

const HOLD = 1.2;
const RELEASE = 0.3;
const TRIM_UP = 1;
const TRIM_DOWN = 10;
const HEADROOM = 3;
// the needles' movement: its natural frequency (rad/s) and damping ratio. Heavier than the desktop's (16, 0.78: a VU
// meter's standard 300 ms), which looked nervous on a phone: there in about half a second, not past it
const SPRING = 10;
const DAMPING = 0.85;
export const DB_LOW = -72;
export const DB_HIGH = -12;
const TILT = 3;
const FRAME = 16; // ms: drawn 60 times a second at most (a 120 Hz screen: every other refresh)
const REST = 200; // ms: looked at so often at rest, for the music to come back

export type MeterState = {
  rms: [number, number];
  peaks: [number, number];
  needles: [Animated.Value, Animated.Value]; // needleRatio's, moved without rendering (needlesOnly)
  peakLit: [boolean, boolean];
  bars: number[]; // the spectrum's, dB, tilted
  barPeaks: number[];
};

const NEEDLE_REST = needleRatio(VU_MIN - 2);
const needle = () =>
  new Animated.Value(Math.max(-0.02, NEEDLE_REST), { useNativeDriver: true });
// s: the needles' frames told in the log, first after so long, then each so long, while they move
const RATE = [10, 60];

const rest = (bars: number, floor: number): MeterState => ({
  rms: [floor, floor],
  peaks: [floor, floor],
  needles: [needle(), needle()],
  peakLit: [false, false],
  bars: Array(bars).fill(DB_LOW),
  barPeaks: Array(bars).fill(DB_LOW),
});

// bars: how many spectrum bars are drawn (0: none); floor: the lowest level shown (dB: the music's FLOOR, the
// Recorder's METER_FLOOR); needlesOnly: the analog meter shown, nothing else of the state looked at
export function useMeter(
  read: () => Frame | null,
  bars: number,
  active = true,
  floor = FLOOR,
  needlesOnly = false,
): MeterState {
  const [state, setState] = useState<MeterState>(() => rest(bars, floor));
  const { needles } = state; // (the same two always)
  const s = useRef({
    rms: [floor, floor],
    peaks: [
      [floor, 0],
      [floor, 0],
    ] as [number, number][],
    needles: [NEEDLE_REST, NEEDLE_REST],
    shown: [NaN, NaN], // the needles as last drawn
    speeds: [0, 0],
    lit: [0, 0],
    reference: -18,
    bars: [] as number[],
    barPeaks: [] as [number, number][],
    last: Date.now() / 1000,
  });
  const [foreground, setForeground] = useState(
    AppState.currentState !== 'background', // (not told yet at start: taken as shown)
  );
  useEffect(() => {
    const sub = AppState.addEventListener('change', value =>
      setForeground(value === 'active'),
    );
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!active || !foreground) {
      return; // off screen, in the background: nothing computed nor drawn
    }
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drawn = 0;
    let quiet = 0;
    // how fluid it is on this device: its frames told in the log (RATE)
    let frames = 0;
    let first = 0;
    let slowest = 0;
    let drawnAt = 0;
    let told = 0;
    const m = s.current;
    // (m.last kept from the last tick: a restart, a new read() say, must not make the next tick's time 0, the
    // levels then never falling; a long pause is capped below, elapsed at most 0.1 s)
    const tick = () => {
      const now = Date.now() / 1000;
      const elapsed = Math.min(0.1, now - m.last);
      m.last = now;
      const level = read();
      const target = level ? level.rms : [floor, floor];
      const fall = Math.exp(-elapsed / RELEASE);
      let moved = false;
      for (let c = 0; c < 2; c++) {
        const value = m.rms[c];
        const next =
          target[c] > value
            ? target[c]
            : target[c] + (value - target[c]) * fall;
        moved ||= Math.abs(next - value) > 0.01;
        m.rms[c] = next;
        const peak = level ? level.peak[c] : floor;
        if (peak >= m.peaks[c][0] || now - m.peaks[c][1] > HOLD) {
          if (peak >= m.peaks[c][0]) {
            m.peaks[c] = [peak, now];
          } else if (m.peaks[c][0] > floor) {
            m.peaks[c] = [
              Math.max(floor, m.peaks[c][0] - 30 * elapsed),
              m.peaks[c][1],
            ];
            moved = true;
          }
        }
      }
      const loudness = Math.max(...m.rms);
      if (loudness > -40) {
        const goal = Math.min(0, Math.max(-24, loudness + HEADROOM));
        m.reference +=
          (goal - m.reference) *
          Math.min(1, elapsed / (goal > m.reference ? TRIM_UP : TRIM_DOWN));
      }
      // the needles: a spring after the latest level, in small steps
      const steps = Math.max(1, Math.ceil(elapsed / 0.004));
      const dt = elapsed / steps;
      for (let c = 0; c < 2; c++) {
        const goal =
          target[c] > floor
            ? needleRatio(target[c] - m.reference)
            : needleRatio(VU_MIN - 2);
        let position = m.needles[c];
        let speed = m.speeds[c];
        for (let i = 0; i < steps; i++) {
          speed +=
            (SPRING ** 2 * (goal - position) - 2 * DAMPING * SPRING * speed) *
            dt;
          position += speed * dt;
        }
        moved ||=
          Math.abs(position - m.needles[c]) > 0.0004 || Math.abs(speed) > 0.002;
        m.needles[c] = position;
        m.speeds[c] = speed;
        if (position >= needleRatio(PEAK_VU)) {
          m.lit[c] = now;
        }
      }
      // the spectrum, grouped into the bars drawn, tilted +3 dB an octave about 1 kHz
      if (bars > 0) {
        if (m.bars.length !== bars) {
          m.bars = Array(bars).fill(DB_LOW);
          m.barPeaks = Array(bars).fill([DB_LOW, now]);
        }
        const spectrum = level?.spectrum;
        for (let i = 0; i < bars; i++) {
          let value = DB_LOW;
          if (spectrum && spectrum.length) {
            const from = Math.floor((i * spectrum.length) / bars);
            const to = Math.max(
              from + 1,
              Math.floor(((i + 1) * spectrum.length) / bars),
            );
            const db = Math.max(...spectrum.slice(from, to));
            const lo = Math.log2(level!.low);
            const hi = Math.log2(level!.high);
            const centre = 2 ** (lo + ((hi - lo) * (i + 0.5)) / bars);
            value = Math.max(DB_LOW, db + TILT * Math.log2(centre / 1000));
          }
          const old = m.bars[i];
          const next = value > old ? value : value + (old - value) * fall;
          moved ||= Math.abs(next - old) > 0.05;
          m.bars[i] = next;
          const [peak, since] = m.barPeaks[i];
          if (next >= peak) {
            m.barPeaks[i] = [next, now];
          } else if (now - since > HOLD * 0.5 && peak > DB_LOW) {
            m.barPeaks[i] = [Math.max(DB_LOW, peak - 24 * elapsed), since];
            moved = true;
          }
        }
      }
      const lit = [now - m.lit[0] < 0.35, now - m.lit[1] < 0.35] as [
        boolean,
        boolean,
      ];
      quiet = moved || level ? 0 : quiet + 1;
      if (needlesOnly && level) {
        if (first) {
          slowest = Math.max(slowest, now - drawnAt);
          frames++;
        }
        first = first || now;
        drawnAt = now;
        if (now - first >= RATE[told]) {
          console.log(
            `[meter] needles: ${Math.round(
              frames / (now - first),
            )} frames a second, the longest wait ${Math.round(
              slowest * 1000,
            )} ms${__DEV__ ? ' (a debug build: slower than a release)' : ''}`,
          );
          told = 1;
          frames = first = slowest = 0;
        }
      } else if (!level && frames > 0) {
        frames = first = slowest = 0; // (paused meanwhile: counted from the start again)
      }
      if (needlesOnly) {
        for (let c = 0; c < 2; c++) {
          if (!(Math.abs(m.needles[c] - m.shown[c]) < 0.0004)) {
            m.shown[c] = m.needles[c];
            needles[c].setValue(Math.max(-0.02, m.needles[c]));
          }
        }
        setState(old =>
          old.peakLit[0] === lit[0] && old.peakLit[1] === lit[1]
            ? old
            : { ...old, peakLit: lit },
        );
      } else if (quiet < 3) {
        setState({
          rms: [m.rms[0], m.rms[1]],
          peaks: [m.peaks[0][0], m.peaks[1][0]],
          needles,
          peakLit: lit,
          bars: [...m.bars],
          barPeaks: m.barPeaks.map(p => p[0]),
        });
      }
      schedule();
    };
    // moving: with the screen's refresh, so the needles glide; at rest: a timer, rarely
    const refresh = (time: number) => {
      if (time - drawn < FRAME - 2) {
        frame = requestAnimationFrame(refresh);
        return;
      }
      drawn = time;
      tick();
    };
    const schedule = () => {
      if (quiet < 3) {
        frame = requestAnimationFrame(refresh);
      } else {
        timer = setTimeout(tick, REST);
      }
    };
    tick();
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [read, bars, active, foreground, floor, needlesOnly, needles]);
  return state;
}
