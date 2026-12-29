/**
 * The analog needles' movement (src/meter.ts): a beat reached, and calmer the heavier.
 *
 * @format
 */

jest.mock('../src/levels', () => ({ FLOOR: -60 }));
jest.mock('../src/settings', () => ({ needleInertia: () => 0.5 }));
const { needleMovement, needleRatio, needleStep } =
  require('../src/meter') as typeof import('../src/meter');

// a 100 ms beat at -1 VU twice a second over a -11 VU bed: how high the needle gets, and its travel a second
function play(inertia: number) {
  const movement = needleMovement(inertia);
  const dt = 0.004;
  let [position, speed, held, top, travel] = [0, 0, -60, 0, 0];
  for (let i = 0; i < 2500; i++) {
    const level = (i * dt) % 0.5 < 0.1 ? -1 : -11;
    held = Math.max(
      level,
      level + (held - level) * Math.exp(-dt / movement.release),
    );
    const before = position;
    [position, speed] = needleStep(
      position,
      speed,
      needleRatio(held),
      movement,
      dt,
    );
    if (i > 1000) {
      top = Math.max(top, position);
      travel += Math.abs(position - before) / 6;
    }
  }
  return { top, travel };
}

test('a beat is reached at any inertia, with less travel the heavier', () => {
  const [light, middle, heavy] = [0, 0.5, 1].map(play);
  for (const { top } of [light, middle, heavy]) {
    expect(top).toBeGreaterThan(needleRatio(-1) * 0.8);
    expect(top).toBeLessThan(needleRatio(-1) * 1.1);
  }
  expect(light.travel).toBeGreaterThan(middle.travel * 1.2);
  expect(middle.travel).toBeGreaterThan(heavy.travel * 1.2);
});
