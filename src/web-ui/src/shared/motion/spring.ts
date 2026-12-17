/**
 * Zero-dependency, frame-rate-independent interruptible spring physics solver.
 *
 * Uses semi-implicit Euler integration with fixed sub-stepping (step <= 2ms)
 * so 60Hz, 120Hz, 144Hz, 165Hz, and 240Hz displays converge along virtually
 * identical trajectories without numerical divergence, while preserving
 * continuous velocity when targets change mid-flight (Arc / Kettu feel).
 */

import { isReducedMotionPreferred } from '../utils/motionPreference';

/** Maximum physics sub-step in milliseconds (guarantees stability at any refresh rate). */
export const SPRING_MAX_SUBSTEP_MS = 2;

/** Minimum allowed custom physics sub-step in milliseconds to prevent runaway step counts. */
export const SPRING_MIN_SUBSTEP_MS = 0.25;

/** Maximum frame delta accepted per tick to prevent large jumps after backgrounding. */
export const SPRING_MAX_DELTA_MS = 64;

/** Hard upper bound on custom `maxDeltaMs` accepted per tick. */
export const SPRING_MAX_CUSTOM_DELTA_MS = 1000;

/** Hard cap on integration sub-steps per single `stepSpring` call (DoS / hang guard). */
export const SPRING_MAX_SUBSTEPS_PER_TICK = 512;

export interface SpringConfig {
  /** Spring stiffness (tension), k > 0. Higher values feel snappier. */
  readonly stiffness: number;
  /** Damping coefficient, c >= 0. Lower values produce livelier overshoot. */
  readonly damping: number;
  /** Attached mass, m > 0. Defaults to 1. */
  readonly mass: number;
  /** Position displacement threshold (units) below which the spring may rest. */
  readonly restDelta: number;
  /** Velocity threshold (units/sec) below which the spring may rest. */
  readonly restSpeed: number;
}

export type SpringPresetName = 'snappy' | 'arc' | 'gentle' | 'sheet';

/**
 * Calibrated Flint spring presets aligned with `flintCraft.css` tactile feel:
 * - `snappy`: crisp control feedback, switches, micro-indicators (critically damped feel)
 * - `arc`: responsive Arc/Kettu-style glide with subtle, energetic settle
 * - `gentle`: calm editorial reveal and secondary surface drift
 * - `sheet`: weighted drawer / panel / sheet motion with grounded inertia
 */
export const FLINT_SPRINGS: Readonly<Record<SpringPresetName, SpringConfig>> = Object.freeze({
  snappy: Object.freeze({
    stiffness: 520,
    damping: 38,
    mass: 1,
    restDelta: 0.01,
    restSpeed: 0.1,
  }),
  arc: Object.freeze({
    stiffness: 380,
    damping: 26,
    mass: 1,
    restDelta: 0.01,
    restSpeed: 0.1,
  }),
  gentle: Object.freeze({
    stiffness: 240,
    damping: 26,
    mass: 1,
    restDelta: 0.01,
    restSpeed: 0.1,
  }),
  sheet: Object.freeze({
    stiffness: 310,
    damping: 32,
    mass: 1.05,
    restDelta: 0.01,
    restSpeed: 0.1,
  }),
});

export type SpringConfigInput = SpringPresetName | Partial<SpringConfig>;

export interface SpringState {
  value: number;
  velocity: number;
  target: number;
  done: boolean;
}

export interface SpringStepOptions {
  /** Override reduced-motion detection (useful in deterministic tests). */
  reducedMotion?: boolean;
  /** Custom maximum sub-step size in ms (defaults to `SPRING_MAX_SUBSTEP_MS` = 2ms). */
  maxSubstepMs?: number;
  /** Custom maximum frame delta clamp in ms (defaults to `SPRING_MAX_DELTA_MS` = 64ms). */
  maxDeltaMs?: number;
}

export function resolveSpringConfig(input?: SpringConfigInput): SpringConfig {
  if (!input) {
    return FLINT_SPRINGS.arc;
  }
  if (typeof input === 'string') {
    return FLINT_SPRINGS[input] ?? FLINT_SPRINGS.arc;
  }
  const base = FLINT_SPRINGS.arc;
  const stiffness =
    typeof input.stiffness === 'number' && Number.isFinite(input.stiffness) && input.stiffness > 0
      ? input.stiffness
      : base.stiffness;
  const damping =
    typeof input.damping === 'number' && Number.isFinite(input.damping) && input.damping >= 0
      ? input.damping
      : base.damping;
  const mass =
    typeof input.mass === 'number' && Number.isFinite(input.mass) && input.mass > 0
      ? input.mass
      : base.mass;
  const restDelta =
    typeof input.restDelta === 'number' && Number.isFinite(input.restDelta) && input.restDelta > 0
      ? input.restDelta
      : base.restDelta;
  const restSpeed =
    typeof input.restSpeed === 'number' && Number.isFinite(input.restSpeed) && input.restSpeed > 0
      ? input.restSpeed
      : base.restSpeed;

  return { stiffness, damping, mass, restDelta, restSpeed };
}

