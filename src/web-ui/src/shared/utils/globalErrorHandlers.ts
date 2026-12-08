/**
 * Global uncaught error & unhandled rejection capture for webview.log.
 *
 * Logs fatal runtime errors immediately (without waiting for requestAnimationFrame,
 * which pauses in background tabs or before reloads) while applying lightweight
 * fingerprint deduplication and rolling rate limiting to prevent log flooding.
 */

import {
  buildReactCrashLogPayload,
  isMinifiedReactErrorMessage,
} from './reactProductionError';

export interface GlobalErrorLogger {
  error: (message: string, data?: Record<string, unknown>) => void;
  warn?: (message: string, data?: Record<string, unknown>) => void;
}

export interface GlobalErrorHandlerOptions {
  target?: Window;
  logger: GlobalErrorLogger;
  dedupeWindowMs?: number;
  rateWindowMs?: number;
  maxLogsPerWindow?: number;
  now?: () => number;
  isRootEmpty?: () => boolean;
  /** Skip the singleton window flag (used in unit tests). */
  allowReinstall?: boolean;
}

const GLOBAL_HANDLERS_FLAG = '__openbitfun_global_error_handlers_registered__';
const WHITE_SCREEN_LOGGED_FLAG = '__openbitfun_white_screen_crash_logged__';
const DEFAULT_DEDUPE_WINDOW_MS = 5_000;
const DEFAULT_RATE_WINDOW_MS = 10_000;
const DEFAULT_MAX_LOGS_PER_WINDOW = 20;
const MAX_TRACKED_FINGERPRINTS = 128;

export function serializeUnknownError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      stack: err.stack,
    };
  }
  if (err && typeof err === 'object') {
    try {
      const record = err as Record<string, unknown>;
      const summary: Record<string, unknown> = {};
      if (typeof record.name === 'string') summary.name = record.name;
      if (typeof record.message === 'string') summary.message = record.message;
      if (typeof record.stack === 'string') summary.stack = record.stack;
      if (Object.keys(summary).length > 0) return summary;
      return { value: JSON.stringify(err) };
    } catch {
      return { value: String(err) };
    }
  }
  return { value: String(err) };
}

function defaultIsRootEmpty(target: Window): boolean {
  const root = target.document?.getElementById('root');
  if (!root) return true;
  return root.childElementCount === 0;
}

function firstStackLine(stack: unknown): string {
  if (typeof stack !== 'string') return '';
  const lines = stack.split('\n').map(line => line.trim()).filter(Boolean);
  return lines[1] ?? lines[0] ?? '';
}

const BENIGN_BROWSER_ERROR_PATTERNS: readonly RegExp[] = [
  /^ResizeObserver loop completed with undelivered notifications\.?$/i,
  /^ResizeObserver loop limit exceeded\.?$/i,
];

export function isBenignBrowserWindowError(message: string): boolean {
  const trimmed = message.trim();
  return BENIGN_BROWSER_ERROR_PATTERNS.some(pattern => pattern.test(trimmed));
}

function isCriticalResourceElement(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const tagName = String((target as { tagName?: unknown }).tagName ?? '').toUpperCase();
  return tagName === 'SCRIPT' || tagName === 'LINK';
}

