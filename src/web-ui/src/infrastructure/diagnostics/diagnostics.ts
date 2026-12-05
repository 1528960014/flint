/**
 * Unified frontend observability & diagnostics runtime (Arc Round 10 pattern).
 *
 * Generalizes `flowChatDiagnostics` with:
 * - Scoped traces bridged to the existing backend diagnostics transport
 * - Explicit Span propagation (`withSpan`, `withSpanAsync`, `startSpan`) with `traceId` / `spanId` / `parentSpanId`
 * - Local P50/P95/P99 histogram sink (tail latency over averages)
 * - Web PerformanceObserver (`longtask` and `event` INP)
 * - Layout-cycle sentinel (`LayoutCycleTracing` — detects excessive same-frame store writes)
 * - Rule-based lifetime leak tracker (`LifetimeRule`)
 * - Memory pressure dwell-time tracker (`none` / `moderate` / `critical` duration ratio)
 * - Action Inspector ring buffer + `window.__FLINT_DIAGNOSTICS__` console handle
 */

import { flowChatDiagnostics } from './flowChatDiagnostics';

export type DiagnosticScope =
  | 'flowChat'
  | 'store'
  | 'input'
  | 'scroll'
  | 'stream'
  | 'shortcuts'
  | 'undo'
  | 'drag'
  | 'presentation'
  | 'theme'
  | 'layout'
  | 'lifecycle'
  | 'perf'
  | (string & {});

export interface SpanContext {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  scope: DiagnosticScope;
}

export interface SpanOptions {
  traceId?: string;
  parentContext?: SpanContext | null;
  parentSpanId?: string | null;
  tags?: Record<string, string | number | boolean>;
  detail?: string;
  /** Also emit to backend flowChatDiagnostics transport when diagnostics are enabled. */
  emitToTransport?: boolean;
}

export interface ActiveSpan {
  readonly context: SpanContext;
  readonly name: string;
  readonly startedAtMs: number;
  setTag(key: string, value: string | number | boolean): void;
  end(detail?: string): DiagnosticActionEntry;
  fail(error: unknown, detail?: string): DiagnosticActionEntry;
}

export interface DiagnosticActionEntry {
  id: number;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  scope: DiagnosticScope;
  name: string;
  detail?: string;
  durationMs: number;
  status: 'ok' | 'error';
  tags?: Record<string, string | number | boolean>;
  at: number;
}

export interface HistogramSummary {
  metric: string;
  count: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface LayoutCycleEvent {
  storeName: string;
  writesInFrame: number;
  threshold: number;
  detail?: string;
  at: number;
}

export interface LifetimeRule {
  id: string;
  kind: string;
  maxAgeMs: number;
  onLeak?: (record: LifetimeLeakRecord) => void;
}

export interface LifetimeLeakRecord {
  ruleId: string;
  kind: string;
  instanceId: string;
  label?: string;
  ageMs: number;
  maxAgeMs: number;
  detectedAt: number;
}

export type MemoryPressureLevel = 'none' | 'moderate' | 'critical';

export interface MemoryPressureReport {
  currentLevel: MemoryPressureLevel;
  totalObservedMs: number;
  durationsMs: Record<MemoryPressureLevel, number>;
  ratios: Record<MemoryPressureLevel, number>;
  transitions: Record<string, number>;
}

export interface DiagnosticsSnapshot {
  recentActions: DiagnosticActionEntry[];
  histograms: HistogramSummary[];
  longTaskCount: number;
  layoutCycleWarnings: number;
  recentLayoutCycles: LayoutCycleEvent[];
  activeLifetimeCount: number;
  leakedLifetimes: LifetimeLeakRecord[];
  memoryPressure: MemoryPressureReport;
}

type DiagnosticsSubscriber = () => void;

const MAX_RECENT_ACTIONS = 200;
const MAX_HISTOGRAM_SAMPLES = 512;
const MAX_LAYOUT_CYCLE_EVENTS = 50;
const DEFAULT_LAYOUT_CYCLE_THRESHOLD = 12;

let globalSeq = 0;
let currentSyncSpanContext: SpanContext | null = null;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function makeId(prefix: string): string {
  globalSeq += 1;
  return `${prefix}_${globalSeq.toString(36)}`;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return round2(sorted[idx]!);
}

class RingHistogram {
  private readonly samples: number[] = [];
  private writeIndex = 0;
  private filled = false;