export function isSpringAtRest(
  value: number,
  velocity: number,
  target: number,
  config: SpringConfig,
): boolean {
  return (
    Math.abs(target - value) <= config.restDelta &&
    Math.abs(velocity) <= config.restSpeed
  );
}

/**
 * Pure, allocation-light step function for a single scalar spring.
 * Advances `(value, velocity)` toward `target` over `dtMs` using sub-stepped
 * semi-implicit Euler integration.
 */
export function stepSpring(
  state: Readonly<SpringState>,
  dtMs: number,
  configInput?: SpringConfigInput,
  options?: SpringStepOptions,
): SpringState {
  const config = resolveSpringConfig(configInput);
  const reducedMotion = options?.reducedMotion ?? isReducedMotionPreferred();

  if (reducedMotion || !Number.isFinite(state.value) || !Number.isFinite(state.target)) {
    const safeTarget = Number.isFinite(state.target) ? state.target : 0;
    return {
      value: safeTarget,
      velocity: 0,
      target: safeTarget,
      done: true,
    };
  }

  if (!Number.isFinite(dtMs) || dtMs <= 0) {
    const safeVelocity = Number.isFinite(state.velocity) ? state.velocity : 0;
    const atRest = isSpringAtRest(state.value, safeVelocity, state.target, config);
    return atRest
      ? { value: state.target, velocity: 0, target: state.target, done: true }
      : { value: state.value, velocity: safeVelocity, target: state.target, done: false };
  }

  const maxDeltaMs =
    typeof options?.maxDeltaMs === 'number' &&
    Number.isFinite(options.maxDeltaMs) &&
    options.maxDeltaMs > 0
      ? Math.min(options.maxDeltaMs, SPRING_MAX_CUSTOM_DELTA_MS)
      : SPRING_MAX_DELTA_MS;
  const maxSubstepMs =
    typeof options?.maxSubstepMs === 'number' &&
    Number.isFinite(options.maxSubstepMs) &&
    options.maxSubstepMs > 0
      ? Math.max(SPRING_MIN_SUBSTEP_MS, Math.min(options.maxSubstepMs, SPRING_MAX_SUBSTEP_MS))
      : SPRING_MAX_SUBSTEP_MS;

  const clampedDtMs = Math.min(dtMs, maxDeltaMs);
  const steps = Math.min(
    SPRING_MAX_SUBSTEPS_PER_TICK,
    Math.max(1, Math.ceil(clampedDtMs / maxSubstepMs)),
  );
  const stepSec = clampedDtMs / (steps * 1000);

  let value = state.value;
  let velocity = Number.isFinite(state.velocity) ? state.velocity : 0;
  const { stiffness, damping, mass } = config;
  const target = state.target;

  for (let i = 0; i < steps; i += 1) {
    const displacement = value - target;
    const springForce = -stiffness * displacement;
    const dampingForce = -damping * velocity;
    const acceleration = (springForce + dampingForce) / mass;
    // Semi-implicit (symplectic) Euler: update velocity first, then position.
    velocity += acceleration * stepSec;
    value += velocity * stepSec;
  }

  if (!Number.isFinite(value) || !Number.isFinite(velocity)) {
    return {
      value: target,
      velocity: 0,
      target,
      done: true,
    };
  }

  if (isSpringAtRest(value, velocity, target, config)) {
    return {
      value: target,
      velocity: 0,
      target,
      done: true,
    };
  }

  return {
    value,
    velocity,
    target,
    done: false,
  };
}

export interface SpringDriverOptions {
  /** Initial resting position. Defaults to `0`. */
  initialValue?: number;
  /** Spring preset name or partial physics overrides. Defaults to `'arc'`. */
  config?: SpringConfigInput;
  /** Override reduced-motion detection (defaults to live `prefers-reduced-motion`). */
  reducedMotion?: () => boolean;
  /** Invoked on each physics update (and snap) with current value and velocity. */
  onUpdate?: (value: number, velocity: number) => void;
  /** Invoked once when the spring settles at its target. */
  onRest?: (value: number) => void;
}

