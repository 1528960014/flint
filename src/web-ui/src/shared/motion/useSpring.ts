/**
 * Zero-re-render React hooks built on the Flint interruptible spring engine.
 *
 * All per-frame updates mutate DOM styles directly through refs inside a single
 * `requestAnimationFrame` loop that automatically tears itself down at rest or
 * when `document.hidden` becomes true (0% idle CPU, zero per-frame React renders).
 */

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { isReducedMotionPreferred } from '../utils/motionPreference';
import {
  SpringDriver,
  type SpringConfigInput,
} from './spring';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface SpringRafController {
  readonly isRunning: () => boolean;
  start: () => void;
  stop: () => void;
  dispose: () => void;
}

/**
 * Creates a self-stopping, visibility-aware `requestAnimationFrame` driver.
 * Automatically pauses when `document.hidden` is true and stops completely
 * as soon as `onTick` returns `false`.
 */
export function createVisibilityAwareRafLoop(
  onTick: (dtMs: number) => boolean,
  options?: {
    onResumeFromHidden?: () => boolean;
  },
): SpringRafController {
  let rafId: number | null = null;
  let lastTimestamp: number | null = null;
  let disposed = false;
  let pausedForVisibility = false;

  const cancelFrame = (): void => {
    if (rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
    }
    lastTimestamp = null;
  };

  const step = (timestamp: number): void => {
    rafId = null;
    if (disposed) {
      return;
    }
    if (typeof document !== 'undefined' && document.hidden) {
      pausedForVisibility = true;
      lastTimestamp = null;
      return;
    }

    const dtMs = lastTimestamp === null ? 16 : Math.max(0, timestamp - lastTimestamp);
    lastTimestamp = timestamp;

    const shouldContinue = onTick(dtMs);
    if (!disposed && shouldContinue) {
      rafId = requestAnimationFrame(step);
    } else {
      lastTimestamp = null;
    }
  };

  const start = (): void => {
    if (disposed) {
      return;
    }
    if (typeof document !== 'undefined' && document.hidden) {
      pausedForVisibility = true;
      return;
    }
    if (rafId !== null) {
      return;
    }
    if (typeof requestAnimationFrame !== 'function') {
      return;
    }
    lastTimestamp = null;
    rafId = requestAnimationFrame(step);
  };

  const stop = (): void => {
    pausedForVisibility = false;
    cancelFrame();
  };

  const handleVisibilityChange = (): void => {
    if (disposed || typeof document === 'undefined') {
      return;
    }
    if (document.hidden) {
      if (rafId !== null) {
        pausedForVisibility = true;
        cancelFrame();
      }
      return;
    }
    if (pausedForVisibility) {
      pausedForVisibility = false;
      const shouldRestart = options?.onResumeFromHidden ? options.onResumeFromHidden() : true;
      if (shouldRestart) {
        start();
      }
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    pausedForVisibility = false;
    cancelFrame();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };

  return {
    isRunning: () => rafId !== null,
    start,
    stop,
    dispose,
  };
}

export interface UseSpringValueOptions {
  /** Spring preset name or custom parameters. Defaults to `'arc'`. */
  config?: SpringConfigInput;
  /** Skip animation and snap directly to target. */
  immediate?: boolean;
  /**
   * Direct DOM side-effect callback invoked on every physics frame and on mount.
   * Mutate `el.style.transform` here to stay at 0 React re-renders per frame.
   */
  onUpdate: (value: number, velocity: number) => void;
  /** Optional callback fired once when the spring comes to rest. */
  onRest?: (value: number) => void;
}

export interface SpringValueHandle {
  /** Current instantaneous value (read without triggering re-render). */
  getValue: () => number;
  /** Current instantaneous velocity in units/sec. */
  getVelocity: () => number;
  /** Retargets the spring imperatively while preserving velocity. */
  setTarget: (nextTarget: number, options?: { velocity?: number; immediate?: boolean }) => void;
  /** Teleports the spring immediately without animation. */
  snapTo: (nextValue: number) => void;
  /** Cancels any active animation frame. */
  stop: () => void;
}

/**
 * Drives a single scalar spring value via a ref-backed rAF loop with zero React
 * re-renders per frame. Retargeting mid-flight inherits current velocity seamlessly.
 */
export function useSpringValue(
  target: number,
  options: UseSpringValueOptions,
): SpringValueHandle {
  const onUpdateRef = useRef(options.onUpdate);
  const onRestRef = useRef(options.onRest);
  onUpdateRef.current = options.onUpdate;
  onRestRef.current = options.onRest;

  const driverRef = useRef<SpringDriver | null>(null);
  if (driverRef.current === null) {
    driverRef.current = new SpringDriver({
      initialValue: target,
      config: options.config,
      onUpdate: (value, velocity) => onUpdateRef.current(value, velocity),
      onRest: (value) => onRestRef.current?.(value),
    });
  }

  const loopRef = useRef<SpringRafController | null>(null);
  const skipInitialTargetEffectRef = useRef(true);

  // Sync physics config when preset/parameters change.
  const configInput = options.config;
  const configKey =
    typeof configInput === 'string' || configInput === undefined
      ? (configInput ?? 'arc')
      : `${configInput.stiffness ?? ''}:${configInput.damping ?? ''}:${configInput.mass ?? ''}:${configInput.restDelta ?? ''}:${configInput.restSpeed ?? ''}`;

  useEffect(() => {
    driverRef.current?.setConfig(configInput ?? 'arc');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configKey]);

  // Mount lifecycle: create visibility-aware loop, emit initial frame once, tear down cleanly.
  useIsomorphicLayoutEffect(() => {
    const driver = driverRef.current!;
    const loop = createVisibilityAwareRafLoop(
      (dtMs) => driver.advance(dtMs),
      {
        onResumeFromHidden: () => !driver.isDone(),
      },
    );
    loopRef.current = loop;
    skipInitialTargetEffectRef.current = true;
    onUpdateRef.current(driver.getValue(), 0);

    return () => {
      skipInitialTargetEffectRef.current = true;
      loop.dispose();
      loopRef.current = null;
    };
  }, []);

  // React to subsequent declarative target updates without duplicating mount callbacks.
  useIsomorphicLayoutEffect(() => {
    if (skipInitialTargetEffectRef.current) {
      skipInitialTargetEffectRef.current = false;
      return;
    }

    const driver = driverRef.current!;
    const loop = loopRef.current;
    const immediate = Boolean(options.immediate) || isReducedMotionPreferred();
    const needsAnimation = driver.setTarget(target, { immediate });
    if (needsAnimation) {
      loop?.start();
    } else {
      loop?.stop();
    }
  }, [target, options.immediate]);

  const handleRef = useRef<SpringValueHandle | null>(null);
  if (handleRef.current === null) {
    handleRef.current = {
      getValue: () => driverRef.current?.getValue() ?? 0,
      getVelocity: () => driverRef.current?.getVelocity() ?? 0,
      setTarget: (nextTarget, opts) => {
        const driver = driverRef.current;
        const loop = loopRef.current;
        if (!driver) return;
        const needsAnimation = driver.setTarget(nextTarget, opts);
        if (needsAnimation) {
          loop?.start();
        } else {
          loop?.stop();
        }
      },
      snapTo: (nextValue) => {
        loopRef.current?.stop();
        driverRef.current?.snapTo(nextValue);
      },
      stop: () => {
        loopRef.current?.stop();
      },
    };
  }

  return handleRef.current;
}

export interface SpringIndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UseSpringIndicatorOptions {
  /** Spring preset or custom physics config. Defaults to `'snappy'`. */
  config?: SpringConfigInput;
  /** Active axis for indicator sizing. Defaults to `'horizontal'`. */
  axis?: 'horizontal' | 'vertical' | 'both';
  /** Skip animation and snap directly to target rect. */
  immediate?: boolean;
  /** Optional custom transform writer (defaults to GPU-composited `translate3d` + `scale`). */
  applyTransform?: (el: HTMLElement, rect: SpringIndicatorRect) => void;
}

export interface SpringIndicatorHandle {
  /** Imperatively snaps the indicator to a rect without animation. */
  snapTo: (rect: SpringIndicatorRect) => void;
  /** Imperatively animates the indicator to a new rect while inheriting velocity. */
  moveTo: (rect: SpringIndicatorRect, options?: { immediate?: boolean }) => void;
  /** Stops any active rAF loop immediately. */
  stop: () => void;
}

function defaultApplyIndicatorTransform(
  el: HTMLElement,
  rect: SpringIndicatorRect,
  axis: 'horizontal' | 'vertical' | 'both',
): void {
  const x = Math.round(rect.x * 100) / 100;
  const y = Math.round(rect.y * 100) / 100;
  const w = Math.max(0, Math.round(rect.width * 100) / 100);
  const h = Math.max(0, Math.round(rect.height * 100) / 100);

  // Use GPU-composited transform (translate3d) for position and optional unit-scale
  // when indicator has a 1px base, or transform translate3d + inline size fallback.
  // To stay 100% layout-free per frame, scaleX/scaleY is applied relative to
  // `data-flint-spring-unit="1"` elements; otherwise translate3d alone moves the pill
  // while width/height are kept in sync cleanly.
  if (el.dataset.flintSpringUnit === '1') {
    const sx = axis === 'vertical' ? 1 : w;
    const sy = axis === 'horizontal' ? 1 : h;
    el.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${sx}, ${sy})`;
    return;
  }

  el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  if (axis === 'horizontal' || axis === 'both') {
    el.style.width = `${w}px`;
  }
  if (axis === 'vertical' || axis === 'both') {
    el.style.height = `${h}px`;
  }
}

/**
 * Drives a sliding selection indicator / segmented-control pill / tab underline
 * by writing directly to `indicatorRef.current.style.transform` on each rAF
 * tick (0 React re-renders per frame, 0% idle CPU when settled or hidden).
 */
export function useSpringIndicator<T extends HTMLElement = HTMLDivElement>(
  indicatorRef: RefObject<T | null>,
  targetRect: SpringIndicatorRect | null,
  options: UseSpringIndicatorOptions = {},
): SpringIndicatorHandle {
  const axis = options.axis ?? 'horizontal';
  const applyTransformRef = useRef(options.applyTransform);
  applyTransformRef.current = options.applyTransform;
  const axisRef = useRef(axis);
  axisRef.current = axis;

  const driversRef = useRef<{
    x: SpringDriver;
    y: SpringDriver;
    width: SpringDriver;
    height: SpringDriver;
  } | null>(null);

  if (driversRef.current === null) {
    const config = options.config ?? 'snappy';
    const initial = targetRect ?? { x: 0, y: 0, width: 0, height: 0 };
    driversRef.current = {
      x: new SpringDriver({ initialValue: initial.x, config }),
      y: new SpringDriver({ initialValue: initial.y, config }),
      width: new SpringDriver({ initialValue: initial.width, config }),
      height: new SpringDriver({ initialValue: initial.height, config }),
    };
  }

  const loopRef = useRef<SpringRafController | null>(null);
  const initializedRectRef = useRef(targetRect !== null);

  const writeCurrentToDom = (): void => {
    const el = indicatorRef.current;
    const drivers = driversRef.current;
    if (!el || !drivers) return;
    const rect: SpringIndicatorRect = {
      x: drivers.x.getValue(),
      y: drivers.y.getValue(),
      width: drivers.width.getValue(),
      height: drivers.height.getValue(),
    };
    if (applyTransformRef.current) {
      applyTransformRef.current(el, rect);
    } else {
      defaultApplyIndicatorTransform(el, rect, axisRef.current);
    }
  };

  const writeCurrentRef = useRef(writeCurrentToDom);
  writeCurrentRef.current = writeCurrentToDom;

  const configInput = options.config ?? 'snappy';
  const configKey =
    typeof configInput === 'string'
      ? configInput
      : `${configInput.stiffness ?? ''}:${configInput.damping ?? ''}:${configInput.mass ?? ''}:${configInput.restDelta ?? ''}:${configInput.restSpeed ?? ''}`;

  useEffect(() => {
    const drivers = driversRef.current;
    if (!drivers) return;
    drivers.x.setConfig(configInput);
    drivers.y.setConfig(configInput);
    drivers.width.setConfig(configInput);
    drivers.height.setConfig(configInput);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configKey]);

  useIsomorphicLayoutEffect(() => {
    const drivers = driversRef.current!;
    const loop = createVisibilityAwareRafLoop(
      (dtMs) => {
        const runningX = drivers.x.advance(dtMs);
        const runningY = drivers.y.advance(dtMs);
        const runningW = drivers.width.advance(dtMs);
        const runningH = drivers.height.advance(dtMs);
        writeCurrentRef.current();
        return runningX || runningY || runningW || runningH;
      },
      {
        onResumeFromHidden: () =>
          !drivers.x.isDone() ||
          !drivers.y.isDone() ||
          !drivers.width.isDone() ||
          !drivers.height.isDone(),
      },
    );
    loopRef.current = loop;
    if (initializedRectRef.current) {
      writeCurrentRef.current();
    }

    return () => {
      loop.dispose();
      loopRef.current = null;
    };
  }, []);

  const rectX = targetRect?.x ?? null;
  const rectY = targetRect?.y ?? null;
  const rectW = targetRect?.width ?? null;
  const rectH = targetRect?.height ?? null;

  useIsomorphicLayoutEffect(() => {
    const drivers = driversRef.current!;
    const loop = loopRef.current;
    if (rectX === null || rectY === null || rectW === null || rectH === null) {
      loop?.stop();
      return;
    }

    // First valid measurement snaps in place so indicators never fly in from (0,0).
    if (!initializedRectRef.current) {
      initializedRectRef.current = true;
      drivers.x.snapTo(rectX);
      drivers.y.snapTo(rectY);
      drivers.width.snapTo(rectW);
      drivers.height.snapTo(rectH);
      writeCurrentRef.current();
      loop?.stop();
      return;
    }

    const immediate = Boolean(options.immediate) || isReducedMotionPreferred();
    const a = drivers.x.setTarget(rectX, { immediate });
    const b = drivers.y.setTarget(rectY, { immediate });
    const c = drivers.width.setTarget(rectW, { immediate });
    const d = drivers.height.setTarget(rectH, { immediate });

    if (a || b || c || d) {
      loop?.start();
    } else {
      writeCurrentRef.current();
      loop?.stop();
    }
  }, [rectX, rectY, rectW, rectH, options.immediate]);

  const handleRef = useRef<SpringIndicatorHandle | null>(null);
  if (handleRef.current === null) {
    handleRef.current = {
      snapTo: (rect) => {
        const drivers = driversRef.current;
        if (!drivers) return;
        initializedRectRef.current = true;
        loopRef.current?.stop();
        drivers.x.snapTo(rect.x);
        drivers.y.snapTo(rect.y);
        drivers.width.snapTo(rect.width);
        drivers.height.snapTo(rect.height);
        writeCurrentRef.current();
      },
      moveTo: (rect, opts) => {
        const drivers = driversRef.current;
        const loop = loopRef.current;
        if (!drivers) return;
        initializedRectRef.current = true;
        const immediate = Boolean(opts?.immediate) || isReducedMotionPreferred();
        const a = drivers.x.setTarget(rect.x, { immediate });
        const b = drivers.y.setTarget(rect.y, { immediate });
        const c = drivers.width.setTarget(rect.width, { immediate });
        const d = drivers.height.setTarget(rect.height, { immediate });
        if (a || b || c || d) {
          loop?.start();
        } else {
          writeCurrentRef.current();
          loop?.stop();
        }
      },
      stop: () => {
        loopRef.current?.stop();
      },
    };
  }

  return handleRef.current;
}
