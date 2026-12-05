// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getFlowChatRenderingPolicy,
  resetFlowChatRenderingPolicy,
  StreamScheduler,
  updateFlowChatRenderingPolicy,
  type StreamDeltaBatch,
} from './streamScheduler';
import { EventBatcher } from './EventBatcher';
import { diagnostics } from '@/infrastructure/diagnostics';

describe('StreamScheduler & named rendering policy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetFlowChatRenderingPolicy();
    diagnostics.resetForTests();
  });

  afterEach(() => {
    resetFlowChatRenderingPolicy();
    diagnostics.resetForTests();
    vi.useRealTimers();
  });

  it('flushes immediately when streamAfterEveryNTokens threshold is reached', () => {
    const batches: StreamDeltaBatch[] = [];
    const scheduler = new StreamScheduler({
      tokenThreshold: 3,
      maxDelayMs: 50,
      onFlushBatch: (b) => batches.push(b),
    });

    scheduler.enqueue('s1', 't1', 'text', 'a');
    scheduler.enqueue('s1', 't1', 'text', 'b');
    expect(batches).toHaveLength(0);

    scheduler.enqueue('s1', 't1', 'text', 'c');
    expect(batches).toHaveLength(1);
    expect(batches[0]?.textDelta).toBe('abc');
    expect(batches[0]?.chunkCount).toBe(3);
    expect(diagnostics.getHistogramSummary('stream.scheduler.flushMs')?.count).toBe(1);
    scheduler.dispose();
  });

  it('flushes on maxDelayMs deadline when below token threshold', () => {
    const batches: StreamDeltaBatch[] = [];
    const scheduler = new StreamScheduler({
      tokenThreshold: 10,
      maxDelayMs: 32,
      onFlushBatch: (b) => batches.push(b),
    });

    scheduler.enqueue('s1', 't1', 'thinking', 'step1 ');
    scheduler.enqueue('s1', 't1', 'text', 'hello');
    expect(batches).toHaveLength(0);

    vi.advanceTimersByTime(32);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.thinkingDelta).toBe('step1 ');
    expect(batches[0]?.textDelta).toBe('hello');
    scheduler.dispose();
  });

  it('isolates cancelSession and flushSession per session', () => {
    const batches: StreamDeltaBatch[] = [];
    const scheduler = new StreamScheduler({
      tokenThreshold: 10,
      maxDelayMs: 50,
      onFlushBatch: (b) => batches.push(b),
    });

    scheduler.enqueue('s1', 't1', 'text', 'keep');
    scheduler.enqueue('s2', 't2', 'text', 'drop');
    expect(scheduler.cancelSession('s2')).toBe(1);
    expect(scheduler.flushSession('s1')).toBe(1);

    expect(batches).toHaveLength(1);
    expect(batches[0]?.sessionId).toBe('s1');
    expect(batches[0]?.textDelta).toBe('keep');
    scheduler.dispose();
  });

  it('supports runtime policy updates and integrates flushAfterCount into EventBatcher', () => {
    updateFlowChatRenderingPolicy({ streamAfterEveryNTokens: 2 });
    expect(getFlowChatRenderingPolicy().streamAfterEveryNTokens).toBe(2);

    const flushed: Array<{ key: string; payload: string }> = [];
    const batcher = new EventBatcher({
      onFlush: (events) => flushed.push(...events),
    });

    batcher.add('k1', 'x', 'accumulate', (a, b) => a + b, { maxLatencyMs: 32, flushAfterCount: true });
    expect(flushed).toHaveLength(0);

    batcher.add('k1', 'y', 'accumulate', (a, b) => a + b, { maxLatencyMs: 32, flushAfterCount: true });
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.payload).toBe('xy');

    // Within the same frame (<16ms), another N chunks must NOT trigger a second immediate flush
    batcher.add('k1', 'z1', 'accumulate', (a, b) => a + b, { maxLatencyMs: 32, flushAfterCount: true });
    batcher.add('k1', 'z2', 'accumulate', (a, b) => a + b, { maxLatencyMs: 32, flushAfterCount: true });
    expect(flushed).toHaveLength(1);

    // Once the frame cooldown + maxLatencyMs deadline elapses, the next batch flushes cleanly
    vi.advanceTimersByTime(64);
    expect(flushed).toHaveLength(2);
    expect(flushed[1]?.payload).toBe('z1z2');
    batcher.destroy();
  });
});