/**
 * Stateful, zero-allocation-per-frame interruptible spring driver.
 *
 * Calling `setTarget(next)` mid-flight preserves the exact current position and
 * velocity so rapid direction reversals feel continuous and physical.
 */
export class SpringDriver {
  private value: number;
  private velocity = 0;
  private target: number;
  private done = true;
  private config: SpringConfig;
  private readonly getReducedMotion: () => boolean;
  private onUpdate?: (value: number, velocity: number) => void;
  private onRest?: (value: number) => void;

  constructor(options: SpringDriverOptions = {}) {
    const initial = Number.isFinite(options.initialValue) ? (options.initialValue as number) : 0;
    this.value = initial;
    this.target = initial;
    this.config = resolveSpringConfig(options.config);
    this.getReducedMotion = options.reducedMotion ?? isReducedMotionPreferred;
    this.onUpdate = options.onUpdate;
    this.onRest = options.onRest;
  }

  getValue(): number {
    return this.value;
  }

  getVelocity(): number {
    return this.velocity;
  }

  getTarget(): number {
    return this.target;
  }

  isDone(): boolean {
    return this.done;
  }

  getConfig(): SpringConfig {
    return this.config;
  }

  setConfig(config: SpringConfigInput): void {
    this.config = resolveSpringConfig(config);
  }

  setCallbacks(callbacks: {
    onUpdate?: (value: number, velocity: number) => void;
    onRest?: (value: number) => void;
  }): void {
    this.onUpdate = callbacks.onUpdate;
    this.onRest = callbacks.onRest;
  }

  /**
   * Immediately teleports value and target with zero velocity (no animation).
   */
  snapTo(nextValue: number): void {
    const safeValue = Number.isFinite(nextValue) ? nextValue : 0;
    this.value = safeValue;
    this.target = safeValue;
    this.velocity = 0;
    this.done = true;
    this.onUpdate?.(this.value, 0);
  }

  /**
   * Interruptible retargeting: keeps current position and velocity intact,
   * optionally injecting an impulse velocity (units/sec) such as gesture flick velocity.
   * Returns `true` if animation work is needed (not yet at rest).
   */
  setTarget(nextTarget: number, options?: { velocity?: number; immediate?: boolean }): boolean {
    const safeTarget = Number.isFinite(nextTarget) ? nextTarget : 0;
    this.target = safeTarget;

    if (typeof options?.velocity === 'number' && Number.isFinite(options.velocity)) {
      this.velocity = options.velocity;
    }

    if (options?.immediate || this.getReducedMotion()) {
      this.value = safeTarget;
      this.velocity = 0;
      this.done = true;
      this.onUpdate?.(this.value, 0);
      this.onRest?.(this.value);
      return false;
    }

    if (isSpringAtRest(this.value, this.velocity, this.target, this.config)) {
      this.value = safeTarget;
      this.velocity = 0;
      this.done = true;
      this.onUpdate?.(this.value, 0);
      this.onRest?.(this.value);
      return false;
    }

    this.done = false;
    return true;
  }

  /**
   * Advances physics by `dtMs` milliseconds without allocating intermediate state.
   * Returns `true` while still moving, `false` once settled.
   */
  advance(dtMs: number): boolean {
    if (this.done) {
      return false;
    }

    if (this.getReducedMotion()) {
      this.value = this.target;
      this.velocity = 0;
      this.done = true;
      this.onUpdate?.(this.value, 0);
      this.onRest?.(this.value);
      return false;
    }

    if (!Number.isFinite(dtMs) || dtMs <= 0) {
      return true;
    }

    const clampedDtMs = Math.min(dtMs, SPRING_MAX_DELTA_MS);
    const steps = Math.max(1, Math.ceil(clampedDtMs / SPRING_MAX_SUBSTEP_MS));
    const stepSec = clampedDtMs / (steps * 1000);
    const { stiffness, damping, mass } = this.config;
    const target = this.target;

    let value = this.value;
    let velocity = this.velocity;

    for (let i = 0; i < steps; i += 1) {
      const acceleration = (-stiffness * (value - target) - damping * velocity) / mass;
      velocity += acceleration * stepSec;
      value += velocity * stepSec;
    }

    if (isSpringAtRest(value, velocity, target, this.config)) {
      this.value = target;
      this.velocity = 0;
      this.done = true;
      this.onUpdate?.(this.value, 0);
      this.onRest?.(this.value);
      return false;
    }

    this.value = value;
    this.velocity = velocity;
    this.done = false;
    this.onUpdate?.(this.value, this.velocity);
    return true;
  }
}
