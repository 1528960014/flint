// @vitest-environment node
import { spring } from 'motion';
import { describe, expect, it } from 'vitest';
import { presenceExitSpring, releaseSpring, springPresets } from './presets';

describe('Arc time scaling', () => {
  it('settles the snappy exit 1.5× faster without increasing the bounce', () => {
    const enter = spring({ ...springPresets.snappy, keyframes: [0, 1] });
    const exit = spring({ ...presenceExitSpring, keyframes: [0, 1] });
    for (const t of [10, 40, 80, 120]) {
      expect(exit.next(t).value).toBeCloseTo(enter.next(1.5 * t).value, 6);
    }
  });

  it('catches the actual incoming drag velocity without throwing beyond 6% of the rail', () => {
    const rail = 22;
    for (const initial of [-rail, -4, 0, 4, rail]) {
      for (const velocity of [-8000, -75, 0, 75, 8000]) {
        const options = releaseSpring(initial, velocity, rail);
        const run = spring({ ...options, keyframes: [initial, 0], restDelta: 0.00001, restSpeed: 0.0001 });
        const rate = options.damping / springPresets.bouncy.damping;
        const tiny = 0.0001 / rate;
        const initialSlope = (run.next(tiny).value - initial) * 1000 / tiny;
        expect(Math.abs(initialSlope - velocity)).toBeLessThan(Math.max(0.01, Math.abs(velocity) * 0.001));

        let min = initial, max = initial;
        for (let i = 1; i <= 1200; i++) {
          const value = run.next(i / (2 * rate)).value;
          min = Math.min(min, value); max = Math.max(max, value);
        }
        expect(max - Math.max(0, initial)).toBeLessThan(rail * 0.06);
        expect(Math.min(0, initial) - min).toBeLessThan(rail * 0.06);
      }
    }
  });
});
