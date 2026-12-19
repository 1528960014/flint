/**
 * Bounded total-timeout hard-exit watchdog for the Electron quit path.
 *
 * Root cause being cured (2026-12-17 incident): `will-quit` calls
 * `event.preventDefault()` and the process lifetime is then owned by a pure
 * promise chain that must eventually reach `app.exit(0)`. Any stall anywhere
 * on that chain — a native call blocking the main thread, a dead event loop,
 * a promise that never settles — leaves a windowless zombie `Flint.exe`
 * behind that blocks upgrades and must be killed by hand.
 *
 * Three independent, escalating layers guarantee the process always dies:
 *  L1 (in-process timer, T):    `app.exit(0)`     — Electron forced exit.
 *  L2 (in-process timer, T+5s): `process.exit(0)` — hard Node exit.
 *  L3 (worker thread, T+5s):    `process.kill(pid, 'SIGKILL')` fired from a
 *     thread with its own event loop, so it still triggers while the main
 *     thread is blocked inside a native call (timers L1/L2 cannot fire then).
 *
 * The default budget (30s) deliberately exceeds the legitimate shutdown
 * envelope — daemon `daemon_shutdown` WAL flush (`stopAndWait` grace 3s +
 * force-confirm) and the installer handoff waiter (≤15s) — so a healthy quit
 * is never truncated; the watchdog only fires when the process is truly stuck.
 */

import { Worker } from 'node:worker_threads';

export const QUIT_WATCHDOG_ENV_VAR = 'FLINT_QUIT_WATCHDOG_TIMEOUT_MS';
export const DEFAULT_QUIT_WATCHDOG_TIMEOUT_MS = 30_000;
export const QUIT_WATCHDOG_MIN_TIMEOUT_MS = 1_000;
export const QUIT_WATCHDOG_MAX_TIMEOUT_MS = 300_000;
export const QUIT_WATCHDOG_ESCALATION_EXTRA_MS = 5_000;

/**
 * Resolves the total quit budget. `0` (or any non-positive value) explicitly
 * disables the watchdog — QA escape hatch only, never the default.
 */
export function resolveQuitWatchdogTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[QUIT_WATCHDOG_ENV_VAR]?.trim();
  if (raw === undefined || raw === '') return DEFAULT_QUIT_WATCHDOG_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_QUIT_WATCHDOG_TIMEOUT_MS;
  if (parsed <= 0) return 0;
  return Math.min(
    QUIT_WATCHDOG_MAX_TIMEOUT_MS,
    Math.max(QUIT_WATCHDOG_MIN_TIMEOUT_MS, Math.round(parsed)),
  );
}

/**
 * Self-contained CommonJS worker script (runs with `eval: true`). It parks on
 * one timer and, at the deadline, kills the whole process — `process.kill`
 * with SIGKILL terminates every thread, including a main thread stuck in a
 * native call, then `process.exit(0)` remains as a belt-and-braces fallback.
 */
export function buildQuitWatchdogWorkerScript(): string {
  return [
    `'use strict';`,
    `const { workerData } = require('node:worker_threads');`,
    `const delay = Math.max(1, Number(workerData && workerData.timeoutMs) || 0);`,
    `setTimeout(() => {`,
    `  try { process.kill(process.pid, 'SIGKILL'); } catch (_) {}`,
    `  try { process.exit(0); } catch (_) {}`,
    `}, delay);`,
  ].join('\n');
}

export interface QuitWatchdogWorker {
  terminate(): unknown;
}

export interface QuitWatchdogOptions {
  /** Total quit budget in ms (default resolved from the environment). */
  timeoutMs?: number;
  /** Diagnostic sink; keep it synchronous so evidence survives a hard exit. */
  log?: (message: string) => void;
  /** L1 escalation (default: hard Node exit; main.ts injects `app.exit(0)`). */
  exitNow?: () => void;
  /** L2 escalation (default: `process.exit(0)`). */
  hardExit?: () => void;
  /** Injectable worker spawner (tests stub this to avoid real threads). */
  spawnWorker?: (
    script: string,
    timeoutMs: number,
  ) => QuitWatchdogWorker | null | undefined;
}

