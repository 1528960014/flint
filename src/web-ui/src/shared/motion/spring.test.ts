// @vitest-environment jsdom

import React, { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FLINT_SPRINGS,
  SpringDriver,
  createVisibilityAwareRafLoop,
  resolveSpringConfig,
  stepSpring,
  useSpringIndicator,
  useSpringValue,
  type SpringIndicatorRect,
  type SpringState,
} from './index';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function simulateFixedHz(
  hz: number,
  totalMs: number,
  preset: keyof typeof FLINT_SPRINGS = 'arc',
): SpringState {
  const dtMs = 1000 / hz;
  let state: SpringState = { value: 0, velocity: 0, target: 100, done: false };
  let elapsed = 0;
  while (elapsed < totalMs && !state.done) {
    const step = Math.min(dtMs, totalMs - elapsed);
    state = stepSpring(state, step, preset, { reducedMotion: false });
    elapsed += step;
  }
  return state;
}

describe('spring physics solver', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('converges consistently across 60Hz, 120Hz, 165Hz, and 240Hz without divergence', () => {
    for (const preset of ['snappy', 'arc', 'gentle', 'sheet'] as const) {
      // Mid-flight trajectory consistency at 120ms across refresh rates.
      const mid60 = simulateFixedHz(60, 120, preset);
      const mid120 = simulateFixedHz(120, 120, preset);
      const mid165 = simulateFixedHz(165, 120, preset);
      const mid240 = simulateFixedHz(240, 120, preset);

      expect(Math.abs(mid60.value - mid165.value)).toBeLessThan(0.8);
      expect(Math.abs(mid120.value - mid165.value)).toBeLessThan(0.6);
      expect(Math.abs(mid165.value - mid240.value)).toBeLessThan(0.6);

      // Full settle consistency by 1500ms.
      const final60 = simulateFixedHz(60, 1500, preset);
      const final165 = simulateFixedHz(165, 1500, preset);
      expect(final60.done).toBe(true);
      expect(final165.done).toBe(true);
      expect(final60.value).toBe(100);
      expect(final165.value).toBe(100);
      expect(final60.velocity).toBe(0);
      expect(final165.velocity).toBe(0);
    }
  });

  it('preserves continuous velocity when retargeted mid-flight (interruptible reversal)', () => {
    const driver = new SpringDriver({
      initialValue: 0,
      config: 'arc',
      reducedMotion: () => false,
    });

    expect(driver.setTarget(200)).toBe(true);
    // Advance 60ms so the spring builds positive velocity toward 200.
    for (let i = 0; i < 10; i += 1) {
      driver.advance(6);
    }

    const posBeforeReverse = driver.getValue();
    const velBeforeReverse = driver.getVelocity();
    expect(posBeforeReverse).toBeGreaterThan(20);
    expect(velBeforeReverse).toBeGreaterThan(200);

    // Reverse target back to 0 mid-flight: position & velocity must remain continuous.
    expect(driver.setTarget(0)).toBe(true);
    expect(driver.getValue()).toBe(posBeforeReverse);
    expect(driver.getVelocity()).toBe(velBeforeReverse);

    // First small tick carries forward momentum briefly before decelerating and reversing.
    driver.advance(6);
    expect(driver.getValue()).toBeGreaterThan(posBeforeReverse);
    expect(driver.getVelocity()).toBeLessThan(velBeforeReverse);

    // Eventually settles cleanly at 0.
    let steps = 0;
    while (!driver.isDone() && steps < 400) {
      driver.advance(6);
      steps += 1;
    }
    expect(driver.isDone()).toBe(true);
    expect(driver.getValue()).toBe(0);
    expect(driver.getVelocity()).toBe(0);
  });

  it('automatically stops once within restDelta and restSpeed and fires onRest once', () => {
    const updates: number[] = [];
    const rests: number[] = [];
    const driver = new SpringDriver({
      initialValue: 0,
      config: { stiffness: 520, damping: 38, restDelta: 0.05, restSpeed: 0.5 },
      reducedMotion: () => false,
      onUpdate: (value) => updates.push(value),
      onRest: (value) => rests.push(value),
    });

    driver.setTarget(50);
    let ticks = 0;
    while (driver.advance(1000 / 165) && ticks < 500) {
      ticks += 1;
    }

    expect(driver.isDone()).toBe(true);
    expect(driver.getValue()).toBe(50);
    expect(driver.getVelocity()).toBe(0);
    expect(rests).toEqual([50]);
    expect(updates[updates.length - 1]).toBe(50);

    // Subsequent advance calls are no-ops and do not re-emit callbacks.
    const countBefore = updates.length;
    expect(driver.advance(6)).toBe(false);
    expect(updates.length).toBe(countBefore);
    expect(rests.length).toBe(1);
  });

  it('snaps immediately to target when prefers-reduced-motion is enabled', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));

    const stepResult = stepSpring(
      { value: 0, velocity: 400, target: 120, done: false },
      6,
      'arc',
    );
    expect(stepResult).toEqual({ value: 120, velocity: 0, target: 120, done: true });

    const updates: number[] = [];
    const rests: number[] = [];
    const driver = new SpringDriver({
      initialValue: 10,
      config: 'arc',
      onUpdate: (v) => updates.push(v),
      onRest: (v) => rests.push(v),
    });

    expect(driver.setTarget(90)).toBe(false);
    expect(driver.isDone()).toBe(true);
    expect(driver.getValue()).toBe(90);
    expect(driver.getVelocity()).toBe(0);
    expect(updates).toEqual([90]);
    expect(rests).toEqual([90]);
  });

  it('resolves invalid partial configs back to safe positive defaults', () => {
    const cfg = resolveSpringConfig({
      stiffness: -10,
      damping: Number.NaN,
      mass: 0,
      restDelta: -1,
      restSpeed: 0,
    });
    expect(cfg).toEqual(FLINT_SPRINGS.arc);
  });

  it('clamps non-finite, zero, or extreme custom maxDeltaMs and maxSubstepMs safely without hanging or NaN', () => {
    const initial: SpringState = { value: 0, velocity: 0, target: 100, done: false };

    const cases: Array<Parameters<typeof stepSpring>[3]> = [
      { reducedMotion: false, maxDeltaMs: Number.POSITIVE_INFINITY, maxSubstepMs: 1e-12 },
      { reducedMotion: false, maxDeltaMs: Number.NaN, maxSubstepMs: Number.NaN },
      { reducedMotion: false, maxDeltaMs: -50, maxSubstepMs: -1 },
      { reducedMotion: false, maxDeltaMs: 0, maxSubstepMs: 0 },
      { reducedMotion: false, maxDeltaMs: 1e9, maxSubstepMs: Number.MIN_VALUE },
    ];

    for (const opts of cases) {
      const next = stepSpring(initial, 10_000, 'arc', opts);
      expect(Number.isFinite(next.value)).toBe(true);
      expect(Number.isFinite(next.velocity)).toBe(true);
      expect(next.target).toBe(100);
    }

    // Non-finite velocity on a non-positive dtMs tick must also sanitize cleanly.
    const zeroDt = stepSpring(
      { value: 50, velocity: Number.NaN, target: 100, done: false },
      0,
      'arc',
      { reducedMotion: false },
    );
    expect(zeroDt).toEqual({ value: 50, velocity: 0, target: 100, done: false });
  });
});

