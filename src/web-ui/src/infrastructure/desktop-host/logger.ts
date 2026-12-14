import {
  getDesktopHostBridge,
  isDesktopHostRuntime,
  isElectronDesktopHost,
  isTauriDesktopHost,
} from './runtime';
import type { DesktopHostLog } from './types';

type TauriLogModule = typeof import('@tauri-apps/plugin-log');
let tauriLogModule: TauriLogModule | null = null;
let tauriLogPromise: Promise<TauriLogModule> | null = null;

function loadTauriLog(): Promise<TauriLogModule> {
  if (!tauriLogPromise) {
    tauriLogPromise = import('@tauri-apps/plugin-log').then(mod => {
      tauriLogModule = mod;
      return mod;
    });
  }
  return tauriLogPromise;
}

export type DesktopHostLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

function getElectronLogBridge(): DesktopHostLog | undefined {
  return getDesktopHostBridge()?.log;
}

function isTauriLogAvailable(): boolean {
  return !isElectronDesktopHost() && isTauriDesktopHost();
}

/**
 * Returns true when a native desktop host log sink (Electron preload or Tauri
 * plugin-log) is available in the current window environment.
 */
export function hasDesktopHostLogSink(): boolean {
  return Boolean(getElectronLogBridge()) || isTauriLogAvailable();
}

/**
 * Returns true when running inside a desktop host runtime (Electron or Tauri),
 * used for default console-forward severity thresholds.
 */
export function isDesktopLogHostRuntime(): boolean {
  return isDesktopHostRuntime();
}

/**
 * Emit a formatted log line to the active desktop host sink (Electron preload
 * log bridge or `@tauri-apps/plugin-log`).
 *
 * Returns `true` when a native desktop log sink accepted the message, or
 * `false` when no native sink is active (or Electron's sink threw) so callers
 * can fall back to `console.*`.
 */
export function emitDesktopHostLog(
  level: DesktopHostLogLevel,
  message: string,
): boolean {
  const electronLog = getElectronLogBridge();
  if (electronLog) {
    try {
      switch (level) {
        case 'trace':
          electronLog.trace?.(message);
          break;
        case 'debug':
          electronLog.debug?.(message);
          break;
        case 'info':
          electronLog.info?.(message);
          break;
        case 'warn':
          electronLog.warn?.(message);
          break;
        case 'error':
          electronLog.error?.(message);
          break;
      }
      return true;
    } catch {
      return false;
    }
  }

  if (!isTauriLogAvailable()) {
    return false;
  }

  // Fire and forget - don't await to avoid blocking; dynamically load Tauri
  // plugin-log on first Tauri use so Electron/Web startup stays Tauri-free.
  if (tauriLogModule) {
    void tauriLogModule[level](message).catch(() => {});
  } else {
    void loadTauriLog()
      .then(mod => mod[level](message))
      .catch(() => {});
  }
  return true;
}
