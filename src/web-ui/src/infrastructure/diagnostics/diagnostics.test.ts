// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  diagnostics,
  recordHistogramSample,
  recordStoreWrite,
  registerLifetimeRule,
  startSpan,
  trackLifetime,
  withSpan,
  withSpanAsync,
} from './diagnostics';

describe('unified diagnostics runtime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    diagnostics.resetForTests();
  });

  afterEach(() => {
    diagnostics.resetForTests();
    vi.useRealTimers();
  });

  it('propagates traceId and parentSpanId across nested sync spans and records histograms', () => {
    const result = withSpan('input', 'submit', (root) => {
      root.setTag('sessionId', 's1');
      return withSpan('store', 'appendMessage', (child) => {
        expect(child.context.traceId).toBe(root.context.traceId);
        expect(child.context.parentSpanId).toBe(root.context.spanId);
        return 42;
      });
    });

    expect(result).toBe(42);
    const snapshot = diagnostics.getSnapshot();
    expect(snapshot.recentActions).toHaveLength(2);
    expect(snapshot.recentActions[0]?.name).toBe('submit');
    expect(snapshot.recentActions[1]?.parentSpanId).toBe(snapshot.recentActions[0]?.spanId);
    expect(diagnostics.getHistogramSummary('input.submit')?.count).toBe(1);
    expect(diagnostics.getHistogramSummary('store.appendMessage')?.count).toBe(1);
  });

  it('keeps concurrent async spans isolated without parent clobbering', async () => {
    let resolveA!: () => void;
    let resolveB!: () => void;
    const gateA = new Promise<void>((r) => {
      resolveA = r;
    });
    const gateB = new Promise<void>((r) => {
      resolveB = r;
    });

    const pA = withSpanAsync('stream', 'branchA', async (spanA) => {
      await gateA;
      return withSpanAsync(
        'stream',
        'childA',
        async (childA) => ({
          rootTrace: spanA.context.traceId,
          childTrace: childA.context.traceId,
          parentId: childA.context.parentSpanId,
          expectedParentId: spanA.context.spanId,
        }),
        { parentContext: spanA.context },
      );
    });

    const pB = withSpanAsync('stream', 'branchB', async (spanB) => {
      await gateB;
      return withSpanAsync(
        'stream',
        'childB',
        async (childB) => ({
          rootTrace: spanB.context.traceId,
          childTrace: childB.context.traceId,
          parentId: childB.context.parentSpanId,
          expectedParentId: spanB.context.spanId,
        }),
        { parentContext: spanB.context },
      );
    });

    resolveB();
    resolveA();
    const [resA, resB] = await Promise.all([pA, pB]);

    expect(resA.childTrace).toBe(resA.rootTrace);
    expect(resA.parentId).toBe(resA.expectedParentId);
    expect(resB.childTrace).toBe(resB.rootTrace);
    expect(resB.parentId).toBe(resB.expectedParentId);
    expect(resA.rootTrace).not.toBe(resB.rootTrace);
  });

  it('captures thrown errors in spans and marks status as error', () => {
    expect(() =>
      withSpan('flowChat', 'boom', () => {
        throw new Error('simulated failure');
      }),
    ).toThrow('simulated failure');

    const latest = diagnostics.getSnapshot().recentActions[0];
    expect(latest?.status).toBe('error');
    expect(latest?.detail).toContain('simulated failure');
  });

  it('computes P50/P95/P99 percentiles rather than averages in ring histograms', () => {
    for (let i = 1; i <= 100; i += 1) {
      recordHistogramSample('scroll.frameMs', i);
    }

    const summary = diagnostics.getHistogramSummary('scroll.frameMs');
    expect(summary).toEqual({
      metric: 'scroll.frameMs',
      count: 100,
      min: 1,
      p50: 50,
      p95: 95,
      p99: 99,
      max: 100,
    });
  });

  it('fires layout-cycle sentinel once per frame when store writes exceed threshold', () => {
    diagnostics.setLayoutCycleThreshold(4);
    expect(recordStoreWrite('FlowChatStore')).toBe(false);
    expect(recordStoreWrite('FlowChatStore')).toBe(false);
    expect(recordStoreWrite('FlowChatStore')).toBe(false);
    expect(recordStoreWrite('FlowChatStore', 'loop')).toBe(true);
    // Additional writes in the same frame do not spam duplicate warnings
    expect(recordStoreWrite('FlowChatStore')).toBe(false);

    expect(diagnostics.getSnapshot().layoutCycleWarnings).toBe(1);

    // Next frame resets the counter
    vi.advanceTimersByTime(20);
    expect(recordStoreWrite('FlowChatStore')).toBe(false);
  });

  it('detects leaked lifetimes against registered LifetimeRules', () => {
    const onLeak = vi.fn();
    registerLifetimeRule({
      id: 'rule-session-popover',
      kind: 'popover',
      maxAgeMs: 500,
      onLeak,
    });

    const releaseOk = trackLifetime('popover', 'p1', 'quick');
    const releaseLeaked = trackLifetime('popover', 'p2', 'stuck');
    releaseOk();

    const start = performance.now();
    const leaks = diagnostics.checkLifetimeLeaks(start + 600);
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.instanceId).toBe('p2');
    expect(onLeak).toHaveBeenCalledTimes(1);

    // Same leak is not double-reported
    expect(diagnostics.checkLifetimeLeaks(start + 1200)).toHaveLength(0);
    releaseLeaked();
  });

  it('tracks memory pressure dwell-time ratios and transitions', () => {
    const t0 = 1000;
    diagnostics.recordMemoryPressureLevel('none', t0);
    diagnostics.recordMemoryPressureLevel('moderate', t0 + 500);
    diagnostics.recordMemoryPressureLevel('critical', t0 + 800);
    const report = diagnostics.getMemoryPressureReport(t0 + 1000);

    expect(report.currentLevel).toBe('critical');
    expect(report.durationsMs.moderate).toBe(300);
    expect(report.durationsMs.critical).toBe(200);
    expect(report.transitions['none->moderate']).toBe(1);
    expect(report.transitions['moderate->critical']).toBe(1);
  });

  it('supports manual startSpan handles safely across repeated end calls', () => {
    const span = startSpan('perf', 'manualOp', { traceId: 'tr_custom' });
    const first = span.end('done');
    span.end('ignored');
    expect(first.traceId).toBe('tr_custom');
    expect(diagnostics.getHistogramSummary('perf.manualOp')?.count).toBe(1);
  });
});