export interface QuitWatchdogHandle {
  /** Arms the watchdog; idempotent. A disabled budget (0ms) is a no-op. */
  arm(reason?: string): void;
  /** Cancels all escalations (tests only; production relies on process death). */
  disarm(): void;
  readonly armed: boolean;
  readonly timeoutMs: number;
}

export function createQuitWatchdog(options: QuitWatchdogOptions = {}): QuitWatchdogHandle {
  const timeoutMs = options.timeoutMs ?? resolveQuitWatchdogTimeoutMs();
  const log = options.log ?? (() => {});
  const exitNow = options.exitNow ?? (() => process.exit(0));
  const hardExit = options.hardExit ?? (() => process.exit(0));
  const spawnWorker = options.spawnWorker ?? defaultSpawnWorker;

  let armed = false;
  let worker: QuitWatchdogWorker | null = null;
  let exitTimer: NodeJS.Timeout | null = null;
  let hardExitTimer: NodeJS.Timeout | null = null;

  const stage1 = (): void => {
    exitTimer = null;
    log(
      `[flint:quit] WATCHDOG: shutdown exceeded ${timeoutMs}ms; forcing app.exit(0)`,
    );
    try {
      exitNow();
    } catch (error) {
      log(`[flint:quit] WATCHDOG: app.exit threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const stage2 = (): void => {
    hardExitTimer = null;
    log('[flint:quit] WATCHDOG: process survived app.exit; calling process.exit(0)');
    try {
      hardExit();
    } catch (error) {
      log(`[flint:quit] WATCHDOG: process.exit threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  function defaultSpawnWorker(script: string, hardKillMs: number): QuitWatchdogWorker | null {
    try {
      return new Worker(script, { eval: true, workerData: { timeoutMs: hardKillMs } });
    } catch (error) {
      log(
        `[flint:quit] WATCHDOG: worker-thread killer unavailable (${
          error instanceof Error ? error.message : String(error)
        }); relying on in-process timers`,
      );
      return null;
    }
  }

  return {
    get armed() {
      return armed;
    },
    get timeoutMs() {
      return timeoutMs;
    },
    arm(reason = 'shutdown') {
      if (armed || timeoutMs <= 0) return;
      armed = true;
      const hardKillMs = timeoutMs + QUIT_WATCHDOG_ESCALATION_EXTRA_MS;
      try {
        worker = spawnWorker(buildQuitWatchdogWorkerScript(), hardKillMs) ?? null;
      } catch (error) {
        // An injectable or platform spawner must never break the quit path;
        // the L1/L2 in-process timers remain armed either way.
        log(
          `[flint:quit] WATCHDOG: worker-thread killer unavailable (${
            error instanceof Error ? error.message : String(error)
          }); relying on in-process timers`,
        );
        worker = null;
      }
      exitTimer = setTimeout(stage1, timeoutMs);
      hardExitTimer = setTimeout(stage2, hardKillMs);
      // The live worker thread (and Electron's message pump) keeps the loop
      // alive; unref'd timers must never delay an otherwise-healthy exit.
      exitTimer.unref?.();
      hardExitTimer.unref?.();
      log(
        `[flint:quit] quit watchdog armed (${reason}): app.exit at ${timeoutMs}ms, hard kill at ${hardKillMs}ms`,
      );
    },
    disarm() {
      armed = false;
      if (exitTimer !== null) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
      if (hardExitTimer !== null) {
        clearTimeout(hardExitTimer);
        hardExitTimer = null;
      }
      const w = worker;
      worker = null;
      if (w) {
        try {
          w.terminate();
        } catch {
          // Process death is imminent either way.
        }
      }
    },
  };
}
