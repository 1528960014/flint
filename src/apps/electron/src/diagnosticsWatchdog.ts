/**
 * Main-process UI freeze / memory-spike diagnostics writer and watchdog.
 *
 * Persists JSONL records into `<flintDataDir>/logs/ui-freeze-diagnostics.jsonl`
 * (on Windows: `%APPDATA%/flint/logs/ui-freeze-diagnostics.jsonl`) with
 * non-blocking async serialized writes and automatic 5MB rotation to
 * `ui-freeze-diagnostics.1.jsonl`.
 *
 * Never throws into Electron main on I/O, serialization, or metric errors.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { BrowserWindow, ProcessMetric } from 'electron';
import { resolveFlintDataDir } from './windows.ts';

export const UI_FREEZE_DIAG_FILENAME = 'ui-freeze-diagnostics.jsonl';
export const UI_FREEZE_DIAG_ROTATED_FILENAME = 'ui-freeze-diagnostics.1.jsonl';
export const UI_FREEZE_DIAG_MAX_BYTES = 5 * 1024 * 1024;
export const MAIN_MEMORY_POLL_INTERVAL_MS = 10_000;
export const MAIN_RENDERER_HIGH_WATER_MB = 900;
export const MAIN_RENDERER_SPIKE_DELTA_MB = 200;

const MAX_BATCH_EVENTS = 400;
const MAX_SERIALIZED_EVENT_CHARS = 16_384;

export interface ProcessMetricSnapshot {
  pid: number;
  type: string;
  workingSetKb: number;
  peakWorkingSetKb?: number;
  privateBytesKb?: number;
  cpuPercent?: number;
}

export interface UiFreezeLogRecord {
  ts: number;
  iso: string;
  source: 'main' | 'renderer';
  category: string;
  event: string;
  [key: string]: unknown;
}

export function resolveUiFreezeDiagnosticsLogPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(resolveFlintDataDir(env), 'logs', UI_FREEZE_DIAG_FILENAME);
}

export function resolveRotatedDiagnosticsLogPath(logFilePath: string): string {
  if (logFilePath.endsWith('.jsonl')) {
    return `${logFilePath.slice(0, -'.jsonl'.length)}.1.jsonl`;
  }
  return `${logFilePath}.1.jsonl`;
}

export function summarizeAppMetrics(metrics: readonly ProcessMetric[]): ProcessMetricSnapshot[] {
  const result: ProcessMetricSnapshot[] = [];
  for (const metric of metrics) {
    if (!metric || typeof metric !== 'object') continue;
    const mem = metric.memory;
    const cpu = metric.cpu;
    result.push({
      pid: typeof metric.pid === 'number' ? metric.pid : -1,
      type: typeof metric.type === 'string' ? metric.type : 'unknown',
      workingSetKb: typeof mem?.workingSetSize === 'number' ? Math.round(mem.workingSetSize) : 0,
      ...(typeof mem?.peakWorkingSetSize === 'number'
        ? { peakWorkingSetKb: Math.round(mem.peakWorkingSetSize) }
        : {}),
      ...(typeof mem?.privateBytes === 'number'
        ? { privateBytesKb: Math.round(mem.privateBytes) }
        : {}),
      ...(typeof cpu?.percentCPUUsage === 'number' && Number.isFinite(cpu.percentCPUUsage)
        ? { cpuPercent: Math.round(cpu.percentCPUUsage * 100) / 100 }
        : {}),
    });
  }
  return result;
}

function serializeDiagnosticLine(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null;
  try {
    let raw = JSON.stringify(item);
    if (!raw) return null;
    if (raw.length > MAX_SERIALIZED_EVENT_CHARS) {
      raw = JSON.stringify({
        ts: Date.now(),
        iso: new Date().toISOString(),
        source: 'main',
        category: 'diagnostics',
        event: 'truncated_event',
        preview: raw.slice(0, 512),
        originalLength: raw.length,
      });
    }
    return `${raw}\n`;
  } catch {
    return null;
  }
}

export interface UiFreezeLogWriterOptions {
  filePath?: string;
  maxBytes?: number;
}

export interface UiFreezeLogWriter {
  readonly filePath: string;
  appendEvents(events: readonly unknown[]): Promise<void>;
  appendMainEvent(category: string, event: string, data?: Record<string, unknown>): Promise<void>;
  flush(): Promise<void>;
}

/**
 * Serialized, non-blocking JSONL log writer with 5MB automatic rotation.
 */
