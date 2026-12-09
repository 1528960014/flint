import {
  DEFAULT_STREAM_THROTTLE_POLICY,
  type StreamThrottlePolicy,
} from '../contracts/chat';

export interface FrameSchedulerClock {
  requestFrame(cb: () => void): number;
  cancelFrame(id: number): void;
  setTimer(cb: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer(id: ReturnType<typeof setTimeout>): void;
}

const DEFAULT_CLOCK: FrameSchedulerClock = {
  requestFrame: cb => {
    if (typeof requestAnimationFrame === 'function') {
      return requestAnimationFrame(cb);
    }
    return setTimeout(cb, 16) as unknown as number;
  },
  cancelFrame: id => {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(id);
      return;
    }
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  },
  setTimer: (cb, ms) => setTimeout(cb, ms),
  clearTimer: id => clearTimeout(id),
};

export interface StreamFrameSchedulerOptions {
  policy?: Partial<StreamThrottlePolicy>;
  clock?: FrameSchedulerClock;
  onFlush: () => void;
}

/**
 * Dual-threshold (4 tokens OR 32ms) fixed rAF frame-budget batch commit scheduler.
 * Guarantees at most one rAF commit per frame, coalesces tool updates within 100ms,
 * and allows synchronous `flushNow()` on terminal turn/tool lifecycle events.
 */
export class StreamFrameScheduler {
  private readonly policy: StreamThrottlePolicy;
  private readonly clock: FrameSchedulerClock;
  private readonly onFlush: () => void;

  private pendingTokens = 0;
  private textTimerId: ReturnType<typeof setTimeout> | null = null;
  private toolTimerId: ReturnType<typeof setTimeout> | null = null;
  private rafId: number | null = null;
  private disposed = false;

  constructor(options: StreamFrameSchedulerOptions) {
    this.policy = {
      ...DEFAULT_STREAM_THROTTLE_POLICY,
      ...options.policy,
    };
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.onFlush = options.onFlush;
  }

  recordToken(tokenCount = 1): void {
    if (this.disposed) return;
    this.pendingTokens += Math.max(1, tokenCount);

    if (this.pendingTokens >= this.policy.streamAfterEveryNTokens) {
      this.clearTextTimer();
      this.scheduleFrame();
      return;
    }

    if (this.textTimerId === null && this.rafId === null) {
      this.textTimerId = this.clock.setTimer(() => {
        this.textTimerId = null;
        this.scheduleFrame();
      }, this.policy.streamMaxBatchDelayMs);
    }
  }

  recordToolUpdate(): void {
    if (this.disposed) return;
    if (this.rafId !== null || this.toolTimerId !== null) {
      return;
    }
    this.toolTimerId = this.clock.setTimer(() => {
      this.toolTimerId = null;
      this.scheduleFrame();
    }, this.policy.toolReplaceMaxLatencyMs);
  }

  flushNow(): void {
    if (this.disposed) return;
    this.cancelScheduled();
    this.pendingTokens = 0;
    this.onFlush();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelScheduled();
    this.pendingTokens = 0;
  }

  /**
   * Re-arms a previously disposed scheduler so a coordinator can cleanly go through
   * start -> stop -> start lifecycles without becoming permanently silent.
   */
  reset(): void {
    this.cancelScheduled();
    this.pendingTokens = 0;
    this.disposed = false;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  private scheduleFrame(): void {
    if (this.disposed || this.rafId !== null) return;
    this.rafId = this.clock.requestFrame(() => {
      this.rafId = null;
      this.clearTextTimer();
      this.clearToolTimer();
      this.pendingTokens = 0;
      if (!this.disposed) {
        this.onFlush();
      }
    });
  }

  private clearTextTimer(): void {
    if (this.textTimerId !== null) {
      this.clock.clearTimer(this.textTimerId);
      this.textTimerId = null;
    }
  }

  private clearToolTimer(): void {
    if (this.toolTimerId !== null) {
      this.clock.clearTimer(this.toolTimerId);
      this.toolTimerId = null;
    }
  }

  private cancelScheduled(): void {
    this.clearTextTimer();
    this.clearToolTimer();
    if (this.rafId !== null) {
      this.clock.cancelFrame(this.rafId);
      this.rafId = null;
    }
  }
}
