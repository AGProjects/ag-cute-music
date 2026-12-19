// The touch of the VOLUME knob, the same on the portrait plate (KnobApplet.tsx) and the landscape Amp (Amp.tsx): two
// fingers rotated as on a real knob, or one slid along its rim, by the side of the knob it is on (slideOf); a tick
// felt at each notch, a firmer one at the ends (haptics.ts).

import { useCallback, useMemo, useRef } from 'react';
import { GestureResponderEvent, PanResponder } from 'react-native';

import { haptics } from './haptics';
import { ui } from './log';

export const KNOB_SWEEP = 135; // degrees either side of the top

// the knob's ratio (0..1 of its sweep) to the volume: 10 is full volume, 11 (red) past it, as on the Amp
const PER_RATIO = 11 / 10;
// the detents felt over the knob's sweep: 4 between each of its numbers (0..11)
const NOTCHES = 44;
const notchOf = (volume: number) => Math.round((volume / PER_RATIO) * NOTCHES);

// what turns the knob: two fingers, the angle of the line between them (degrees); one, where it is (in the page)
function readingOf(
  e: GestureResponderEvent,
): { fingers: 2; angle: number } | { fingers: 1; x: number; y: number } | null {
  const touches = [...e.nativeEvent.touches].sort(
    (a, b) => Number(a.identifier) - Number(b.identifier),
  );
  if (touches.length >= 2) {
    const [a, b] = touches;
    return {
      fingers: 2,
      angle: (Math.atan2(b.pageY - a.pageY, b.pageX - a.pageX) * 180) / Math.PI,
    };
  }
  if (touches.length === 1) {
    return { fingers: 1, x: touches[0].pageX, y: touches[0].pageY };
  }
  return null;
}

// One finger: the way it slides that turns the knob clockwise, by where it starts from the knob's centre (dx, dy):
// above it, along x (right); elsewhere, beside it along y (left: up, right: down), under it too (a slide sideways
// there makes no sense: its side's)
function slideOf(dx: number, dy: number): { axis: 'x' | 'y'; sign: number } {
  return dy < 0 && -dy > Math.abs(dx)
    ? { axis: 'x', sign: 1 }
    : { axis: 'y', sign: dx > 0 ? 1 : -1 };
}

export function useKnobTurn({
  centre: knob,
  travel,
  volume,
  turn,
  onPress,
}: {
  centre: { x: number; y: number }; // the knob's, in the view touched
  travel: number; // px one finger slides for the knob's whole sweep
  volume: number;
  turn: (volume: number) => void;
  onPress?: () => void; // a tap
}) {
  // two fingers: the angle of the line between them, its change since the last move turning the knob by as much;
  // one finger, once moved past a tap: slid clockwise along the rim from where it started (slideOf), travel (px)
  // the whole sweep (stopped at its ends, as a real one: turned back, it moves at once). A change in the fingers
  // starts again from where it is.
  const travelRef = useRef(travel);
  travelRef.current = travel;
  const plate = useRef<any>(null); // (the View's host view: measure)
  const knobRef = useRef(knob);
  knobRef.current = knob;
  const centre = useRef<{ x: number; y: number } | null>(null); // the knob's, in the page
  const locate = useCallback(() => {
    plate.current?.measure(
      (
        _x: number,
        _y: number,
        _w: number,
        _h: number,
        pageX: number,
        pageY: number,
      ) => {
        centre.current = {
          x: pageX + knobRef.current.x,
          y: pageY + knobRef.current.y,
        };
      },
    );
  }, []);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const turnRef = useRef(turn);
  turnRef.current = turn;
  const pressRef = useRef(onPress);
  pressRef.current = onPress;
  const gesture = useRef({
    value: 0,
    last: null as number | null,
    fingers: 0,
    slide: { axis: 'y', sign: -1 } as { axis: 'x' | 'y'; sign: number },
    rotating: false,
    moved: false,
  });
  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, g) => g.numberActiveTouches >= 2,
        onPanResponderGrant: () => {
          gesture.current = {
            value: volumeRef.current,
            last: null,
            fingers: 0,
            slide: { axis: 'y', sign: -1 },
            rotating: false,
            moved: false,
          };
          locate(); // (scrolled or laid out again since: where the knob is now)
        },
        onPanResponderMove: (e, g) => {
          const s = gesture.current;
          if (Math.abs(g.dx) > 8 || Math.abs(g.dy) > 8) {
            s.moved = true;
          }
          const reading = readingOf(e);
          // one finger turns only once it is not a tap
          if (reading === null || (reading.fingers === 1 && !s.moved)) {
            s.last = null;
            return;
          }
          s.moved = true;
          if (reading.fingers !== s.fingers) {
            s.fingers = reading.fingers; // one finger to two or back: from where it is
            s.last = null;
          }
          if (s.last === null && reading.fingers === 1) {
            // (where the thumb started, kept while it moves: unknown, the left side's)
            const c = centre.current;
            s.slide = c
              ? slideOf(g.x0 - c.x, g.y0 - c.y)
              : { axis: 'y', sign: -1 };
          }
          const at =
            reading.fingers === 2
              ? reading.angle
              : s.slide.axis === 'x'
              ? reading.x
              : reading.y;
          if (s.last === null) {
            if (!s.rotating) {
              s.value = volumeRef.current;
              haptics.prepare();
            }
            s.rotating = true;
            s.last = at;
            return;
          }
          let ratio; // of the knob's sweep
          if (s.fingers === 2) {
            let d = at - s.last;
            if (d > 180) {
              d -= 360;
            } else if (d < -180) {
              d += 360;
            }
            ratio = d / (2 * KNOB_SWEEP);
          } else {
            ratio = (s.slide.sign * (at - s.last)) / travelRef.current;
          }
          s.last = at;
          const value = Math.max(0, Math.min(1, s.value + ratio * PER_RATIO));
          if (value !== s.value) {
            const was = s.value;
            s.value = value;
            turnRef.current(value);
            if ((value === 0 || value === 1) && value !== was) {
              haptics.stop(); // an end reached
            } else if (notchOf(value) !== notchOf(was)) {
              haptics.tick();
            }
          }
        },
        onPanResponderRelease: () => {
          const s = gesture.current;
          if (s.rotating) {
            ui('volume knob', `${Math.round(s.value * 100)}%`);
          } else if (!s.moved) {
            pressRef.current?.();
          }
        },
        // kept: the stack's swipe sideways never works on the knob (one finger or two)
        onPanResponderTerminationRequest: () => false,
      }),
    [locate],
  );

  return { ref: plate, onLayout: locate, panHandlers: pan.panHandlers };
}