export function createUiFreezeLogWriter(
  options: UiFreezeLogWriterOptions = {},
): UiFreezeLogWriter {
  const filePath = options.filePath ?? resolveUiFreezeDiagnosticsLogPath();
  const rotatedPath = resolveRotatedDiagnosticsLogPath(filePath);
  const maxBytes = Math.max(1024, options.maxBytes ?? UI_FREEZE_DIAG_MAX_BYTES);

  let dirReady = false;
  let writeChain: Promise<void> = Promise.resolve();

  const writePayload = async (payload: string): Promise<void> => {
    try {
      if (!dirReady) {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        dirReady = true;
      }
      const incomingBytes = Buffer.byteLength(payload, 'utf8');
      let currentBytes = 0;
      try {
        const stat = await fs.stat(filePath);
        currentBytes = stat.size;
      } catch {
        currentBytes = 0;
      }
      if (currentBytes > 0 && currentBytes + incomingBytes > maxBytes) {
        try {
          await fs.rm(rotatedPath, { force: true });
        } catch {
          // Ignore rotation cleanup errors.
        }
        try {
          await fs.rename(filePath, rotatedPath);
        } catch {
          // Fall back to truncating if rename fails (e.g., transient Windows lock).
          try {
            await fs.truncate(filePath, 0);
          } catch {
            // Ignore truncate failure; best-effort append follows.
          }
        }
      }
      await fs.appendFile(filePath, payload, 'utf8');
    } catch {
      // Diagnostics persistence must never throw into Electron main.
    }
  };

  const enqueuePayload = (payload: string): Promise<void> => {
    if (!payload) return writeChain;
    writeChain = writeChain.then(() => writePayload(payload), () => writePayload(payload));
    return writeChain;
  };

  const appendEvents = (events: readonly unknown[]): Promise<void> => {
    if (!Array.isArray(events) || events.length === 0) {
      return writeChain;
    }
    const capped = events.length > MAX_BATCH_EVENTS ? events.slice(-MAX_BATCH_EVENTS) : events;
    let payload = '';
    for (const item of capped) {
      const line = serializeDiagnosticLine(item);
      if (line) payload += line;
    }
    return enqueuePayload(payload);
  };

  const appendMainEvent = (
    category: string,
    event: string,
    data?: Record<string, unknown>,
  ): Promise<void> => {
    const now = Date.now();
    const record: UiFreezeLogRecord = {
      ts: now,
      iso: new Date(now).toISOString(),
      source: 'main',
      category,
      event,
      ...(data && Object.keys(data).length > 0 ? { data } : {}),
    };
    const line = serializeDiagnosticLine(record);
    return line ? enqueuePayload(line) : writeChain;
  };

  return {
    filePath,
    appendEvents,
    appendMainEvent,
    flush: () => writeChain,
  };
}

export interface MainWindowDiagnosticsWatchdogTarget {
  isDestroyed(): boolean;
  isVisible?(): boolean;
  isMinimized?(): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  webContents: {
    isDestroyed(): boolean;
    getOSProcessId?(): number;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    off?(event: string, listener: (...args: unknown[]) => void): unknown;
    removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  };
}

export interface MainWindowWatchdogOptions {
  writer: UiFreezeLogWriter;
  getAppMetrics: () => ProcessMetric[];
  pollIntervalMs?: number;
  highWaterMb?: number;
  spikeDeltaMb?: number;
  onLog?: (level: 'warn' | 'error' | 'info', message: string) => void;
}

export interface MainWindowWatchdogHandle {
  pollMemoryNow(): void;
  dispose(): void;
}

function resolveRendererWorkingSetMb(
  metrics: readonly ProcessMetricSnapshot[],
  rendererPid?: number,
): number {
  if (typeof rendererPid === 'number' && rendererPid > 0) {
    const exact = metrics.find((m) => m.pid === rendererPid);
    if (exact) return Math.round((exact.workingSetKb / 1024) * 100) / 100;
  }
  let maxKb = 0;
  for (const m of metrics) {
    if (m.type === 'Tab' || m.type === 'Renderer') {
      if (m.workingSetKb > maxKb) maxKb = m.workingSetKb;
    }
  }
  return Math.round((maxKb / 1024) * 100) / 100;
}

/**
 * Attaches main-window `unresponsive` / `responsive` / `render-process-gone`
 * listeners and a 10s renderer memory watchdog (active window only).
 */
