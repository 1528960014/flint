/**
 * Unified stream frame scheduler & named UI rendering policies (Arc Round 6).
 *
 * Elevates rendering strategies to explicit, searchable, runtime-tunable policy
 * flags (`streamAfterEveryNTokens`, `useResetInsteadOfDiffingForSuggestions`,
 * `suppressOffsetChangeForSelectionChange`) and provides a dual-threshold
 * (token count + max latency) rebatcher with batch lifecycle telemetry.
 */

import {
  recordDiagnosticAction,
  recordHistogramSample,
  withSpan,
} from '@/infrastructure/diagnostics';

export interface FlowChatRenderingPolicy {
  /** Flush streaming text chunks once this many tokens/chunks accumulate. */
  streamAfterEveryNTokens: number;
  /** Maximum delay (ms) before flushing buffered streaming chunks. */
  streamMaxBatchDelayMs: number;
  /** Replace short dynamic suggestion lists outright instead of diffing rows. */
  useResetInsteadOfDiffingForSuggestions: boolean;
  /** Prevent selection changes from mutating viewport scroll offset. */
  suppressOffsetChangeForSelectionChange: boolean;
}

const DEFAULT_RENDERING_POLICY: FlowChatRenderingPolicy = {
  streamAfterEveryNTokens: 4,
  streamMaxBatchDelayMs: 32,
  useResetInsteadOfDiffingForSuggestions: true,
  suppressOffsetChangeForSelectionChange: true,
};

let activePolicy: FlowChatRenderingPolicy = { ...DEFAULT_RENDERING_POLICY };

export function getFlowChatRenderingPolicy(): Readonly<FlowChatRenderingPolicy> {
  return activePolicy;
}

export function updateFlowChatRenderingPolicy(
  patch: Partial<FlowChatRenderingPolicy>,
): Readonly<FlowChatRenderingPolicy> {
  activePolicy = {
    ...activePolicy,
    ...patch,
    streamAfterEveryNTokens: Math.max(
      1,
      Math.floor(patch.streamAfterEveryNTokens ?? activePolicy.streamAfterEveryNTokens),
    ),
    streamMaxBatchDelayMs: Math.max(
      0,
      patch.streamMaxBatchDelayMs ?? activePolicy.streamMaxBatchDelayMs,
    ),
  };
  recordDiagnosticAction('stream', 'policy_updated', JSON.stringify(patch));
  return activePolicy;
}

export function resetFlowChatRenderingPolicy(): void {
  activePolicy = { ...DEFAULT_RENDERING_POLICY };
}

export type StreamBatchState = 'idle' | 'open' | 'in-flight' | 'closed';

export interface StreamDeltaBatch {
  batchId: number;
  sessionId: string;
  turnId: string;
  textDelta: string;
  thinkingDelta: string;
  chunkCount: number;
  openedAtMs: number;
}

export interface StreamSchedulerOptions {
  onFlushBatch: (batch: StreamDeltaBatch) => void;
  /** Override token threshold; defaults to `getFlowChatRenderingPolicy().streamAfterEveryNTokens`. */
  tokenThreshold?: number;
  /** Override max delay; defaults to `getFlowChatRenderingPolicy().streamMaxBatchDelayMs`. */
  maxDelayMs?: number;
}