  constructor(private readonly maxSamples = MAX_HISTOGRAM_SAMPLES) {}

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    if (!this.filled) {
      this.samples.push(ms);
      if (this.samples.length >= this.maxSamples) {
        this.filled = true;
        this.writeIndex = 0;
      }
      return;
    }
    this.samples[this.writeIndex] = ms;
    this.writeIndex = (this.writeIndex + 1) % this.maxSamples;
  }

  summarize(metric: string): HistogramSummary {
    if (this.samples.length === 0) {
      return { metric, count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    return {
      metric,
      count: sorted.length,
      min: round2(sorted[0]!),
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      p99: percentile(sorted, 0.99),
      max: round2(sorted[sorted.length - 1]!),
    };
  }
}

interface ActiveLifetimeEntry {
  kind: string;
  instanceId: string;
  label?: string;
  createdAtMs: number;
  reportedRuleIds: Set<string>;
}

class DiagnosticsRuntime {
  private recentActions: DiagnosticActionEntry[] = [];
  private histograms = new Map<string, RingHistogram>();
  private subscribers = new Set<DiagnosticsSubscriber>();

  // Layout cycle sentinel state
  private layoutCycleThreshold = DEFAULT_LAYOUT_CYCLE_THRESHOLD;
  private frameWrites = new Map<string, number>();
  private frameWarnedStores = new Set<string>();
  private frameResetScheduled = false;
  private layoutCycleWarnings = 0;
  private recentLayoutCycles: LayoutCycleEvent[] = [];

  // Web PerformanceObserver state
  private longTaskCount = 0;
  private perfObservers: PerformanceObserver[] = [];
  private observersActive = false;

  // Lifetime leak rules
  private lifetimeRules = new Map<string, LifetimeRule>();
  private activeLifetimes = new Map<string, ActiveLifetimeEntry>();
  private leakedLifetimes: LifetimeLeakRecord[] = [];
  private lifetimeCheckTimer: ReturnType<typeof setInterval> | null = null;

  // Memory pressure dwell-time state
  private memoryLevel: MemoryPressureLevel = 'none';
  private memoryLevelSinceMs = nowMs();
  private memoryDurationsMs: Record<MemoryPressureLevel, number> = {
    none: 0,
    moderate: 0,
    critical: 0,
  };
  private memoryTransitions: Record<string, number> = {};
  private memorySampleTimer: ReturnType<typeof setInterval> | null = null;

  subscribe(listener: DiagnosticsSubscriber): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private notify(): void {
    if (this.subscribers.size === 0) return;
    this.subscribers.forEach((listener) => {
      try {
        listener();
      } catch {
        // Diagnostics listeners must never break app execution.
      }
    });
  }

  recordHistogramSample(metric: string, durationMs: number): void {
    let bucket = this.histograms.get(metric);
    if (!bucket) {
      bucket = new RingHistogram();
      this.histograms.set(metric, bucket);
    }
    bucket.record(durationMs);
  }

  getHistogramSummary(metric: string): HistogramSummary | null {
    const bucket = this.histograms.get(metric);
    return bucket ? bucket.summarize(metric) : null;
  }

  getAllHistogramSummaries(): HistogramSummary[] {
    const result: HistogramSummary[] = [];
    this.histograms.forEach((bucket, metric) => {
      result.push(bucket.summarize(metric));
    });
    return result.sort((a, b) => b.p95 - a.p95);
  }

  recordAction(
    scope: DiagnosticScope,
    name: string,
    detail?: string,
    durationMs = 0,
    options?: {
      traceId?: string;
      spanId?: string;
      parentSpanId?: string | null;
      status?: 'ok' | 'error';
      tags?: Record<string, string | number | boolean>;
      emitToTransport?: boolean;
    },
  ): DiagnosticActionEntry {
    const parentCtx = currentSyncSpanContext;
    const entry: DiagnosticActionEntry = {
      id: ++globalSeq,
      traceId: options?.traceId ?? parentCtx?.traceId ?? makeId('tr'),
      spanId: options?.spanId ?? makeId('sp'),
      parentSpanId: options?.parentSpanId !== undefined ? options.parentSpanId : (parentCtx?.spanId ?? null),
      scope,
      name,
      ...(detail !== undefined ? { detail } : {}),
      durationMs: round2(durationMs),
      status: options?.status ?? 'ok',
      ...(options?.tags && Object.keys(options.tags).length > 0 ? { tags: { ...options.tags } } : {}),
      at: Date.now(),
    };

    this.recentActions.unshift(entry);
    if (this.recentActions.length > MAX_RECENT_ACTIONS) {
      this.recentActions.length = MAX_RECENT_ACTIONS;
    }

    if (options?.emitToTransport !== false && flowChatDiagnostics.isEnabled()) {
      flowChatDiagnostics.trace({
        hypothesis: 'OBS',
        location: `${scope}.${name}`,
        message: detail ?? `${scope}.${name}`,
        data: () => ({
          scope,
          traceId: entry.traceId,
          spanId: entry.spanId,
          parentSpanId: entry.parentSpanId,
          durationMs: entry.durationMs,
          status: entry.status,
          ...(entry.tags ? { tags: entry.tags } : {}),
        }),
      });
    }

    this.notify();
    return entry;
  }

  startSpan(scope: DiagnosticScope, name: string, options?: SpanOptions): ActiveSpan {
    const inherited = options?.parentContext !== undefined ? options.parentContext : currentSyncSpanContext;
    const spanId = makeId('sp');
    const traceId = options?.traceId ?? inherited?.traceId ?? makeId('tr');
    const parentSpanId =
      options?.parentSpanId !== undefined ? options.parentSpanId : (inherited?.spanId ?? null);

    const context: SpanContext = { traceId, spanId, parentSpanId, scope };
    const tags: Record<string, string | number | boolean> = { ...(options?.tags ?? {}) };
    const startedAtMs = nowMs();
    let ended = false;

    const finish = (status: 'ok' | 'error', endDetail?: string): DiagnosticActionEntry => {
      if (ended) {
        return this.recentActions[0] ?? this.recordAction(scope, name, endDetail, 0, {
          traceId,
          spanId,
          parentSpanId,
          status,
          tags,
          emitToTransport: false,
        });
      }
      ended = true;
      const durationMs = Math.max(0, nowMs() - startedAtMs);
      this.recordHistogramSample(`${scope}.${name}`, durationMs);
      return this.recordAction(scope, name, endDetail ?? options?.detail, durationMs, {
        traceId,
        spanId,
        parentSpanId,
        status,
        tags,
        emitToTransport: options?.emitToTransport,
      });
    };

    return {
      context,
      name,
      startedAtMs,
      setTag(key, value) {
        tags[key] = value;
      },
      end(detail) {
        return finish('ok', detail);
      },
      fail(error, detail) {
        tags.error = error instanceof Error ? error.message : String(error);
        return finish('error', detail ?? tags.error);
      },
    };
  }

  withSpan<T>(
    scope: DiagnosticScope,
    name: string,
    fn: (span: ActiveSpan) => T,
    options?: SpanOptions,
  ): T {
    const span = this.startSpan(scope, name, options);
    const prev = currentSyncSpanContext;
    currentSyncSpanContext = span.context;
    try {
      const result = fn(span);
      span.end();
      return result;
    } catch (error) {
      span.fail(error);
      throw error;
    } finally {
      currentSyncSpanContext = prev;
    }
  }

  /**
   * Async span helper. Passes `span.context` explicitly into `fn` so concurrent
   * async chains never clobber each other's parent span via a shared global.
   */
  async withSpanAsync<T>(
    scope: DiagnosticScope,
    name: string,
    fn: (span: ActiveSpan) => Promise<T>,
    options?: SpanOptions,
  ): Promise<T> {
    const span = this.startSpan(scope, name, options);
    try {
      const result = await fn(span);
      span.end();
      return result;
    } catch (error) {
      span.fail(error);
      throw error;
    }
  }

  getCurrentSpanContext(): SpanContext | null {
    return currentSyncSpanContext;
  }

  // ---- Layout Cycle Sentinel ----

  setLayoutCycleThreshold(threshold: number): void {
    this.layoutCycleThreshold = Math.max(2, Math.floor(threshold));
  }

  recordStoreWrite(storeName: string, detail?: string): boolean {
    const count = (this.frameWrites.get(storeName) ?? 0) + 1;
    this.frameWrites.set(storeName, count);

    let tripped = false;
    if (count >= this.layoutCycleThreshold && !this.frameWarnedStores.has(storeName)) {
      this.frameWarnedStores.add(storeName);
      this.layoutCycleWarnings += 1;
      tripped = true;

      const event: LayoutCycleEvent = {
        storeName,
        writesInFrame: count,
        threshold: this.layoutCycleThreshold,
        ...(detail ? { detail } : {}),
        at: Date.now(),
      };
      this.recentLayoutCycles.unshift(event);
      if (this.recentLayoutCycles.length > MAX_LAYOUT_CYCLE_EVENTS) {
        this.recentLayoutCycles.length = MAX_LAYOUT_CYCLE_EVENTS;
      }

      this.recordAction(
        'layout',
        'layout_cycle_warning',
        `${storeName} wrote ${count}x in 1 frame${detail ? ` (${detail})` : ''}`,
        0,
        {
          status: 'error',
          tags: { storeName, writesInFrame: count, threshold: this.layoutCycleThreshold },
        },
      );
    }

    if (!this.frameResetScheduled) {
      this.frameResetScheduled = true;
      const schedule =
        typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : (cb: () => void) => setTimeout(cb, 16);
      schedule(() => {
        this.frameWrites.clear();
        this.frameWarnedStores.clear();
        this.frameResetScheduled = false;
      });
    }

    return tripped;
  }

  // ---- Web PerformanceObserver (`longtask` + `event`) ----

  startWebPerformanceObservers(): void {
    if (this.observersActive || typeof PerformanceObserver === 'undefined') {
      return;
    }
    this.observersActive = true;

    const supported = Array.isArray(PerformanceObserver.supportedEntryTypes)
      ? PerformanceObserver.supportedEntryTypes
      : [];

    if (supported.includes('longtask')) {
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            this.longTaskCount += 1;
            this.recordHistogramSample('perf.longtask', entry.duration);
            if (entry.duration >= 100) {
              this.recordAction('perf', 'longtask', `${entry.name || 'self'} ${round2(entry.duration)}ms`, entry.duration, {
                tags: { entryType: 'longtask' },
              });
            }
          }
        });
        observer.observe({ type: 'longtask', buffered: true });
        this.perfObservers.push(observer);
      } catch {
        // Ignore unsupported observer configuration.
      }
    }

    if (supported.includes('event')) {
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration >= 16) {
              this.recordHistogramSample('perf.event_interaction', entry.duration);
            }
          }
        });
        observer.observe({ type: 'event', buffered: true, durationThreshold: 40 } as PerformanceObserverInit);
        this.perfObservers.push(observer);
      } catch {
        // Ignore unsupported observer configuration.
      }
    }

    // Periodic memory pressure & lifetime sweep (low-overhead 10s interval)
    if (this.memorySampleTimer === null && typeof setInterval === 'function') {
      this.memorySampleTimer = setInterval(() => {
        this.sampleMemoryPressureFromPerformance();
        this.checkLifetimeLeaks();
      }, 10_000);
    }
  }

  stopWebPerformanceObservers(): void {
    for (const observer of this.perfObservers) {
      try {
        observer.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    this.perfObservers = [];
    this.observersActive = false;

    if (this.memorySampleTimer !== null) {
      clearInterval(this.memorySampleTimer);
      this.memorySampleTimer = null;
    }
    if (this.lifetimeCheckTimer !== null) {
      clearInterval(this.lifetimeCheckTimer);
      this.lifetimeCheckTimer = null;
    }
  }

  // ---- Lifetime Leak Rules ----

  registerLifetimeRule(rule: LifetimeRule): () => void {
    this.lifetimeRules.set(rule.id, rule);
    return () => {
      this.lifetimeRules.delete(rule.id);
    };
  }

  trackLifetime(kind: string, instanceId: string, label?: string): () => void {
    const key = `${kind}::${instanceId}`;
    this.activeLifetimes.set(key, {
      kind,
      instanceId,
      ...(label ? { label } : {}),
      createdAtMs: nowMs(),
      reportedRuleIds: new Set(),
    });
    return () => {
      this.activeLifetimes.delete(key);
    };
  }

  checkLifetimeLeaks(currentTimeMs = nowMs()): LifetimeLeakRecord[] {
    const newlyDetected: LifetimeLeakRecord[] = [];
    if (this.lifetimeRules.size === 0 || this.activeLifetimes.size === 0) {
      return newlyDetected;
    }

    this.activeLifetimes.forEach((entry) => {
      this.lifetimeRules.forEach((rule) => {
        if (rule.kind !== entry.kind || entry.reportedRuleIds.has(rule.id)) {
          return;
        }
        const ageMs = currentTimeMs - entry.createdAtMs;
        if (ageMs >= rule.maxAgeMs) {
          entry.reportedRuleIds.add(rule.id);
          const leak: LifetimeLeakRecord = {
            ruleId: rule.id,
            kind: entry.kind,
            instanceId: entry.instanceId,
            ...(entry.label ? { label: entry.label } : {}),
            ageMs: round2(ageMs),
            maxAgeMs: rule.maxAgeMs,
            detectedAt: Date.now(),
          };
          newlyDetected.push(leak);
          this.leakedLifetimes.unshift(leak);
          if (this.leakedLifetimes.length > 100) {
            this.leakedLifetimes.length = 100;
          }
          this.recordAction('lifecycle', 'lifetime_leak', `${entry.kind}:${entry.instanceId} alive ${round2(ageMs)}ms`, ageMs, {
            status: 'error',
            tags: { ruleId: rule.id, kind: entry.kind },
          });
          try {
            rule.onLeak?.(leak);
          } catch {
            // Never throw from leak callback.
          }
        }
      });
    });

    return newlyDetected;
  }

  // ---- Memory Pressure Dwell-Time Tracker ----

  recordMemoryPressureLevel(level: MemoryPressureLevel, timestampMs = nowMs()): void {
    const elapsed = Math.max(0, timestampMs - this.memoryLevelSinceMs);
    this.memoryDurationsMs[this.memoryLevel] += elapsed;
    this.memoryLevelSinceMs = timestampMs;

    if (level !== this.memoryLevel) {
      const transitionKey = `${this.memoryLevel}->${level}`;
      this.memoryTransitions[transitionKey] = (this.memoryTransitions[transitionKey] ?? 0) + 1;
      this.memoryLevel = level;
      if (level === 'critical') {
        this.recordAction('perf', 'memory_pressure_critical', transitionKey, 0, {
          status: 'error',
          tags: { level },
        });
      }
    }
  }

  sampleMemoryPressureFromPerformance(timestampMs = nowMs()): MemoryPressureLevel {
    const perfMemory = (performance as Performance & {
      memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number };
    })?.memory;
    if (!perfMemory || !perfMemory.jsHeapSizeLimit) {
      this.recordMemoryPressureLevel(this.memoryLevel, timestampMs);
      return this.memoryLevel;
    }
    const ratio = perfMemory.usedJSHeapSize / perfMemory.jsHeapSizeLimit;
    const nextLevel: MemoryPressureLevel =
      ratio >= 0.85 ? 'critical' : ratio >= 0.65 ? 'moderate' : 'none';
    this.recordMemoryPressureLevel(nextLevel, timestampMs);
    return nextLevel;
  }

  getMemoryPressureReport(timestampMs = nowMs()): MemoryPressureReport {
    const elapsed = Math.max(0, timestampMs - this.memoryLevelSinceMs);
    const durationsMs: Record<MemoryPressureLevel, number> = {
      none: round2(this.memoryDurationsMs.none + (this.memoryLevel === 'none' ? elapsed : 0)),
      moderate: round2(
        this.memoryDurationsMs.moderate + (this.memoryLevel === 'moderate' ? elapsed : 0),
      ),
      critical: round2(
        this.memoryDurationsMs.critical + (this.memoryLevel === 'critical' ? elapsed : 0),
      ),
    };
    const total = durationsMs.none + durationsMs.moderate + durationsMs.critical;
    const ratios: Record<MemoryPressureLevel, number> = {
      none: total > 0 ? round2(durationsMs.none / total) : 1,
      moderate: total > 0 ? round2(durationsMs.moderate / total) : 0,
      critical: total > 0 ? round2(durationsMs.critical / total) : 0,
    };

    return {
      currentLevel: this.memoryLevel,
      totalObservedMs: round2(total),
      durationsMs,
      ratios,
      transitions: { ...this.memoryTransitions },
    };
  }

  getSnapshot(): DiagnosticsSnapshot {
    return {
      recentActions: [...this.recentActions],
      histograms: this.getAllHistogramSummaries(),
      longTaskCount: this.longTaskCount,
      layoutCycleWarnings: this.layoutCycleWarnings,
      recentLayoutCycles: [...this.recentLayoutCycles],
      activeLifetimeCount: this.activeLifetimes.size,
      leakedLifetimes: [...this.leakedLifetimes],
      memoryPressure: this.getMemoryPressureReport(),
    };
  }

  resetForTests(): void {
    this.stopWebPerformanceObservers();
    currentSyncSpanContext = null;
    this.recentActions = [];
    this.histograms.clear();
    this.subscribers.clear();
    this.layoutCycleThreshold = DEFAULT_LAYOUT_CYCLE_THRESHOLD;
    this.frameWrites.clear();
    this.frameWarnedStores.clear();
    this.frameResetScheduled = false;
    this.layoutCycleWarnings = 0;
    this.recentLayoutCycles = [];
    this.longTaskCount = 0;
    this.lifetimeRules.clear();
    this.activeLifetimes.clear();
    this.leakedLifetimes = [];
    this.memoryLevel = 'none';
    this.memoryLevelSinceMs = nowMs();
    this.memoryDurationsMs = { none: 0, moderate: 0, critical: 0 };
    this.memoryTransitions = {};
  }
}