describe('visibility-aware rAF loop and React hooks', () => {
  let host: HTMLDivElement;
  let root: Root;
  let rafQueue: Map<number, FrameRequestCallback>;
  let nextRafId: number;
  let cancelledRafIds: number[];
  let nowMs: number;
  let hiddenFlag: boolean;

  const flushFrame = (dtMs = 6): void => {
    nowMs += dtMs;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(nowMs);
    }
  };

  beforeEach(() => {
    rafQueue = new Map();
    nextRafId = 1;
    cancelledRafIds = [];
    nowMs = 1000;
    hiddenFlag = false;

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hiddenFlag,
    });

    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledRafIds.push(id);
      rafQueue.delete(id);
    });

    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('pauses rAF when document.hidden becomes true, resumes on visible, and cleans up on dispose', () => {
    let ticks = 0;
    const loop = createVisibilityAwareRafLoop(() => {
      ticks += 1;
      return ticks < 5;
    });

    loop.start();
    expect(loop.isRunning()).toBe(true);
    expect(rafQueue.size).toBe(1);

    flushFrame(6);
    expect(ticks).toBe(1);
    expect(loop.isRunning()).toBe(true);

    // Hide document -> active rAF must be cancelled immediately (0% idle CPU).
    hiddenFlag = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(loop.isRunning()).toBe(false);
    expect(rafQueue.size).toBe(0);
    expect(cancelledRafIds.length).toBeGreaterThanOrEqual(1);

    // Becoming visible again resumes the loop.
    hiddenFlag = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(loop.isRunning()).toBe(true);
    expect(rafQueue.size).toBe(1);

    // Run until natural rest (ticks === 5 -> returns false) -> loop self-stops.
    for (let i = 0; i < 6; i += 1) {
      flushFrame(6);
    }
    expect(ticks).toBe(5);
    expect(loop.isRunning()).toBe(false);
    expect(rafQueue.size).toBe(0);

    // Disposing removes listeners so subsequent visibility toggles do not restart.
    loop.dispose();
    hiddenFlag = true;
    document.dispatchEvent(new Event('visibilitychange'));
    hiddenFlag = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(rafQueue.size).toBe(0);
  });

  it('useSpringValue updates DOM transform with zero React re-renders per frame and cancels rAF on unmount', () => {
    let renderCount = 0;
    let element: HTMLDivElement | null = null;
    const updateCalls: Array<[number, number]> = [];
    const restCalls: number[] = [];

    function Box({ target }: { target: number }) {
      renderCount += 1;
      const boxRef = useRef<HTMLDivElement | null>(null);
      useSpringValue(target, {
        config: 'snappy',
        onUpdate: (value, velocity) => {
          updateCalls.push([value, velocity]);
          if (boxRef.current) {
            boxRef.current.style.transform = `translate3d(${value.toFixed(2)}px, 0, 0)`;
          }
        },
        onRest: (value) => {
          restCalls.push(value);
        },
      });
      return React.createElement('div', {
        ref: (node: HTMLDivElement | null) => {
          boxRef.current = node;
          element = node;
        },
      });
    }

    act(() => root.render(React.createElement(Box, { target: 0 })));
    expect(renderCount).toBe(1);
    expect(element!.style.transform).toBe('translate3d(0.00px, 0, 0)');
    expect(rafQueue.size).toBe(0);
    // Mount must emit initial frame exactly once and must not spuriously fire onRest.
    expect(updateCalls).toEqual([[0, 0]]);
    expect(restCalls).toEqual([]);

    act(() => root.render(React.createElement(Box, { target: 120 })));
    expect(renderCount).toBe(2);
    expect(rafQueue.size).toBe(1);
    expect(restCalls).toEqual([]);

    // Step 20 high-refresh frames (6ms each) -> DOM moves, React never re-renders.
    for (let i = 0; i < 20; i += 1) {
      flushFrame(6);
    }
    expect(renderCount).toBe(2);
    expect(element!.style.transform).not.toBe('translate3d(0.00px, 0, 0)');

    // Unmount mid-flight cancels pending rAF with zero leaks.
    expect(rafQueue.size).toBe(1);
    act(() => root.unmount());
    expect(rafQueue.size).toBe(0);
    expect(cancelledRafIds.length).toBeGreaterThanOrEqual(1);
  });

  it('useSpringIndicator glides indicator transform across tabs and settles with zero lingering rAF', () => {
    let renderCount = 0;
    let pillEl: HTMLDivElement | null = null;

    function Tabs({ rect }: { rect: SpringIndicatorRect }) {
      renderCount += 1;
      const pillRef = useRef<HTMLDivElement | null>(null);
      useSpringIndicator(pillRef, rect, { config: 'snappy', axis: 'horizontal' });
      return React.createElement('div', {
        ref: (node: HTMLDivElement | null) => {
          pillRef.current = node;
          pillEl = node;
        },
      });
    }

    act(() =>
      root.render(React.createElement(Tabs, { rect: { x: 0, y: 0, width: 80, height: 32 } })),
    );
    expect(renderCount).toBe(1);
    expect(pillEl!.style.transform).toBe('translate3d(0px, 0px, 0)');
    expect(pillEl!.style.width).toBe('80px');
    expect(rafQueue.size).toBe(0);

    // Move indicator to second tab.
    act(() =>
      root.render(React.createElement(Tabs, { rect: { x: 96, y: 0, width: 120, height: 32 } })),
    );
    expect(renderCount).toBe(2);
    expect(rafQueue.size).toBe(1);

    // Advance until settled at 165Hz (~6ms per tick).
    for (let i = 0; i < 300 && rafQueue.size > 0; i += 1) {
      flushFrame(6);
    }
    expect(renderCount).toBe(2);
    expect(rafQueue.size).toBe(0);
    expect(pillEl!.style.transform).toBe('translate3d(96px, 0px, 0)');
    expect(pillEl!.style.width).toBe('120px');
  });
});