interface PendingStreamEntry {
  batchId: number;
  sessionId: string;
  turnId: string;
  textDelta: string;
  thinkingDelta: string;
  chunkCount: number;
  openedAtMs: number;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export class StreamScheduler {
  private readonly pending = new Map<string, PendingStreamEntry>();
  private readonly onFlushBatch: (batch: StreamDeltaBatch) => void;
  private readonly tokenThresholdOverride?: number;
  private readonly maxDelayMsOverride?: number;

  private batchSeq = 0;
  private state: StreamBatchState = 'idle';
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private frameId: number | null = null;
  private flushedBatchCount = 0;
  private totalChunksFlushed = 0;

  constructor(options: StreamSchedulerOptions) {
    this.onFlushBatch = options.onFlushBatch;
    this.tokenThresholdOverride = options.tokenThreshold;
    this.maxDelayMsOverride = options.maxDelayMs;
  }

  private getTokenThreshold(): number {
    return this.tokenThresholdOverride ?? activePolicy.streamAfterEveryNTokens;
  }

  private getMaxDelayMs(): number {
    return this.maxDelayMsOverride ?? activePolicy.streamMaxBatchDelayMs;
  }

  private keyOf(sessionId: string, turnId: string): string {
    return `${sessionId}::${turnId}`;
  }

  getState(): StreamBatchState {
    return this.state;
  }

  getStats(): { pendingEntries: number; flushedBatches: number; totalChunksFlushed: number } {
    return {
      pendingEntries: this.pending.size,
      flushedBatches: this.flushedBatchCount,
      totalChunksFlushed: this.totalChunksFlushed,
    };
  }

  enqueue(
    sessionId: string,
    turnId: string,
    kind: 'text' | 'thinking',
    delta: string,
  ): void {
    if (!delta) return;

    const key = this.keyOf(sessionId, turnId);
    let entry = this.pending.get(key);
    if (!entry) {
      entry = {
        batchId: ++this.batchSeq,
        sessionId,
        turnId,
        textDelta: '',
        thinkingDelta: '',
        chunkCount: 0,
        openedAtMs: nowMs(),
      };
      this.pending.set(key, entry);
      if (this.state === 'idle') {
        this.state = 'open';
      }
    }

    if (kind === 'text') {
      entry.textDelta += delta;
    } else {
      entry.thinkingDelta += delta;
    }
    entry.chunkCount += 1;

    if (entry.chunkCount >= this.getTokenThreshold()) {
      this.flushAll();
      return;
    }

    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.timerId !== null || this.frameId !== null) {
      return;
    }

    const delayMs = this.getMaxDelayMs();
    if (delayMs === 0) {
      this.flushAll();
      return;
    }

    // Use both rAF (when visible) and a hard deadline timer so hidden tabs keep progressing.
    if (
      typeof document !== 'undefined' &&
      !document.hidden &&
      typeof requestAnimationFrame === 'function'
    ) {
      this.frameId = requestAnimationFrame(() => {
        this.frameId = null;
        if (this.pending.size > 0 && nowMs() - this.earliestOpenTime() >= delayMs) {
          this.flushAll();
        }
      });
    }

    this.timerId = setTimeout(() => {
      this.timerId = null;
      this.flushAll();
    }, delayMs);
  }

  private earliestOpenTime(): number {
    let earliest = Number.POSITIVE_INFINITY;
    this.pending.forEach((entry) => {
      if (entry.openedAtMs < earliest) {
        earliest = entry.openedAtMs;
      }
    });
    return earliest;
  }

  private clearScheduled(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
    if (this.frameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.frameId);
      this.frameId = null;
    }
  }

  flushAll(): number {
    this.clearScheduled();
    if (this.pending.size === 0) {
      this.state = 'idle';
      return 0;
    }

    this.state = 'in-flight';
    const batches = Array.from(this.pending.values());
    this.pending.clear();

    const startedAt = nowMs();
    withSpan('stream', 'flushBatch', (span) => {
      span.setTag('batchCount', batches.length);
      for (const batch of batches) {
        this.flushedBatchCount += 1;
        this.totalChunksFlushed += batch.chunkCount;
        recordHistogramSample('stream.batch.queueWaitMs', Math.max(0, startedAt - batch.openedAtMs));
        this.onFlushBatch(batch);
      }
    });

    recordHistogramSample('stream.scheduler.flushMs', Math.max(0, nowMs() - startedAt));
    this.state = this.pending.size > 0 ? 'open' : 'idle';
    return batches.length;
  }

  flushSession(sessionId: string): number {
    const matched: PendingStreamEntry[] = [];
    for (const [key, entry] of this.pending.entries()) {
      if (entry.sessionId === sessionId) {
        matched.push(entry);
        this.pending.delete(key);
      }
    }
    if (matched.length === 0) return 0;

    if (this.pending.size === 0) {
      this.clearScheduled();
    }

    for (const batch of matched) {
      this.flushedBatchCount += 1;
      this.totalChunksFlushed += batch.chunkCount;
      this.onFlushBatch(batch);
    }
    this.state = this.pending.size > 0 ? 'open' : 'idle';
    return matched.length;
  }

  cancelSession(sessionId: string): number {
    let removed = 0;
    for (const [key, entry] of this.pending.entries()) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(key);
        removed += 1;
      }
    }
    if (this.pending.size === 0) {
      this.clearScheduled();
      this.state = 'idle';
    }
    return removed;
  }

  dispose(): void {
    this.clearScheduled();
    this.pending.clear();
    this.state = 'closed';
  }
}
