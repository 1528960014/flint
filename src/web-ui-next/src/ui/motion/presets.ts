export const springPresets = {
  snappy: { type: 'spring', stiffness: 700, damping: 40, mass: 0.8 },
  bouncy: { type: 'spring', stiffness: 440, damping: 29, mass: 1 },
  gentle: { type: 'spring', stiffness: 220, damping: 26, mass: 1 },
  layout: { type: 'spring', stiffness: 500, damping: 38, mass: 1 },
} as const;

export type SpringPresetName = keyof typeof springPresets;
export type SpringPreset = (typeof springPresets)[SpringPresetName];

// Time-scale the same spring, preserving its damping ratio (not a fifth token).
function faster(base: SpringPreset, rate: number) {
  return { ...base, stiffness: base.stiffness * rate ** 2, damping: base.damping * rate };
}

export const presenceExitSpring = faster(springPresets.snappy, 1.5);

/** A release inherits the rendered pointer velocity, but doesn't fling the
 * decoration across the screen. Speed up the bouncy return only for a fast
 * throw. Bound |v|/(omega * range) to 0.10 at the center, 0.35 at
 * the rail. The damped response is linear in initial offset and velocity:
 * the four limiting trajectories also bound intermediate releases. */
export function releaseSpring(position: number, velocity: number, travel: number) {
  const base = springPresets.bouncy;
  const omega = Math.sqrt(base.stiffness / base.mass);
  const range = Math.max(travel, Math.abs(position), 1);
  const budget = omega * (0.10 * range + 0.25 * Math.abs(position));
  return { ...faster(base, Math.max(1, Math.abs(velocity) / budget)), velocity };
}