export function installGlobalErrorHandlers(options: GlobalErrorHandlerOptions): () => void {
  const target = options.target ?? window;
  const w = target as unknown as Record<string, unknown>;
  if (!options.allowReinstall && w[GLOBAL_HANDLERS_FLAG]) {
    return () => {};
  }
  if (!options.allowReinstall) {
    w[GLOBAL_HANDLERS_FLAG] = true;
  }

  const dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
  const rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
  const maxLogsPerWindow = options.maxLogsPerWindow ?? DEFAULT_MAX_LOGS_PER_WINDOW;
  const now = options.now ?? (() => Date.now());
  const checkRootEmpty = options.isRootEmpty ?? (() => defaultIsRootEmpty(target));
  const { logger } = options;

  const recentFingerprints = new Map<string, { lastLoggedAt: number; suppressedCount: number }>();
  let recentEmitTimestamps: number[] = [];
  let rateLimitNoticeAt = 0;

  const pruneFingerprints = (timestamp: number) => {
    if (recentFingerprints.size <= MAX_TRACKED_FINGERPRINTS) return;
    for (const [key, entry] of recentFingerprints.entries()) {
      if (timestamp - entry.lastLoggedAt >= dedupeWindowMs) {
        recentFingerprints.delete(key);
      }
    }
    while (recentFingerprints.size > MAX_TRACKED_FINGERPRINTS) {
      const oldestKey = recentFingerprints.keys().next().value;
      if (oldestKey === undefined) break;
      recentFingerprints.delete(oldestKey);
    }
  };

  const emitCrash = (
    fingerprint: string,
    payload: { location: string; message: string; data?: Record<string, unknown> },
  ) => {
    const timestamp = now();
    const isWhiteScreen = checkRootEmpty();
    const crashType = isWhiteScreen ? 'white-screen' : 'page-error';

    if (isWhiteScreen && Boolean(w[WHITE_SCREEN_LOGGED_FLAG])) {
      return;
    }

    const existing = recentFingerprints.get(fingerprint);
    if (existing && timestamp - existing.lastLoggedAt < dedupeWindowMs) {
      existing.suppressedCount += 1;
      return;
    }

    const suppressedCount = existing?.suppressedCount ?? 0;

    recentEmitTimestamps = recentEmitTimestamps.filter(ts => timestamp - ts < rateWindowMs);
    if (recentEmitTimestamps.length >= maxLogsPerWindow) {
      if (timestamp - rateLimitNoticeAt >= rateWindowMs) {
        rateLimitNoticeAt = timestamp;
        (logger.warn ?? logger.error)(
          '[CRASH:throttled] Suppressing repeated uncaught errors within rate window',
          {
            location: payload.location,
            maxLogsPerWindow,
            rateWindowMs,
          },
        );
      }
      return;
    }

    recentEmitTimestamps.push(timestamp);
    recentFingerprints.set(fingerprint, { lastLoggedAt: timestamp, suppressedCount: 0 });
    pruneFingerprints(timestamp);

    if (isWhiteScreen) {
      w[WHITE_SCREEN_LOGGED_FLAG] = true;
    }

    logger.error(`[CRASH:${crashType}] Uncaught error`, {
      location: payload.location,
      message: payload.message,
      ...(suppressedCount > 0 ? { suppressedCount } : {}),
      ...payload.data,
    });
  };

  const onWindowError = (event: Event) => {
    if ('message' in event && (event instanceof ErrorEvent || typeof (event as ErrorEvent).message === 'string')) {
      const errorEvent = event as ErrorEvent;
      const msg = errorEvent.message || (errorEvent.error instanceof Error ? errorEvent.error.message : '') || 'window error';
      if (isBenignBrowserWindowError(msg) && !checkRootEmpty()) {
        return;
      }
      const serialized = serializeUnknownError(errorEvent.error);
      const reactExtra = isMinifiedReactErrorMessage(msg)
        ? buildReactCrashLogPayload(errorEvent.error instanceof Error ? errorEvent.error : new Error(msg))
        : undefined;
      const fingerprint = `error|${String(serialized.name ?? '')}|${msg}|${errorEvent.filename ?? ''}|${errorEvent.lineno ?? 0}|${errorEvent.colno ?? 0}`;

      emitCrash(fingerprint, {
        location: 'window:error',
        message: msg,
        data: {
          filename: errorEvent.filename,
          lineno: errorEvent.lineno,
          colno: errorEvent.colno,
          error: serialized,
          ...(reactExtra ? { reactDiagnostics: reactExtra } : {}),
        },
      });
      return;
    }

    // Resource load errors rarely cause a white screen; capture critical assets
    // (script/link) or any failure that coincides with an empty #root.
    const eventTarget = event.target as { tagName?: string; src?: string; href?: string } | null;
    if (!isCriticalResourceElement(eventTarget) && !checkRootEmpty()) {
      return;
    }
    const resourceUrl = eventTarget?.src || eventTarget?.href || '';
    const tagName = eventTarget?.tagName || 'UNKNOWN';
    emitCrash(`resource|${tagName}|${resourceUrl}`, {
      location: 'window:resource-error',
      message: `resource load error (${tagName})`,
      data: {
        tagName,
        src: eventTarget?.src,
        href: eventTarget?.href,
      },
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const serialized = serializeUnknownError(reason);
    const msg = reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : typeof serialized.message === 'string'
          ? serialized.message
          : String(serialized.value ?? 'unhandled rejection');
    const reactExtra = isMinifiedReactErrorMessage(msg)
      ? buildReactCrashLogPayload(reason instanceof Error ? reason : new Error(msg))
      : undefined;
    const fingerprint = `rejection|${String(serialized.name ?? '')}|${msg}|${firstStackLine(serialized.stack)}`;

    emitCrash(fingerprint, {
      location: 'window:unhandledrejection',
      message: msg || 'unhandled rejection',
      data: {
        reason: serialized,
        ...(reactExtra ? { reactDiagnostics: reactExtra } : {}),
      },
    });
  };

  target.addEventListener('error', onWindowError, true);
  target.addEventListener('unhandledrejection', onUnhandledRejection);

  return () => {
    target.removeEventListener('error', onWindowError, true);
    target.removeEventListener('unhandledrejection', onUnhandledRejection);
    if (!options.allowReinstall) {
      delete w[GLOBAL_HANDLERS_FLAG];
    }
  };
}
