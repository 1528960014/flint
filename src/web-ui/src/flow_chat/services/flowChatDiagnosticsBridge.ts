/**
 * Zero-coupling diagnostics bridge for FlowChat / session navigation telemetry.
 *
 * Emits structured events into the optional global diagnostics collector
 * (`globalThis.__flintDiagnostics?.record`) with zero cross-module imports,
 * keeping FlowChat and navigation layers completely decoupled while capturing
 * latency, payload size, memory delta, and circuit-breaker activations.
 */

export interface FlintGlobalDiagnosticsHandle {
  record?: (category: string, event: string, data?: Record<string, unknown>) => void;
}

const DEFAULT_SLOW_THRESHOLD_MS = 150;
const DEFAULT_MEMORY_DELTA_WARN_MB = 50;
const BYTES_PER_MB = 1024 * 1024;

export function readJsHeapUsedMb(): number | undefined {
  if (typeof performance === 'undefined' || !('memory' in performance)) return undefined;
  const rawMemory: unknown = Reflect.get(performance, 'memory');
  if (!rawMemory || typeof rawMemory !== 'object' || !('usedJSHeapSize' in rawMemory)) {
    return undefined;
  }
  const used: unknown = Reflect.get(rawMemory, 'usedJSHeapSize');
  if (typeof used !== 'number' || !Number.isFinite(used)) {
    return undefined;
  }
  return Math.round((used / BYTES_PER_MB) * 100) / 100;
}

export function getFlowChatDiagnosticsHandle(): FlintGlobalDiagnosticsHandle | undefined {
  if (typeof globalThis === 'undefined' || !('__flintDiagnostics' in globalThis)) {
    return undefined;
  }
  const candidate: unknown = Reflect.get(globalThis, '__flintDiagnostics');
  if (!candidate || typeof candidate !== 'object') {
    return undefined;
  }
  const record: unknown = Reflect.get(candidate, 'record');
  if (typeof record !== 'function') {
    return undefined;
  }
  return {
    record: (category, event, data) => {
      Reflect.apply(record, candidate, [category, event, data]);
    },
  };
}

export function recordFlowChatDiagnostic(
  event: string,
  data?: Record<string, unknown>,
  options?: {
    category?: string;
    durationMs?: number;
    memoryDeltaMb?: number;
    slowThresholdMs?: number;
    memoryDeltaWarnMb?: number;
    forceWarn?: boolean;
  },
): void {
  const category = options?.category ?? 'flow_chat';
  const roundedDuration =
    typeof options?.durationMs === 'number' && Number.isFinite(options.durationMs)
      ? Math.round(options.durationMs * 100) / 100
      : undefined;
  const roundedMemDelta =
    typeof options?.memoryDeltaMb === 'number' && Number.isFinite(options.memoryDeltaMb)
      ? Math.round(options.memoryDeltaMb * 100) / 100
      : undefined;
  const heapUsedMb = readJsHeapUsedMb();

  const payload: Record<string, unknown> = {
    ...(data ?? {}),
    ...(roundedDuration !== undefined ? { durationMs: roundedDuration } : {}),
    ...(roundedMemDelta !== undefined ? { memoryDeltaMb: roundedMemDelta } : {}),
    ...(heapUsedMb !== undefined ? { heapUsedMb } : {}),
  };

  try {
    getFlowChatDiagnosticsHandle()?.record?.(category, event, payload);
  } catch {
    // Diagnostics must never interrupt product control flow.
  }

  const slowThreshold = options?.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS;
  const memThreshold = options?.memoryDeltaWarnMb ?? DEFAULT_MEMORY_DELTA_WARN_MB;
  const shouldWarn =
    options?.forceWarn === true
    || (roundedDuration !== undefined && roundedDuration > slowThreshold)
    || (roundedMemDelta !== undefined && roundedMemDelta > memThreshold);

  if (shouldWarn && typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(`[FlowChatDiag:${category}] ${event}`, payload);
  }
}

export interface FlowChatDiagnosticSpan {
  finish: (
    eventSuffix?: string,
    extra?: Record<string, unknown>,
    options?: { forceWarn?: boolean; slowThresholdMs?: number; memoryDeltaWarnMb?: number },
  ) => { durationMs: number; memoryDeltaMb?: number };
}

export function startFlowChatDiagnosticSpan(
  baseEvent: string,
  initialData?: Record<string, unknown>,
  category = 'flow_chat',
): FlowChatDiagnosticSpan {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const startHeapMb = readJsHeapUsedMb();

  recordFlowChatDiagnostic(`${baseEvent}_start`, initialData, { category });

  return {
    finish(eventSuffix = 'end', extra, options) {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const durationMs = Math.max(0, now - startedAt);
      const endHeapMb = readJsHeapUsedMb();
      const memoryDeltaMb =
        startHeapMb !== undefined && endHeapMb !== undefined
          ? endHeapMb - startHeapMb
          : undefined;
      const eventName = eventSuffix ? `${baseEvent}_${eventSuffix}` : baseEvent;
      recordFlowChatDiagnostic(
        eventName,
        { ...(initialData ?? {}), ...(extra ?? {}) },
        {
          category,
          durationMs,
          memoryDeltaMb,
          forceWarn: options?.forceWarn,
          slowThresholdMs: options?.slowThresholdMs,
          memoryDeltaWarnMb: options?.memoryDeltaWarnMb,
        },
      );
      return { durationMs, memoryDeltaMb };
    },
  };
}