export function attachMainWindowDiagnosticsWatchdog(
  win: MainWindowDiagnosticsWatchdogTarget | BrowserWindow,
  options: MainWindowWatchdogOptions,
): MainWindowWatchdogHandle {
  const target = win as MainWindowDiagnosticsWatchdogTarget;
  const pollIntervalMs = Math.max(500, options.pollIntervalMs ?? MAIN_MEMORY_POLL_INTERVAL_MS);
  const highWaterMb = options.highWaterMb ?? MAIN_RENDERER_HIGH_WATER_MB;
  const spikeDeltaMb = options.spikeDeltaMb ?? MAIN_RENDERER_SPIKE_DELTA_MB;

  let disposed = false;
  let unresponsiveSince: number | null = null;
  let lastRendererMb: number | null = null;
  let lastHighWaterAlertAt = 0;

  const collectMetrics = (): { rendererPid?: number; rendererMb: number; metrics: ProcessMetricSnapshot[] } => {
    let rendererPid: number | undefined;
    try {
      if (!target.isDestroyed() && !target.webContents.isDestroyed()) {
        rendererPid = target.webContents.getOSProcessId?.();
      }
    } catch {
      rendererPid = undefined;
    }
    let metrics: ProcessMetricSnapshot[] = [];
    try {
      metrics = summarizeAppMetrics(options.getAppMetrics());
    } catch {
      metrics = [];
    }
    const rendererMb = resolveRendererWorkingSetMb(metrics, rendererPid);
    return { rendererPid, rendererMb, metrics };
  };

  const onUnresponsive = () => {
    unresponsiveSince = Date.now();
    const snapshot = collectMetrics();
    options.onLog?.('error', `[watchdog] main window unresponsive (renderer=${snapshot.rendererMb}MB)`);
    void options.writer.appendMainEvent('watchdog', 'unresponsive', {
      rendererPid: snapshot.rendererPid,
      rendererWorkingSetMb: snapshot.rendererMb,
      metrics: snapshot.metrics,
    });
  };

  const onResponsive = () => {
    const durationMs = unresponsiveSince !== null ? Math.max(0, Date.now() - unresponsiveSince) : undefined;
    unresponsiveSince = null;
    const snapshot = collectMetrics();
    options.onLog?.('warn', `[watchdog] main window responsive again after ${durationMs ?? 0}ms`);
    void options.writer.appendMainEvent('watchdog', 'responsive', {
      durationMs,
      rendererPid: snapshot.rendererPid,
      rendererWorkingSetMb: snapshot.rendererMb,
      metrics: snapshot.metrics,
    });
  };

  const onRenderProcessGone = (_event: unknown, details: unknown) => {
    const snapshot = collectMetrics();
    const reason =
      details && typeof details === 'object' && 'reason' in details
        ? String(Reflect.get(details, 'reason'))
        : 'unknown';
    const exitCode =
      details && typeof details === 'object' && 'exitCode' in details
        ? Reflect.get(details, 'exitCode')
        : undefined;
    options.onLog?.('error', `[watchdog] render-process-gone reason=${reason} exitCode=${String(exitCode)}`);
    void options.writer.appendMainEvent('watchdog', 'render_process_gone', {
      reason,
      exitCode,
      rendererPid: snapshot.rendererPid,
      rendererWorkingSetMb: snapshot.rendererMb,
      metrics: snapshot.metrics,
    });
  };

  const pollMemoryNow = () => {
    if (disposed || target.isDestroyed()) return;
    try {
      if (target.isMinimized?.() === true || target.isVisible?.() === false) {
        return;
      }
    } catch {
      return;
    }

    const snapshot = collectMetrics();
    const currentMb = snapshot.rendererMb;
    const prevMb = lastRendererMb;
    const deltaMb = prevMb !== null ? Math.round((currentMb - prevMb) * 100) / 100 : 0;
    lastRendererMb = currentMb;

    const now = Date.now();
    const isSpike = prevMb !== null && deltaMb >= spikeDeltaMb;
    const isHighWater = currentMb >= highWaterMb && now - lastHighWaterAlertAt >= 30_000;
    if (isSpike || isHighWater) {
      if (isHighWater) lastHighWaterAlertAt = now;
      options.onLog?.(
        'warn',
        `[watchdog] main_memory_spike renderer=${currentMb}MB delta=${deltaMb}MB`,
      );
      void options.writer.appendMainEvent('watchdog', 'main_memory_spike', {
        reason: isSpike ? 'delta_spike' : 'high_water',
        rendererPid: snapshot.rendererPid,
        rendererWorkingSetMb: currentMb,
        prevRendererWorkingSetMb: prevMb,
        deltaMb,
        metrics: snapshot.metrics,
      });
    }
  };

  // Electron emits `unresponsive` / `responsive` on BrowserWindow (and
  // `render-process-gone` on webContents). Listen on both cleanly without double-counting.
  target.on('unresponsive', onUnresponsive);
  target.on('responsive', onResponsive);
  target.webContents.on('render-process-gone', onRenderProcessGone);

  const timer = setInterval(pollMemoryNow, pollIntervalMs);
  timer.unref?.();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    try {
      const detachWin = target.off?.bind(target) ?? target.removeListener?.bind(target);
      detachWin?.('unresponsive', onUnresponsive);
      detachWin?.('responsive', onResponsive);
      const detachWc =
        target.webContents.off?.bind(target.webContents) ??
        target.webContents.removeListener?.bind(target.webContents);
      detachWc?.('render-process-gone', onRenderProcessGone);
    } catch {
      // Window may already be destroyed.
    }
  };

  target.on('closed', dispose);

  return {
    pollMemoryNow,
    dispose,
  };
}