export const diagnostics = new DiagnosticsRuntime();

export const withSpan = diagnostics.withSpan.bind(diagnostics);
export const withSpanAsync = diagnostics.withSpanAsync.bind(diagnostics);
export const startSpan = diagnostics.startSpan.bind(diagnostics);
export const recordHistogramSample = diagnostics.recordHistogramSample.bind(diagnostics);
export const recordDiagnosticAction = diagnostics.recordAction.bind(diagnostics);
export const recordStoreWrite = diagnostics.recordStoreWrite.bind(diagnostics);
export const registerLifetimeRule = diagnostics.registerLifetimeRule.bind(diagnostics);
export const trackLifetime = diagnostics.trackLifetime.bind(diagnostics);
export const startWebPerformanceObservers = diagnostics.startWebPerformanceObservers.bind(diagnostics);
export const stopWebPerformanceObservers = diagnostics.stopWebPerformanceObservers.bind(diagnostics);

export function installDiagnosticsDebugHandle(): void {
  if (typeof window === 'undefined') return;
  (window as Window & { __FLINT_DIAGNOSTICS__?: unknown }).__FLINT_DIAGNOSTICS__ = {
    snapshot: () => diagnostics.getSnapshot(),
    histograms: () => diagnostics.getAllHistogramSummaries(),
    actions: () => diagnostics.getSnapshot().recentActions,
    memory: () => diagnostics.getMemoryPressureReport(),
    leaks: () => diagnostics.checkLifetimeLeaks(),
    enableTransport: (enabled: boolean) => flowChatDiagnostics.setEnabled(enabled),
  };
}
