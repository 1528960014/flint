import { describe, expect, it, vi } from 'vitest';
import {
  NEWLINE_JOIN_OVERLAP_CHARS,
  appendNormalizedNewlineChunk,
  computeBoundaryAppend,
} from './newlineNormalizer';
import { StreamBufferPool } from './streamBufferPool';
import { StreamFrameScheduler } from './streamFrameScheduler';

describe('newlineNormalizer (O(1) boundary newline join)', () => {
  it('merges split CRLF across chunk boundary and collapses 3+ newlines', () => {
    expect(NEWLINE_JOIN_OVERLAP_CHARS).toBe(2);

    let acc = '';
    acc = appendNormalizedNewlineChunk(acc, 'hello\r');
    acc = appendNormalizedNewlineChunk(acc, '\nworld');
    expect(acc).toBe('hello\nworld');

    acc = appendNormalizedNewlineChunk(acc, '\n\n');
    acc = appendNormalizedNewlineChunk(acc, '\n\nnext');
    expect(acc).toBe('hello\nworld\n\nnext');
  });

  it('only inspects tail overlap chars without rescanning large buffers', () => {
    const hugePrefix = `${'a'.repeat(50_000)}\n\n`;
    const result = computeBoundaryAppend(hugePrefix, '\n\nparagraph');
    expect(result).toEqual({ trimTailChars: 0, suffix: 'paragraph' });
  });
});

describe('StreamBufferPool', () => {
  it('accumulates text deltas outside React state and merges tool updates by mergeKey', () => {
    const pool = new StreamBufferPool();
    pool.appendTextDelta({
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      itemId: 'item-1',
      kind: 'assistant_text',
      delta: 'Hello ',
      now: 100,
    });
    pool.appendTextDelta({
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      itemId: 'item-1',
      kind: 'assistant_text',
      delta: 'world!',
      now: 110,
    });

    pool.upsertToolEvent({
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      attemptId: 'a1',
      itemId: 'tool-item-1',
      toolCallId: 'call-1',
      toolName: 'read_file',
      status: 'streaming',
      toolInput: { path: 'src/a.ts' },
      updatedAt: 105,
    });
    pool.upsertToolEvent({
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      attemptId: 'a1',
      itemId: 'tool-item-1',
      toolCallId: 'call-1',
      toolName: 'read_file',
      status: 'completed',
      toolOutput: { lines: 42 },
      durationMs: 35,
      updatedAt: 120,
    });

    expect(pool.hasDirty()).toBe(true);
    const batch = pool.drainDirty();
    expect(batch.textUpdates).toHaveLength(1);
    expect(batch.textUpdates[0]?.text).toBe('Hello world!');
    expect(batch.toolUpdates).toHaveLength(1);
    expect(batch.toolUpdates[0]?.status).toBe('completed');
    expect(batch.toolUpdates[0]?.toolInput).toEqual({ path: 'src/a.ts' });
    expect(batch.toolUpdates[0]?.toolOutput).toEqual({ lines: 42 });
    expect(batch.toolUpdates[0]?.durationMs).toBe(35);
    expect(pool.hasDirty()).toBe(false);
  });

  it('evicts finalized text entries on drain, supports turn/session eviction, and enforces capacity limit', () => {
    const pool = new StreamBufferPool({ maxTextEntries: 2 });

    // Finalized thinking item is evicted immediately after drainDirty hands it to the store.
    pool.appendTextDelta({
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      itemId: 'r1:thinking',
      kind: 'thinking',
      delta: 'step 1\r',
    });
    expect(pool.markTextStatus('r1:thinking', 'completed')).toBe(true);
    const drained = pool.drainDirty();
    expect(drained.textUpdates[0]?.text).toBe('step 1\n');
    expect(drained.textUpdates[0]?.status).toBe('completed');
    expect(pool.getTextBufferCount()).toBe(0);

    // Capacity bound evicts oldest non-dirty entries first.
    pool.appendTextDelta({
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      itemId: 'item-a',
      kind: 'assistant_text',
      delta: 'A',
    });
    pool.drainDirty();
    pool.appendTextDelta({
      sessionId: 's1',
      turnId: 't1',
      roundId: 'r1',
      itemId: 'item-b',
      kind: 'assistant_text',
      delta: 'B',
    });
    pool.appendTextDelta({
      sessionId: 's2',
      turnId: 't2',
      roundId: 'r2',
      itemId: 'item-c',
      kind: 'assistant_text',
      delta: 'C',
    });
    expect(pool.getTextBufferCount()).toBe(2);
    expect(pool.hasBufferedText('item-a')).toBe(false);
    expect(pool.hasBufferedText('item-b')).toBe(true);
    expect(pool.hasBufferedText('item-c')).toBe(true);

    // Evicting inactive sessions clears non-dirty entries of other sessions.
    pool.drainDirty();
    expect(pool.evictInactiveSessions('s2')).toBe(1);
    expect(pool.hasBufferedText('item-b')).toBe(false);
    expect(pool.hasBufferedText('item-c')).toBe(true);

    // Evicting a turn releases its remaining buffers.
    expect(pool.evictTurn('s2', 't2')).toBe(1);
    expect(pool.getTextBufferCount()).toBe(0);
  });
});

describe('StreamFrameScheduler', () => {
  it('commits on 4-token threshold within a single rAF budget and recovers cleanly after dispose + reset', () => {
    vi.useFakeTimers();
    const frameQueue: Array<() => void> = [];
    const onFlush = vi.fn();

    const scheduler = new StreamFrameScheduler({
      onFlush,
      clock: {
        requestFrame: cb => {
          frameQueue.push(cb);
          return frameQueue.length;
        },
        cancelFrame: () => {
          frameQueue.length = 0;
        },
        setTimer: (cb, ms) => setTimeout(cb, ms),
        clearTimer: id => clearTimeout(id),
      },
    });

    scheduler.recordToken(1);
    scheduler.recordToken(1);
    scheduler.recordToken(1);
    expect(frameQueue).toHaveLength(0);
    expect(onFlush).not.toHaveBeenCalled();

    // 4th token triggers immediate single rAF scheduling
    scheduler.recordToken(1);
    expect(frameQueue).toHaveLength(1);

    // Extra tokens in the same frame do not schedule a second rAF
    scheduler.recordToken(4);
    expect(frameQueue).toHaveLength(1);

    frameQueue.shift()?.();
    expect(onFlush).toHaveBeenCalledTimes(1);

    // Sub-threshold token flushes after 32ms delay -> rAF
    scheduler.recordToken(1);
    vi.advanceTimersByTime(31);
    expect(frameQueue).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(frameQueue).toHaveLength(1);

    // Terminal flushNow executes synchronously and clears pending rAF
    scheduler.flushNow();
    expect(onFlush).toHaveBeenCalledTimes(2);
    expect(frameQueue).toHaveLength(0);

    // Disposed scheduler ignores calls until reset() re-arms it
    scheduler.dispose();
    expect(scheduler.isDisposed()).toBe(true);
    scheduler.recordToken(4);
    expect(frameQueue).toHaveLength(0);

    scheduler.reset();
    expect(scheduler.isDisposed()).toBe(false);
    scheduler.recordToken(4);
    expect(frameQueue).toHaveLength(1);
    frameQueue.shift()?.();
    expect(onFlush).toHaveBeenCalledTimes(3);

    scheduler.dispose();
    vi.useRealTimers();
  });
});
