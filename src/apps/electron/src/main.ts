import {
  app,
  session,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerSaveBlocker,
  screen,
  shell,
  type BrowserWindowConstructorOptions,
  type MenuItemConstructorOptions,
  type MessageBoxOptions,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from 'electron';
import fsSync from 'node:fs';
import {
  cancelArmedWaiter,
  defaultUpdateLogPath,
  handOffInstaller,
  handOffMacOsAppReplace,
  handOffPortableReplace,
  resolveWritableMacOsAppBundle,
  resolveWritablePortableExecutable,
} from './installerHandoff.ts';
import {
  detectUserDataInsideInstallDir,
  formatInstallDirGuardBlockDialog,
} from './installDirGuard.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonRpcError, FlintDaemonClient, safeDiagnosticData, safeDiagnosticText } from './daemonClient.ts';
import {
  IPC_CHANNELS,
  type HostEventEnvelope,
  type MonitorWorkAreaPayload,
  type OpenAuxiliaryWindowPayload,
  type TransportInvokeResponse,
  type WindowBoundsPayload,
  type WindowCoordinateUnit,
  type WindowCorner,
  type WindowGeometryPayload,
  type WindowPositionPayload,
  type WindowResizeDirection,
  type WindowSizePayload,
  type WindowTitleBarStyle,
} from './protocol.ts';
import { notificationMode, NotificationOverlay } from './notificationOverlay.ts';
import { createFlintTray, resolveTrayStrings, type FlintTrayController } from './tray.ts';
import { openPassiveDesktopCard } from './passiveDesktopCard.ts';
import {
  encodeBootstrapArg,
  loadStartupBootstrapState,
  syncLegacyThemesDirectory,
  type StartupHostSideEffects,
} from './startupBootstrap.ts';
import { createQuitWatchdog, resolveQuitWatchdogTimeoutMs } from './quitWatchdog.ts';
import {
  DESKTOP_CARD_WINDOW_PREFIX,
  DISPLAY_FRAME_INTERVAL_MAX_MS,
  DISPLAY_FRAME_INTERVAL_MIN_MS,
  FlintWindowManager,
  handleFlintPreviewProtocolRequest,
  type DaemonInvokeFn,
  MAIN_WINDOW_LABEL,
  registerFlintAppProtocolHandler,
  registerFlintAppSchemePrivileges,
  resolveAppIconPath,
  resolveDisplayFrameIntervalMs,
  resolveFlintDataDir,
  resolveSparksRootDir,
  resolveUiTrack,
  SPARK_PIP_WINDOW_LABEL,
  validSparkId,
  type UiTrack,
} from './windows.ts';
import {
  runSparkLocalStorageMigration,
  type SparkLocalStorageMigrationReport,
} from './sparkIdbMigration.ts';
import { attachWindowBoundsPersistence, loadPersistedWindowBounds } from './windowState.ts';
import {
  attachMainWindowDiagnosticsWatchdog,
  createUiFreezeLogWriter,
  type MainWindowWatchdogHandle,
  type UiFreezeLogWriter,
} from './diagnosticsWatchdog.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const SMOKE_TEST_TIMEOUT_MS = 20_000;
const FS_READ_DIR_STAT_BATCH_SIZE = 64;
export {
  DISPLAY_FRAME_INTERVAL_MIN_MS,
  DISPLAY_FRAME_INTERVAL_MAX_MS,
  resolveDisplayFrameIntervalMs,
};
export const MAIN_WINDOW_SHOW_FALLBACK_MS = 1_500;
const TRAY_STARTUP_FALLBACK_MS = 5_000;
const electronProcessStartMs = Date.now();
const quitWatchdogTimeoutMs = resolveQuitWatchdogTimeoutMs(process.env);

export interface RevealableWindowLike {
  once(event: 'ready-to-show' | 'closed', listener: () => void): unknown;
  isDestroyed(): boolean;
  isVisible(): boolean;
  maximize(): void;
  show(): void;
}

/**
 * Reveals the main BrowserWindow as soon as Chromium emits `ready-to-show`,
 * with a bounded native fallback timer so a delayed or missed `ready-to-show`
 * never leaves the window hidden until the renderer's 10s startup watchdog fires.
 */
export function attachMainWindowReveal(
  win: RevealableWindowLike,
  options?: {
    maximized?: boolean;
    hidden?: boolean;
    fallbackMs?: number;
    onRevealed?: (trigger: 'ready-to-show' | 'fallback-timer') => void;
  },
): () => void {
  if (options?.hidden) {
    return () => {};
  }

  let revealed = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const clearFallbackTimer = (): void => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const reveal = (trigger: 'ready-to-show' | 'fallback-timer'): void => {
    if (revealed) return;
    revealed = true;
    clearFallbackTimer();
    if (win.isDestroyed()) return;
    if (options?.maximized) {
      win.maximize();
    }
    if (!win.isVisible()) {
      win.show();
    }
    options?.onRevealed?.(trigger);
  };

  win.once('ready-to-show', () => reveal('ready-to-show'));
  win.once('closed', () => {
    revealed = true;
    clearFallbackTimer();
  });

  const fallbackMs = options?.fallbackMs ?? MAIN_WINDOW_SHOW_FALLBACK_MS;
  if (fallbackMs > 0) {
    fallbackTimer = setTimeout(() => reveal('fallback-timer'), fallbackMs);
    fallbackTimer.unref?.();
  }

  return clearFallbackTimer;
}

const VALID_RESIZE_DIRECTIONS = new Set<WindowResizeDirection>([
  'North',
  'South',
  'East',
  'West',
  'NorthEast',
  'NorthWest',
  'SouthEast',
  'SouthWest',
]);

const isSmokeTestMode =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  (process.argv.includes('--flint-smoke-test') || process.env.FLINT_ELECTRON_SMOKE === '1');

const sandboxUserDataDir = resolveSandboxUserDataDir(process.env);
const isHiddenSandboxWindow = sandboxUserDataDir !== null && process.env.FLINT_ELECTRON_QA_HEADLESS === '1';

let mainWindow: BrowserWindow | null = null;
let trayController: FlintTrayController | null = null;
let preventSleepBlockerId: number | null = null;
// Windows 更新前置预备状态：用于防重入与 before-quit 取消退出时回收 Waiter。
let updateApplyInFlight = false;
let armedUpdateWaiterPid: number | null = null;

function cancelArmedUpdateWaiter(reason: string): void {
  const pid = armedUpdateWaiterPid;
  armedUpdateWaiterPid = null;
  updateApplyInFlight = false;
  if (pid !== null) {
    const killed = cancelArmedWaiter(pid);
    appendElectronMainLogLineSync(
      'info',
      `[flint:update] Cancelled armed update waiter PID ${pid} (reason=${reason}, killed=${killed})`,
    );
  }
}
// before-quit starts a cancellable close; will-quit is the first point at
// which Electron guarantees that every renderer accepted its beforeunload.
export const DEFAULT_MAIN_CLOSE_STALL_MS = 8_000;
export type MainCloseStallStage = 'retry' | 'destroy-crashed' | 'destroy';

export function createQuitLifecycle(host: {
  quit: () => void;
  cleanup: () => Promise<void>;
  exit: (restart: boolean) => void;
  /** Bounded hard-exit watchdog, armed once the quit becomes irreversible. */
  watchdog?: { arm(reason?: string): void };
  /** Synchronous diagnostic sink; evidence must survive a forced exit. */
  log?: (message: string) => void;
  /** Per-stage bound for the main-close stall fallback (default 8s). */
  mainCloseStallMs?: number;
  /** Bounded fallback when the main renderer stalls/crashes during before-quit. */
  onMainCloseStall?: (closeMain: () => void, stage: MainCloseStallStage) => void;
}) {
  let phase: 'running' | 'requested' | 'checking-main' | 'closing' | 'cleanup' = 'running';
  let restart = false;
  let afterCleanup: (() => Promise<void>) | undefined;
  let mainCloseStallTimer: NodeJS.Timeout | null = null;

  const clearMainCloseStall = (): void => {
    if (mainCloseStallTimer !== null) {
      clearTimeout(mainCloseStallTimer);
      mainCloseStallTimer = null;
    }
  };

  const armMainCloseStall = (closeMain: () => void): void => {
    clearMainCloseStall();
    const onStall = host.onMainCloseStall;
    if (!onStall) return;
    const stageMs = Math.max(1_000, host.mainCloseStallMs ?? DEFAULT_MAIN_CLOSE_STALL_MS);
    const fire = (stage: MainCloseStallStage): void => {
      mainCloseStallTimer = null;
      if (phase !== 'checking-main') return;
      host.log?.(
        `[flint:quit] main window close stalled (stage=${stage}); renderer may be hung or crashed`,
      );
      try {
        onStall(closeMain, stage);
      } catch (error) {
        host.log?.(
          `[flint:quit] main close stall handler failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (stage === 'retry') {
        mainCloseStallTimer = setTimeout(() => fire('destroy-crashed'), stageMs);
      } else if (stage === 'destroy-crashed') {
        mainCloseStallTimer = setTimeout(() => fire('destroy'), stageMs);
      }
      // The terminal 'destroy' stage re-arms nothing; stay null-safe.
      mainCloseStallTimer?.unref();
    };
    mainCloseStallTimer = setTimeout(() => fire('retry'), stageMs);
    mainCloseStallTimer?.unref();
  };

  return {
    get closingWindows() { return phase === 'checking-main' || phase === 'closing' || phase === 'cleanup'; },
    get committed() { return phase === 'cleanup'; },
    request(relaunch = false, onConfirmedQuit?: () => Promise<void>) {
      if (phase !== 'running') return;
      phase = 'requested';
      restart = relaunch;
      afterCleanup = onConfirmedQuit;
      // Deliver the IPC response before the first window can close.
      setImmediate(() => { if (phase === 'requested') host.quit(); });
    },
    beforeQuit(event: { preventDefault(): void }, closeMain: (() => void) | null) {
      if (phase === 'closing' || phase === 'cleanup') return;
      if (!closeMain) {
        phase = 'closing';
        return;
      }
      // app.quit() otherwise closes auxiliary windows before a dirty main
      // renderer has even received beforeunload. Let only its owner close first.
      event.preventDefault();
      if (phase === 'checking-main') return;
      phase = 'checking-main';
      // A renderer that never answers beforeunload (e.g. crashed) must not
      // hold the quit hostage forever; arm the bounded stall fallback.
      armMainCloseStall(closeMain);
      setImmediate(() => { if (phase === 'checking-main') closeMain(); });
    },
    mainClosed() {
      clearMainCloseStall();
      if (phase !== 'checking-main') return;
      phase = 'closing';
      setImmediate(() => { if (phase === 'closing') host.quit(); });
    },
    onUnloadVeto(event: { preventDefault(): void }, confirmDiscard: () => boolean) {
      if (phase !== 'closing' && phase !== 'checking-main') return;
      let discard = false;
      try {
        discard = confirmDiscard();
      } catch (error) {
        console.warn('[flint:quit] Could not confirm discard; keeping the window open:', error);
      } finally {
        if (discard) {
          // For will-prevent-unload, preventDefault overrides the renderer's veto.
          event.preventDefault();
        } else {
          clearMainCloseStall();
          phase = 'running';
          restart = false;
          afterCleanup = undefined;
        }
      }
    },
    async willQuit(event: { preventDefault(): void }) {
      event.preventDefault();
      if (phase === 'cleanup') return;
      phase = 'cleanup';
      clearMainCloseStall();
      host.log?.(`[flint:quit] will-quit received; shutdown committed (restart=${restart})`);
      // From here on the process lifetime is owned by this async chain plus
      // the watchdog; preventDefault'ed will-quit will not fire again.
      host.watchdog?.arm('will-quit cleanup committed');
      try {
        await host.cleanup();
        host.log?.('[flint:quit] host cleanup settled; running post-exit handoff');
        await afterCleanup?.();
        host.log?.('[flint:quit] post-exit handoff settled');
      } catch (error) {
        host.log?.(
          `[flint:quit] shutdown or post-exit handoff failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        console.warn('[flint:quit] Shutdown or post-exit handoff failed:', error);
      } finally {
        afterCleanup = undefined;
        host.log?.(`[flint:quit] shutdown sequence settled; exiting (restart=${restart})`);
        host.exit(restart);
      }
    },
  };
}

const quitWatchdog = createQuitWatchdog({
  timeoutMs: quitWatchdogTimeoutMs,
  // Forced-exit evidence must survive process death: log synchronously.
  log: message => appendElectronMainLogLineSync('warn', message),
  exitNow: () => app.exit(0),
  hardExit: () => process.exit(0),
});

const quitLifecycle = createQuitLifecycle({
  quit: () => app.quit(),
  cleanup: () => cleanupProcessResourcesAsync(),
  exit: restart => {
    if (restart) app.relaunch();
    appendElectronMainLogLineSync('info', `[flint:quit] calling app.exit(0) (relaunch=${restart})`);
    app.exit(0);
  },
  watchdog: quitWatchdog,
  log: message => appendElectronMainLogLineSync('info', message),
  onMainCloseStall: (closeMain, stage) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    if (stage === 'retry') {
      // One polite retry; a busy renderer may simply need another turn.
      closeMain();
      return;
    }
    if (stage === 'destroy-crashed') {
      // A crashed renderer can never answer beforeunload (and cannot be showing
      // a user dialog), so destroying it can never race a user decision.
      if (win.webContents.isCrashed()) win.destroy();
      return;
    }
    // Last resort: a renderer hung for 3x the stall bound is holding the quit
    // hostage forever; force-close it so 'closed' can complete the lifecycle.
    win.destroy();
  },
});
let isMainWindowTransientGeometry = false;
let pendingTrayUnreadCount = 0;
let currentAppLocale = 'zh-CN';
let restoreMaximizedAfterFullscreen = false;

interface ActiveDragState {
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

const activeUiTrack: UiTrack = resolveUiTrack(process.env, process.argv);
const activeWindowDrags = new WeakMap<BrowserWindow, ActiveDragState>();
const windowManager = new FlintWindowManager(undefined, activeUiTrack);
const notificationOverlay = new NotificationOverlay({
  mode: notificationMode(isSmokeTestMode, sandboxUserDataDir !== null),
  activate: () => {
    const target = resolveMainWindowTarget();
    if (quitLifecycle.committed || !target || target.isDestroyed()) return;
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
  },
});
let uiFreezeDiagnosticsWriter: UiFreezeLogWriter | null = null;
let mainWindowDiagnosticsWatchdog: MainWindowWatchdogHandle | null = null;

function getUiFreezeDiagnosticsWriter(): UiFreezeLogWriter {
  if (!uiFreezeDiagnosticsWriter) {
    uiFreezeDiagnosticsWriter = createUiFreezeLogWriter();
  }
  return uiFreezeDiagnosticsWriter;
}

// ─── Exported Pure Helpers (also covered by unit tests) ───────────────────────

export function resolveSandboxUserDataDir(env: NodeJS.ProcessEnv): string | null {
  const userData = env.FLINT_ELECTRON_USER_DATA_DIR?.trim();
  if (!userData) return null;
  for (const key of ['FLINT_DATA_DIR', 'FLINT_CONFIG_PATH', 'FLINT_HOME_DIR'] as const) {
    if (!path.isAbsolute(env[key]?.trim() ?? '')) {
      throw new Error(`${key} must be absolute when FLINT_ELECTRON_USER_DATA_DIR is set`);
    }
  }
  if (!path.isAbsolute(userData)) {
    throw new Error('FLINT_ELECTRON_USER_DATA_DIR must be absolute');
  }
  return userData;
}

export async function mapInBatches<T, R>(
  items: readonly T[],
  batchSize: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const safeBatchSize = Math.max(1, Math.floor(batchSize));
  const results: R[] = new Array(items.length);
  for (let start = 0; start < items.length; start += safeBatchSize) {
    const end = Math.min(start + safeBatchSize, items.length);
    const slice: Array<Promise<R>> = [];
    for (let i = start; i < end; i += 1) {
      slice.push(mapper(items[i], i));
    }
    const batchResults = await Promise.all(slice);
    for (let i = 0; i < batchResults.length; i += 1) {
      results[start + i] = batchResults[i];
    }
  }
  return results;
}

export function validatePathJoinParts(parts: unknown): string[] {
  if (!Array.isArray(parts)) {
    throw new TypeError('path.join requires an array of path segments');
  }
  for (let i = 0; i < parts.length; i += 1) {
    if (typeof parts[i] !== 'string') {
      throw new TypeError(`path.join segment at index ${i} must be a string`);
    }
  }
  return parts as string[];
}

export interface OpenDialogPayload {
  title?: string;
  defaultPath?: string;
  directory?: boolean;
  multiple?: boolean;
  canCreateDirectories?: boolean;
  filters?: Array<{ name: string; extensions: string[] }>;
}

export interface SaveDialogPayload {
  title?: string;
  defaultPath?: string;
  canCreateDirectories?: boolean;
  filters?: Array<{ name: string; extensions: string[] }>;
}

export interface MessageDialogPayload {
  title?: string;
  kind?: 'info' | 'warning' | 'error';
  okLabel?: string;
}

export function buildSaveDialogOptions(options?: SaveDialogPayload): SaveDialogOptions {
  const properties: NonNullable<SaveDialogOptions['properties']> = [];
  if (options?.canCreateDirectories) {
    properties.push('createDirectory');
  }
  return {
    title: options?.title,
    defaultPath: options?.defaultPath,
    filters: options?.filters,
    ...(properties.length > 0 ? { properties } : {}),
  };
}

export function extractDaemonErrorInfo(error: unknown): {
  error: string;
  code?: number | string;
  data?: unknown;
} {
  const message = safeDiagnosticText(error instanceof Error ? error.message : String(error));
  if (error instanceof DaemonRpcError) {
    return {
      error: message,
      code: error.code,
      ...(error.data !== undefined ? { data: error.data } : {}),
    };
  }
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    const code =
      typeof rec.code === 'number' || typeof rec.code === 'string' ? rec.code : undefined;
    const data = 'data' in rec ? safeDiagnosticData(rec.data) : undefined;
    return {
      error: message,
      ...(code !== undefined ? { code } : {}),
      ...(data !== undefined ? { data } : {}),
    };
  }
  return { error: message };
}

export function isExpectedQuietInvokeError(
  command: string,
  args: unknown,
  message: string,
  _code?: number | string,
  data?: unknown,
): boolean {
  if (message.includes('Config path not found:')) {
    return true;
  }
  if (command === 'get_config') {
    const req = unwrapRequestRecord(args);
    if (req.skipRetryOnNotFound && /config path.*not found/i.test(message)) {
      return true;
    }
  }
  // 历史会话中已清理的操作摘要属于预期缺失，避免主进程重复打 warn 刷屏
  if (command === 'get_operation_summary' && /operation not found/i.test(message)) {
    return true;
  }
  // 仅在显式助理引导探测上下文（assistantBootstrapProbe: true）且目标为大写 BOOTSTRAP.md 时静默缺失错误；
  // 覆盖 read_file_content 与 get_file_metadata（消除 exists -> metadata TOCTOU 窗口），同时不静默普通代码仓库或权限/IO 错误。
  if (command === 'read_file_content' || command === 'get_file_metadata') {
    const req = unwrapRequestRecord(args);
    const targetPath =
      command === 'read_file_content'
        ? (typeof req.filePath === 'string' ? req.filePath : '')
        : (typeof req.path === 'string' ? req.path : '');
    if (req.assistantBootstrapProbe === true && /(?:^|[\\/])BOOTSTRAP\.md$/.test(targetPath)) {
      // 剔除包含 BOOTSTRAP.md 的路径片段（兼容 SSH 前缀报文 "Remote file does not exist: /.../BOOTSTRAP.md"
      // 与后缀报文 "Failed to read '/abs/ENOENT/BOOTSTRAP.md': Permission denied"），防止路径内 ENOENT 误匹配
      let reason = message
        .replace(/(['"])[^'"]*BOOTSTRAP\.md\1/g, '')
        .replace(/(?:[A-Za-z]:)?(?:[\\/][^\r\n:'"]*)*[\\/]?BOOTSTRAP\.md/g, '');
      for (const variant of new Set([targetPath, targetPath.replace(/\\/g, '/'), targetPath.replace(/\//g, '\\')])) {
        if (variant) reason = reason.split(variant).join('');
      }
      if (
        !/permission denied|access is denied|\beacces\b|\beperm\b|os error (?:5|13)\b/i.test(reason) &&
        /does not exist|no such file|file not found|cannot find the file|os error 2\b|\benoent\b/i.test(reason)
      ) {
        return true;
      }
    }
  }
  if (command.startsWith('get_external_source_')) {
    if (
      data &&
      typeof data === 'object' &&
      (data as Record<string, unknown>).code === 'host_unavailable'
    ) {
      return true;
    }
  }
  return false;
}

export function computeMoveBounds(
  startBounds: { x: number; y: number; width: number; height: number },
  deltaX: number,
  deltaY: number,
): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.round(startBounds.x + deltaX),
    y: Math.round(startBounds.y + deltaY),
    width: startBounds.width,
    height: startBounds.height,
  };
}

export function computeResizeBounds(
  direction: WindowResizeDirection,
  startBounds: { x: number; y: number; width: number; height: number },
  deltaX: number,
  deltaY: number,
  minWidth: number,
  minHeight: number,
): { x: number; y: number; width: number; height: number } {
  const effectiveMinW = Math.max(80, minWidth);
  const effectiveMinH = Math.max(60, minHeight);

  let { x, y, width, height } = startBounds;
  const right = startBounds.x + startBounds.width;
  const bottom = startBounds.y + startBounds.height;

  if (direction.includes('East')) {
    width = Math.max(effectiveMinW, startBounds.width + deltaX);
  }
  if (direction.includes('South')) {
    height = Math.max(effectiveMinH, startBounds.height + deltaY);
  }
  if (direction.includes('West')) {
    const nextWidth = Math.max(effectiveMinW, startBounds.width - deltaX);
    x = right - nextWidth;
    width = nextWidth;
  }
  if (direction.includes('North')) {
    const nextHeight = Math.max(effectiveMinH, startBounds.height - deltaY);
    y = bottom - nextHeight;
    height = nextHeight;
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export interface DesktopCardChangedEventPayload {
  cardId: string;
  deleted: boolean;
  card?: {
    id?: string;
    title?: string;
    visible?: boolean;
    alwaysOnTop?: boolean;
    always_on_top?: boolean;
    size?: { width?: number; height?: number };
    position?: { x?: number; y?: number };
  } | null;
}

export function parseDesktopCardChangedPayload(
  payload: unknown,
): DesktopCardChangedEventPayload | null {
  const rec = asPlainRecord(payload);
  if (!rec) return null;
  const rawCardId =
    typeof rec.cardId === 'string'
      ? rec.cardId
      : typeof rec.card_id === 'string'
        ? rec.card_id
        : '';
  const cardId = rawCardId.trim();
  if (!cardId || !/^[A-Za-z0-9_-]{1,64}$/.test(cardId)) {
    return null;
  }
  const deleted = Boolean(rec.deleted);
  const card = asPlainRecord(rec.card) as DesktopCardChangedEventPayload['card'] | null;
  return { cardId, deleted, card };
}

export function extractSafeUpdateReleaseUrl(payload: unknown): string | null {
  const rec = asPlainRecord(payload);
  if (!rec) return null;
  const raw =
    typeof rec.releaseUrl === 'string'
      ? rec.releaseUrl
      : typeof rec.htmlUrl === 'string'
        ? rec.htmlUrl
        : '';
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      parsed.host.toLowerCase() === 'github.com' && !parsed.username && !parsed.password &&
      /^\/[\w.-]+\/[\w.-]+\/releases(?:\/tag\/[^/]+)?\/?$/.test(parsed.pathname)
    ) {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export type AppUpdateApplyAction =
  | { kind: 'blocked-unpacked-direct'; releaseUrl: string | null }
  | { kind: 'launch-installer'; assetPath: string; sha256: string }
  | { kind: 'replace-portable'; assetPath: string; sha256: string; targetExePath: string }
  | {
      kind: 'replace-macos-app';
      assetPath: string;
      sha256: string;
      targetAppPath: string;
      artifactKind: 'dmg' | 'archive';
    }
  | { kind: 'open-package'; assetPath: string }
  | { kind: 'reveal-package'; assetPath: string }
  | { kind: 'open-release-url'; releaseUrl: string }
  | { kind: 'noop'; reason: string };

export interface PlanAppUpdateApplyOptions {
  isFileSync?: (targetPath: string) => boolean;
  portableTargetExePath?: string | null;
  macOsTargetAppPath?: string | null;
}

function defaultIsFileSync(targetPath: string): boolean {
  try {
    return fsSync.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function extractNonEmptyString(
  rec: Record<string, unknown> | null,
  staged: Record<string, unknown> | null,
  keys: readonly string[],
): string | null {
  for (const source of [rec, staged]) {
    if (!source) continue;
    for (const key of keys) {
      const val = source[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return null;
}

export function planAppUpdateApplyAction(
  payload: unknown,
  options: PlanAppUpdateApplyOptions = {},
): AppUpdateApplyAction {
  const rec = asPlainRecord(payload);
  if (rec && '__openbitfunSourceDeviceId' in rec) return { kind: 'noop', reason: 'Updater is controller-local' };
  const staged = asPlainRecord(rec?.staged);
  const releaseUrl = extractSafeUpdateReleaseUrl(rec) ?? extractSafeUpdateReleaseUrl(staged);
  const installMode = extractNonEmptyString(rec, staged, ['installMode', 'install_mode']);

  if (installMode === 'unpacked-direct') {
    return { kind: 'blocked-unpacked-direct', releaseUrl };
  }

  const sha256 = staged?.binarySha256;
  if (staged?.checksumVerified !== true || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
    return releaseUrl ? { kind: 'open-release-url', releaseUrl }
      : { kind: 'noop', reason: 'No publisher-verified staged update' };
  }

  const stageDir = extractNonEmptyString(null, staged, ['stageDir', 'stage_dir']);
  const assetPath = extractNonEmptyString(null, staged, ['assetPath', 'asset_path']);
  const isFileSync = options.isFileSync ?? defaultIsFileSync;

  if (stageDir && assetPath && path.isAbsolute(stageDir) && path.isAbsolute(assetPath)) {
    const resolvedStageDir = path.resolve(stageDir);
    const resolvedAssetPath = path.resolve(assetPath);
    const rel = path.relative(resolvedStageDir, resolvedAssetPath);
    const safelyContained =
      rel.length > 0 &&
      rel !== '.' &&
      !rel.startsWith('..') &&
      !path.isAbsolute(rel);

    if (safelyContained && isFileSync(resolvedAssetPath)) {
      const applyMode = extractNonEmptyString(null, staged, ['applyMode', 'apply_mode']);
      const artifactKind = extractNonEmptyString(null, staged, ['artifactKind', 'artifact_kind']);
      const ext = path.extname(resolvedAssetPath).toLowerCase();

      if (applyMode === 'launch-installer' || artifactKind === 'nsis-installer') {
        if (applyMode === 'launch-installer' && artifactKind === 'nsis-installer' &&
            installMode !== 'portable' && /-setup\.exe$/i.test(path.basename(resolvedAssetPath))) {
          return { kind: 'launch-installer', assetPath: resolvedAssetPath, sha256 };
        }
        return releaseUrl ? { kind: 'open-release-url', releaseUrl }
          : { kind: 'noop', reason: 'Inconsistent installer metadata' };
      }
      if (
        artifactKind === 'portable-exe' &&
        installMode === 'portable' &&
        /-portable\.exe$/i.test(path.basename(resolvedAssetPath)) &&
        typeof options.portableTargetExePath === 'string' &&
        options.portableTargetExePath.trim().length > 0
      ) {
        return {
          kind: 'replace-portable',
          assetPath: resolvedAssetPath,
          sha256,
          targetExePath: options.portableTargetExePath.trim(),
        };
      }
      if (
        (applyMode === 'open-package' || artifactKind === 'dmg' || artifactKind === 'archive') &&
        (ext === '.dmg' || ext === '.zip' || ext === '.gz' || ext === '.tgz')
      ) {
        if (
          (ext === '.dmg' || ext === '.zip') &&
          typeof options.macOsTargetAppPath === 'string' &&
          options.macOsTargetAppPath.trim().length > 0
        ) {
          return {
            kind: 'replace-macos-app',
            assetPath: resolvedAssetPath,
            sha256,
            targetAppPath: options.macOsTargetAppPath.trim(),
            artifactKind: ext === '.dmg' ? 'dmg' : 'archive',
          };
        }
        return { kind: 'open-package', assetPath: resolvedAssetPath };
      }
      return { kind: 'reveal-package', assetPath: resolvedAssetPath };
    }
  }

  if (releaseUrl) {
    return { kind: 'open-release-url', releaseUrl };
  }
  return {
    kind: 'noop',
    reason: 'No verified staged update artifact or safe GitHub release URL was provided',
  };
}

export interface ExecuteAppUpdateApplyDeps {
  openPath: (targetPath: string) => Promise<string>;
  showItemInFolder: (targetPath: string) => void;
  openExternal: (url: string) => Promise<void>;
  requestInstallerQuit: (path: string, sha256: string) => Promise<void>;
  requestPortableReplaceQuit?: (path: string, sha256: string, targetExePath: string) => Promise<void>;
  requestMacOsAppReplaceQuit?: (
    path: string,
    sha256: string,
    targetAppPath: string,
    artifactKind: 'dmg' | 'archive',
  ) => Promise<void>;
  warn?: (message: string) => void;
}

export function formatWindowsUpdateHandoffErrorDialog(
  error: unknown,
  logPath: string,
  locale: string = 'zh-CN',
): { title: string; message: string; detail: string } {
  const detailText = error instanceof Error ? error.message : String(error);
  const isZh = locale.toLowerCase().startsWith('zh');
  if (isZh) {
    return {
      title: 'Flint 更新启动失败',
      message: '未能启动 Windows 更新安装器，本次已取消退出',
      detail:
        `失败原因：${detailText}\n` +
        `更新日志：${logPath}\n\n` +
        '应用将继续保持运行。你可以稍后重试，或前往 GitHub Releases 手动下载安装包覆盖安装。',
    };
  }
  return {
    title: 'Flint Update Failed to Start',
    message: 'Could not arm the Windows update installer; quit was cancelled',
    detail:
      `Error: ${detailText}\n` +
      `Update log: ${logPath}\n\n` +
      'Flint will stay open. You can retry later or install the latest release manually from GitHub Releases.',
  };
}

export interface ArmUpdateWaiterAndQuitDeps {
  isInFlight: () => boolean;
  setInFlight: (active: boolean) => void;
  setArmedWaiterPid: (pid: number | null) => void;
  armWaiter: () => Promise<number>;
  requestQuit: () => void;
  showErrorDialog: (error: unknown) => Promise<void>;
  broadcastAborted: (reason: string) => void;
  log?: (level: 'info' | 'warn', message: string) => void;
}

/**
 * 在触发退出前先预备 Windows 更新 Waiter 并等待毫秒级 PID 回执：
 * - 预备失败时保持主窗口存活、明确弹窗提示并广播 `app-update://apply-aborted`，不再默默退出；
 * - 防重入锁避免重复触发多个 Waiter；
 * - 若用户在 before-quit 取消退出，调用方可通过保存的 waiterPid 立即终止预备进程。
 */
export async function armUpdateWaiterBeforeQuit(
  deps: ArmUpdateWaiterAndQuitDeps,
): Promise<boolean> {
  if (deps.isInFlight()) {
    deps.log?.('warn', '[flint:update] Ignoring duplicate update apply while a waiter is already armed');
    return false;
  }
  deps.setInFlight(true);
  try {
    const waiterPid = await deps.armWaiter();
    deps.setArmedWaiterPid(waiterPid);
    deps.log?.('info', `[flint:update] Armed detached update waiter PID ${waiterPid}; requesting quit`);
    deps.requestQuit();
    return true;
  } catch (error) {
    deps.setArmedWaiterPid(null);
    deps.setInFlight(false);
    deps.log?.(
      'warn',
      `[flint:update] Failed to arm update waiter; aborting quit: ${error instanceof Error ? error.message : String(error)}`,
    );
    await deps.showErrorDialog(error);
    deps.broadcastAborted('handoff-failed');
    return false;
  }
}

export async function executeAppUpdateApplyAction(
  action: AppUpdateApplyAction,
  deps: ExecuteAppUpdateApplyDeps,
): Promise<AppUpdateApplyAction['kind']> {
  switch (action.kind) {
    case 'blocked-unpacked-direct': {
      deps.warn?.(
        '[flint:update] Blocked in-place apply for unpacked-direct installation to protect the active directory.',
      );
      if (action.releaseUrl) {
        await deps.openExternal(action.releaseUrl);
      }
      return action.kind;
    }
    case 'launch-installer':
      await deps.requestInstallerQuit(action.assetPath, action.sha256);
      return action.kind;
    case 'replace-portable':
      if (deps.requestPortableReplaceQuit) {
        await deps.requestPortableReplaceQuit(action.assetPath, action.sha256, action.targetExePath);
      } else {
        deps.showItemInFolder(action.assetPath);
      }
      return action.kind;
    case 'replace-macos-app':
      if (deps.requestMacOsAppReplaceQuit) {
        await deps.requestMacOsAppReplaceQuit(
          action.assetPath,
          action.sha256,
          action.targetAppPath,
          action.artifactKind,
        );
      } else {
        const openErr = await deps.openPath(action.assetPath);
        if (openErr) {
          deps.warn?.(`[flint:update] Failed to open update package (${action.assetPath}): ${openErr}`);
          deps.showItemInFolder(action.assetPath);
        }
      }
      return action.kind;
    case 'open-package': {
      const openErr = await deps.openPath(action.assetPath);
      if (openErr) {
        deps.warn?.(`[flint:update] Failed to open update package (${action.assetPath}): ${openErr}`);
        deps.showItemInFolder(action.assetPath);
      }
      return action.kind;
    }
    case 'reveal-package': {
      deps.showItemInFolder(action.assetPath);
      return action.kind;
    }
    case 'open-release-url': {
      await deps.openExternal(action.releaseUrl);
      return action.kind;
    }
    case 'noop': {
      deps.warn?.(`[flint:update] Skipped host://app-update-apply: ${action.reason}`);
      return action.kind;
    }
  }
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

function isPreventSleepActive(): boolean {
  return preventSleepBlockerId !== null && powerSaveBlocker.isStarted(preventSleepBlockerId);
}

function setPreventSleepActive(enabled: boolean): void {
  if (enabled) {
    if (!isPreventSleepActive()) {
      preventSleepBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
    return;
  }
  if (preventSleepBlockerId !== null) {
    if (powerSaveBlocker.isStarted(preventSleepBlockerId)) {
      powerSaveBlocker.stop(preventSleepBlockerId);
    }
    preventSleepBlockerId = null;
  }
}

function setLaunchAtLoginEnabled(enabled: boolean): void {
  if (sandboxUserDataDir) return;
  try {
    app.setLoginItemSettings({ openAtLogin: enabled });
  } catch (error) {
    console.warn(
      `[flint:login-item] Failed to update launch_at_login (${enabled}):`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function requestAppQuit(restart = false): void {
  if (!isSmokeTestMode) quitLifecycle.request(restart);
}

function ensureTrayInitialized(): FlintTrayController | null {
  if (sandboxUserDataDir) return null;
  if (trayController) {
    return trayController;
  }
  try {
    trayController = createFlintTray({
      getMainWindow: () => resolveMainWindowTarget(),
      broadcastHostEvent: envelope => windowManager.broadcastHostEvent(envelope),
      locale: currentAppLocale,
      onRestart: () => requestAppQuit(true),
      onQuit: () => requestAppQuit(),
    });
  } catch (error) {
    console.warn('[flint:tray] Could not initialize tray:', error);
    return null;
  }
  if (trayController && pendingTrayUnreadCount > 0) {
    trayController.setUnreadCount(pendingTrayUnreadCount);
  }
  return trayController;
}

// Never strand the last window if tray creation fails (including headless or
// isolated profiles). Minimizing keeps a native taskbar/Dock recovery path.
export function minimizeMainWindowToTray(
  target: Pick<BrowserWindow, 'hide' | 'minimize' | 'isDestroyed'> | null,
  ensureTray: () => FlintTrayController | null = ensureTrayInitialized,
): void {
  if (!target || target.isDestroyed()) return;
  if (ensureTray()) target.hide();
  else target.minimize();
}

type CloseDecision = 'quit' | 'minimize_to_tray' | 'cancel';
export async function applyStartupCloseBehavior(behavior: unknown, actions: {
  ask: () => Promise<CloseDecision>;
  quit: () => void;
  minimizeToTray: () => void;
}): Promise<void> {
  const decision = behavior === 'quit' || behavior === 'minimize_to_tray' ? behavior : await actions.ask();
  if (decision === 'quit') actions.quit();
  if (decision === 'minimize_to_tray') actions.minimizeToTray();
}

let startupClosePending = false;
async function closeDuringStartup(target: BrowserWindow): Promise<void> {
  if (startupClosePending || quitLifecycle.closingWindows) return;
  startupClosePending = true;
  try {
    // When the daemon isn't ready, ask rather than guessing the saved choice.
    let behavior: unknown = 'ask';
    if (daemonClient.isRunning()) {
      try {
        behavior = (await daemonClient.invoke('get_config', {
          request: { path: 'app.close_button_behavior', skipRetryOnNotFound: true },
        })) ?? 'minimize_to_tray';
      } catch { /* keep the safe interactive fallback */ }
    }
    if (target.isDestroyed() || quitLifecycle.closingWindows) return;
    await applyStartupCloseBehavior(behavior, {
      ask: async () => {
        const strings = resolveTrayStrings(currentAppLocale);
        const { response } = await dialog.showMessageBox(target, {
          type: 'question', title: 'Flint', message: strings.closePrompt,
          buttons: [strings.minimizeToTray, strings.quitApp, strings.cancel], defaultId: 0, cancelId: 2,
        });
        return response === 0 ? 'minimize_to_tray' : response === 1 ? 'quit' : 'cancel';
      },
      quit: () => requestAppQuit(),
      minimizeToTray: () => minimizeMainWindowToTray(target),
    });
  } finally {
    startupClosePending = false;
  }
}

function applyMacosApplicationMenu(mode: 'system' | 'renderer'): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }

  const emitToMain = (event: string): void => {
    windowManager.sendHostEventTo(MAIN_WINDOW_LABEL, { event, payload: null });
  };

  const editSubmenu: MenuItemConstructorOptions[] =
    mode === 'renderer'
      ? [
          { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: () => emitToMain('openbitfun_menu_edit_undo') },
          { label: 'Redo', accelerator: 'CmdOrCtrl+Shift+Z', click: () => emitToMain('openbitfun_menu_edit_redo') },
          { type: 'separator' },
          { label: 'Cut', accelerator: 'CmdOrCtrl+X', click: () => emitToMain('openbitfun_menu_edit_cut') },
          { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: () => emitToMain('openbitfun_menu_edit_copy') },
          { label: 'Paste', accelerator: 'CmdOrCtrl+V', click: () => emitToMain('openbitfun_menu_edit_paste') },
          { label: 'Select All', accelerator: 'CmdOrCtrl+A', click: () => emitToMain('openbitfun_menu_edit_select_all') },
        ]
      : [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ];

  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Flint',
      submenu: [
        { label: 'About Flint', click: () => emitToMain('openbitfun_menu_about') },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: editSubmenu,
    },
    {
      label: 'Project',
      submenu: [
        { label: 'Open Project…', click: () => emitToMain('openbitfun_menu_open_project') },
        { label: 'New Project…', click: () => emitToMain('openbitfun_menu_new_project') },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

export interface ResolveDaemonBinaryOptions {
  packaged?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resourcesPath?: string;
  baseDir?: string;
}

export function resolveDaemonBinaryPath(
  options: ResolveDaemonBinaryOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const baseDir = options.baseDir ?? __dirname;

  if (env.FLINT_DAEMON_BIN) {
    return path.isAbsolute(env.FLINT_DAEMON_BIN) ? env.FLINT_DAEMON_BIN : path.resolve(env.FLINT_DAEMON_BIN);
  }
  const exeName = platform === 'win32' ? 'flint-daemon.exe' : 'flint-daemon';

  // A missing packaged sidecar must not send an installed shell searching
  // parent directories for a development build.
  const select = (root: string, subdir: string): string | undefined => {
    try {
      const candidate = path.join(fsSync.realpathSync(root), subdir, exeName);
      if (path.relative(candidate, fsSync.realpathSync(candidate)) === '' && fsSync.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Missing or redirected candidate: never search by executable basename.
    }
    return undefined;
  };
  const packaged = resourcesPath ? select(resourcesPath, 'bin') : undefined;
  if (packaged || (options.packaged ?? app.isPackaged)) return packaged;

  // Only an explicit setting may select an external build tree. Timestamps
  // are neither provenance nor a build contract.
  if (env.CARGO_TARGET_DIR !== undefined) {
    if (!env.CARGO_TARGET_DIR.trim()) return undefined;
    return select(env.CARGO_TARGET_DIR, 'release') ?? select(env.CARGO_TARGET_DIR, 'debug');
  }
  const staged = select(baseDir, 'bin');
  if (staged) return staged;
  const checkout = path.resolve(baseDir, '../../../..');
  if (path.relative(checkout, path.dirname(baseDir)) !== path.join('src', 'apps', 'electron') ||
      !fsSync.existsSync(path.join(checkout, 'Cargo.toml'))) return undefined;
  return select(checkout, 'target/release') ?? select(checkout, 'target/debug');
}

const resolvedDaemonBinaryPath = resolveDaemonBinaryPath();

function handleDesktopCardChanged(payload: unknown): void {
  const parsed = parseDesktopCardChangedPayload(payload);
  if (!parsed) return;
  const label = `${DESKTOP_CARD_WINDOW_PREFIX}${parsed.cardId}`;
  const card = parsed.card;
  if (parsed.deleted || !card || card.visible === false) {
    windowManager.closeWindowByLabel(label);
    return;
  }

  const alwaysOnTop = Boolean(card.alwaysOnTop ?? card.always_on_top);
  const title =
    typeof card.title === 'string' && card.title.trim()
      ? `Flint Card - ${card.title.trim()}`
      : 'Flint Card';
  const width =
    typeof card.size?.width === 'number' && Number.isFinite(card.size.width)
      ? card.size.width
      : undefined;
  const height =
    typeof card.size?.height === 'number' && Number.isFinite(card.size.height)
      ? card.size.height
      : undefined;
  const x =
    typeof card.position?.x === 'number' && Number.isFinite(card.position.x)
      ? card.position.x
      : undefined;
  const y =
    typeof card.position?.y === 'number' && Number.isFinite(card.position.y)
      ? card.position.y
      : undefined;

  openPassiveDesktopCard(windowManager, {
    label,
    kind: 'desktop-card',
    title,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    alwaysOnTop,
    skipTaskbar: true,
    resizable: true,
    frame: false,
    transparent: true,
    focus: false,
  });
}

function handleConfigChanged(payload: unknown): void {
  const rec = asPlainRecord(payload);
  if (!rec) return;
  const configPath = typeof rec.path === 'string' ? rec.path : null;
  const isReset = Boolean(rec.reset);
  const value = rec.value;

  if (configPath === null && isReset) {
    setPreventSleepActive(false);
    setLaunchAtLoginEnabled(false);
    return;
  }
  if (configPath === 'app.prevent_sleep') {
    setPreventSleepActive(isReset ? false : Boolean(value));
  } else if (configPath === 'system.launch_at_login' || configPath === 'app.launch_at_login') {
    setLaunchAtLoginEnabled(isReset ? false : Boolean(value));
  } else if (configPath === 'app.language' || configPath === 'i18n.currentLanguage') {
    const nextLocale = !isReset && typeof value === 'string' && value.trim() ? value.trim() : 'zh-CN';
    currentAppLocale = nextLocale;
    trayController?.setLocale(nextLocale);
  }
}

export interface MainWindowFullscreenState {
  isFullscreen: boolean;
  isMaximized: boolean;
}

function applyMainWindowFullscreen(
  target: BrowserWindow,
  nextFullscreen: boolean,
): MainWindowFullscreenState {
  const currentFullscreen = target.isFullScreen();
  if (nextFullscreen === currentFullscreen) {
    return {
      isFullscreen: currentFullscreen,
      isMaximized: !currentFullscreen && target.isMaximized(),
    };
  }

  if (nextFullscreen) {
    restoreMaximizedAfterFullscreen = target.isMaximized();
    target.setFullScreen(true);
    return {
      isFullscreen: target.isFullScreen(),
      isMaximized: false,
    };
  }

  target.setFullScreen(false);
  let restoredMaximized = false;
  if (restoreMaximizedAfterFullscreen) {
    if (!target.isMaximized()) {
      target.maximize();
    }
    restoredMaximized = true;
  }
  restoreMaximizedAfterFullscreen = false;
  return {
    isFullscreen: target.isFullScreen(),
    isMaximized: restoredMaximized || target.isMaximized(),
  };
}

export interface HostEventSideEffectsDeps {
  resolveMainWindow?: () => BrowserWindow | null;
  windows?: Pick<
    FlintWindowManager,
    'openAuxiliaryWindow' | 'snapWindowToCorner' | 'closeWindowByLabel'
  >;
}

function openSparkPipWindowFromRecord(
  req: Record<string, unknown>,
  windows: Pick<FlintWindowManager, 'openAuxiliaryWindow'>,
): void {
  const rawAppId =
    typeof req.appId === 'string'
      ? req.appId
      : typeof req.app_id === 'string'
        ? req.app_id
        : typeof req.sparkId === 'string'
          ? req.sparkId
          : typeof req.spark_id === 'string'
            ? req.spark_id
            : '';
  const appId = rawAppId.trim();
  if (!validSparkId(appId)) throw new Error('Invalid Spark PiP app id');
  const url = new URL(
    (typeof req.url === 'string' && req.url.trim()) || `spark://${appId}.localhost/?surface=pip`,
  );
  if (!['spark:', 'http:', 'https:'].includes(url.protocol)) {
    throw new Error('Invalid Spark PiP URL');
  }
  const title =
    (typeof req.title === 'string' && req.title.trim()) || appId || 'Flint Spark PiP';
  const corner = typeof req.corner === 'string' ? (req.corner as WindowCorner) : undefined;
  const width =
    typeof req.width === 'number' && Number.isFinite(req.width) ? req.width : undefined;
  const height =
    typeof req.height === 'number' && Number.isFinite(req.height) ? req.height : undefined;
  const frame = typeof req.frame === 'boolean' ? req.frame : true;

  windows.openAuxiliaryWindow({
    label: SPARK_PIP_WINDOW_LABEL,
    kind: 'spark-pip',
    title,
    url: url.href,
    ...(corner ? { corner } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    frame,
  });
}

export function handleHostEventSideEffects(
  envelope: HostEventEnvelope,
  deps?: HostEventSideEffectsDeps,
): void {
  const payload = asPlainRecord(envelope.payload);
  const getMainWindow = deps?.resolveMainWindow ?? resolveMainWindowTarget;
  const windows = deps?.windows ?? windowManager;
  switch (envelope.event) {
    case 'flint://window-minimize-to-tray':
    case 'host://window-hide': {
      minimizeMainWindowToTray(getMainWindow());
      break;
    }
    case 'host://window-show': {
      const target = getMainWindow();
      if (target && !target.isDestroyed()) {
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
      }
      break;
    }
    case 'host://prevent-sleep-changed': {
      if (typeof payload?.enabled === 'boolean') {
        setPreventSleepActive(payload.enabled);
      }
      break;
    }
    case 'host://clipboard-write-image': {
      const buffer = extractImageBuffer(envelope.payload);
      if (!buffer || buffer.length === 0) break;
      const image = nativeImage.createFromBuffer(buffer);
      if (!image.isEmpty()) {
        clipboard.writeImage(image);
      }
      break;
    }
    case 'host://devtools-open': {
      const target = getMainWindow();
      if (target && !target.isDestroyed()) {
        target.webContents.openDevTools({ mode: 'detach' });
      }
      break;
    }
    case 'host://devtools-close': {
      const target = getMainWindow();
      if (target && !target.isDestroyed()) {
        target.webContents.closeDevTools();
      }
      break;
    }
    case 'flint://spark-pip-changed': {
      if (quitLifecycle.closingWindows || isSmokeTestMode) break;
      if (!payload || payload.visible === false) {
        windows.closeWindowByLabel(SPARK_PIP_WINDOW_LABEL);
        break;
      }
      try {
        openSparkPipWindowFromRecord(payload, windows);
      } catch (error) {
        console.warn(
          '[flint:spark-pip] Ignored invalid daemon spark-pip-changed payload:',
          error instanceof Error ? error.message : String(error),
        );
      }
      break;
    }
    case 'flint://app-quit': {
      requestAppQuit();
      break;
    }
    case 'flint://tray-unread-count': {
      const count = typeof payload?.count === 'number' ? payload.count : 0;
      pendingTrayUnreadCount = count;
      trayController?.setUnreadCount(count);
      break;
    }
    case 'flint://tray-initialize': {
      if (!isSmokeTestMode) {
        ensureTrayInitialized();
      }
      break;
    }
    case 'flint://window-toggle-fullscreen': {
      const target = resolveMainWindowTarget();
      if (target && !target.isDestroyed()) {
        const nextFullscreen =
          typeof payload?.isFullscreen === 'boolean'
            ? payload.isFullscreen
            : typeof payload?.is_fullscreen === 'boolean'
              ? payload.is_fullscreen
              : !target.isFullScreen();
        applyMainWindowFullscreen(target, nextFullscreen);
      }
      break;
    }
    case 'flint://startup-window-control': {
      const target = resolveMainWindowTarget();
      if (!target || target.isDestroyed()) break;
      const action = typeof payload?.action === 'string' ? payload.action : '';
      if (action === 'minimize') {
        target.minimize();
      } else if (action === 'toggle_maximize') {
        if (target.isMaximized()) {
          target.unmaximize();
        } else {
          target.maximize();
        }
      } else if (action === 'close') {
        void closeDuringStartup(target).catch(error => console.warn('[flint:startup] Close failed:', error));
      }
      break;
    }
    case 'flint://window-transient-geometry': {
      isMainWindowTransientGeometry = Boolean(payload?.transient);
      break;
    }
    case 'flint://system-notification': {
      if (!quitLifecycle.committed) notificationOverlay.show(payload);
      break;
    }
    case 'flint://open-html-file': {
      const filePath = typeof payload?.path === 'string' ? payload.path.trim() : '';
      if (filePath) {
        void shell.openPath(filePath);
      }
      break;
    }
    case 'flint://macos-edit-menu-mode': {
      const mode = payload?.mode === 'renderer' ? 'renderer' : 'system';
      applyMacosApplicationMenu(mode);
      break;
    }
    case 'desktop-card://changed': {
      if (!quitLifecycle.closingWindows && !isSmokeTestMode) {
        handleDesktopCardChanged(envelope.payload);
      }
      break;
    }
    case 'config://changed': {
      handleConfigChanged(envelope.payload);
      break;
    }
    case 'host://app-update-apply': {
      const broadcastApplyAborted = (reason: string): void => {
        windowManager.broadcastHostEvent({
          event: 'app-update://apply-aborted',
          payload: { reason },
        });
      };
      const action = planAppUpdateApplyAction(envelope.payload, {
        portableTargetExePath: resolveWritablePortableExecutable(process.env, process.platform),
        macOsTargetAppPath: app.isPackaged
          ? resolveWritableMacOsAppBundle(process.execPath, process.platform)
          : null,
      });
      void executeAppUpdateApplyAction(action, {
        openPath: targetPath => shell.openPath(targetPath),
        showItemInFolder: targetPath => shell.showItemInFolder(targetPath),
        openExternal: url => shell.openExternal(url),
        requestInstallerQuit: async (installer, sha256) => {
          if (isSmokeTestMode || process.platform !== 'win32') {
            broadcastApplyAborted('unsupported-host');
            return;
          }
          const installDir = app.isPackaged ? path.dirname(process.execPath) : null;
          if (installDir) {
            const guard = detectUserDataInsideInstallDir(installDir);
            if (guard.blocked) {
              const copy = formatInstallDirGuardBlockDialog(guard, currentAppLocale);
              console.warn(
                `[flint:update] Blocked installer handoff to protect user data (${guard.reason}: ${guard.matchedPath})`,
              );
              await dialog.showMessageBox({
                type: 'error',
                title: copy.title,
                message: copy.message,
                detail: copy.detail,
                buttons: ['OK'],
              });
              broadcastApplyAborted('install-dir-guard');
              return;
            }
          }
          const logPath = defaultUpdateLogPath('win32');
          await armUpdateWaiterBeforeQuit({
            isInFlight: () => updateApplyInFlight,
            setInFlight: active => { updateApplyInFlight = active; },
            setArmedWaiterPid: pid => { armedUpdateWaiterPid = pid; },
            armWaiter: () =>
              handOffInstaller(installer, sha256, {
                installDir,
                appExePath: app.isPackaged ? process.execPath : null,
                locale: currentAppLocale,
                logPath,
              }),
            requestQuit: () => quitLifecycle.request(false),
            showErrorDialog: async error => {
              const copy = formatWindowsUpdateHandoffErrorDialog(error, logPath, currentAppLocale);
              await dialog.showMessageBox({
                type: 'error',
                title: copy.title,
                message: copy.message,
                detail: copy.detail,
                buttons: ['OK'],
              });
            },
            broadcastAborted: broadcastApplyAborted,
            log: (level, message) => appendElectronMainLogLineSync(level, message),
          });
        },
        requestPortableReplaceQuit: async (stagedExe, sha256, targetExePath) => {
          if (isSmokeTestMode || process.platform !== 'win32') {
            broadcastApplyAborted('unsupported-host');
            return;
          }
          const logPath = defaultUpdateLogPath('win32');
          await armUpdateWaiterBeforeQuit({
            isInFlight: () => updateApplyInFlight,
            setInFlight: active => { updateApplyInFlight = active; },
            setArmedWaiterPid: pid => { armedUpdateWaiterPid = pid; },
            armWaiter: () => handOffPortableReplace(stagedExe, sha256, targetExePath, { logPath }),
            requestQuit: () => quitLifecycle.request(false),
            showErrorDialog: async error => {
              const copy = formatWindowsUpdateHandoffErrorDialog(error, logPath, currentAppLocale);
              await dialog.showMessageBox({
                type: 'error',
                title: copy.title,
                message: copy.message,
                detail: copy.detail,
                buttons: ['OK'],
              });
            },
            broadcastAborted: broadcastApplyAborted,
            log: (level, message) => appendElectronMainLogLineSync(level, message),
          });
        },
        requestMacOsAppReplaceQuit: async (packagePath, sha256, targetAppPath, artifactKind) => {
          if (isSmokeTestMode || process.platform !== 'darwin') {
            broadcastApplyAborted('unsupported-host');
            return;
          }
          quitLifecycle.request(false, async () => {
            await handOffMacOsAppReplace(packagePath, sha256, targetAppPath, artifactKind);
          });
        },
        warn: msg => console.warn(msg),
      }).catch(error => {
        console.warn('[flint:update] Apply failed:', error);
        broadcastApplyAborted('apply-failed');
      });
      break;
    }
    default:
      break;
  }
}

// A CLI switch, not inherited environment: headless probes (including ones
// launched from a live daemon terminal) must not inherit permission to digest.
export function desktopDaemonArgs(
  smoke: boolean, sandbox: boolean, env: NodeJS.ProcessEnv, argv: readonly string[],
): string[] {
  const headless = env.FLINT_ELECTRON_QA_HEADLESS === '1'
    || argv.some(arg => arg === '--headless' || arg.startsWith('--headless='));
  const testing = env.NODE_ENV === 'test' || env.NODE_TEST_CONTEXT !== undefined;
  return smoke || sandbox || headless || testing ? ['--stdio'] : ['--stdio', '--memory2-maintenance'];
}

const daemonClient = new FlintDaemonClient({
  binaryPath: resolvedDaemonBinaryPath,
  autoRestart: !isSmokeTestMode,
  args: desktopDaemonArgs(isSmokeTestMode, sandboxUserDataDir !== null, process.env, process.argv),
  maxRestartAttempts: 5,
  restartBaseDelayMs: 500,
  onStateChange: (state, detail, attempt) => {
    if (state === 'ready') {
      recordElectronStartupMilestone('daemon_ready');
    } else {
      appendElectronMainLogLine(
        state === 'disconnected' ? 'warn' : 'info',
        `daemon state=${state}${detail ? ` detail=${detail}` : ''}${attempt ? ` attempt=${attempt}` : ''}${quitLifecycle.committed ? ' quitting=true' : ''}`,
      );
    }
    windowManager.broadcastHostEvent({
      event: 'flint://daemon-status',
      payload: {
        state,
        detail: detail ?? null,
        attempt: attempt ?? 0,
        quitting: quitLifecycle.committed,
      },
    });
  },
  onHostEvent: envelope => {
    handleHostEventSideEffects(envelope);
    windowManager.broadcastHostEvent(envelope);
  },
  onLog: (level, message) => {
    appendDaemonLogLine(level, message);
    if (!message.startsWith('[flint-daemon]')) {
      appendElectronMainLogLine(level, message);
    }
    if (level === 'error') {
      console.error(message);
    } else if (level === 'warn') {
      console.warn(message);
    } else {
      console.log(message);
    }
  },
});

function getWindowScaleFactor(win: BrowserWindow): number {
  return screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
}

function toDip(value: number, unit: WindowCoordinateUnit | undefined, scaleFactor: number): number {
  if (unit === 'logical') {
    return Math.round(value);
  }
  return Math.round(value / (scaleFactor || 1));
}

function resolveSenderWindow(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

function resolveMainWindowTarget(): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow;
  }
  return windowManager.getMainWindow();
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ArrayBuffer.isView(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function unwrapRequestRecord(args: unknown): Record<string, unknown> {
  const top = asPlainRecord(args);
  if (!top) return {};
  const nested = asPlainRecord(top.request);
  return nested ?? top;
}

function extractBooleanArg(args: unknown, key: string): boolean | null {
  if (typeof args === 'boolean') {
    return args;
  }
  const req = unwrapRequestRecord(args);
  if (typeof req[key] === 'boolean') {
    return req[key] as boolean;
  }
  const top = asPlainRecord(args);
  if (top && typeof top[key] === 'boolean') {
    return top[key] as boolean;
  }
  return null;
}

function extractPathArg(args: unknown): string | null {
  if (typeof args === 'string') {
    const trimmed = args.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const sources = [unwrapRequestRecord(args), asPlainRecord(args)].filter(
    (record): record is Record<string, unknown> => record !== null,
  );
  for (const source of sources) {
    for (const key of ['path', 'filePath', 'file_path'] as const) {
      const candidate = source[key];
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  return null;
}

function extractImageBuffer(args: unknown): Buffer | null {
  if (Buffer.isBuffer(args)) {
    return args;
  }
  if (args instanceof Uint8Array) {
    return Buffer.from(args.buffer, args.byteOffset, args.byteLength);
  }
  if (args instanceof ArrayBuffer) {
    return Buffer.from(args);
  }
  if (Array.isArray(args)) {
    return Buffer.from(args.map(v => Number(v) & 0xff));
  }
  if (typeof args === 'string') {
    const trimmed = args.trim();
    if (!trimmed) return null;
    const base64Payload =
      trimmed.includes(',') && trimmed.startsWith('data:')
        ? trimmed.slice(trimmed.indexOf(',') + 1)
        : trimmed;
    return Buffer.from(base64Payload, 'base64');
  }
  const record = asPlainRecord(args);
  if (!record) return null;
  if (record.request !== undefined) {
    const nested = extractImageBuffer(record.request);
    if (nested) return nested;
  }
  for (const key of ['bytes', 'data', 'png', 'buffer', 'image', 'base64'] as const) {
    if (record[key] !== undefined) {
      const extracted = extractImageBuffer(record[key]);
      if (extracted) return extracted;
    }
  }
  return null;
}

function resolveDragTickIntervalMs(cursorPoint?: Electron.Point, win?: BrowserWindow): number {
  try {
    if (cursorPoint) {
      const display = screen.getDisplayNearestPoint(cursorPoint);
      if (typeof display?.displayFrequency === 'number' && display.displayFrequency > 0) {
        return resolveDisplayFrameIntervalMs(display.displayFrequency);
      }
    }
    if (win && !win.isDestroyed()) {
      const display = screen.getDisplayMatching(win.getBounds());
      return resolveDisplayFrameIntervalMs(display?.displayFrequency);
    }
  } catch {
    // Fall back to 60Hz cadence if display lookup fails.
  }
  return DISPLAY_FRAME_INTERVAL_MAX_MS;
}

export function stopWindowDragLoop(win: BrowserWindow | null): void {
  if (!win) return;
  const active = activeWindowDrags.get(win);
  if (active) {
    clearTimeout(active.timer);
    active.cleanup();
    activeWindowDrags.delete(win);
  }
}

function registerWindowDragTimer(win: BrowserWindow, timer: NodeJS.Timeout): void {
  const onStop = (): void => stopWindowDragLoop(win);
  win.once('closed', onStop);
  win.once('blur', onStop);
  activeWindowDrags.set(win, {
    timer,
    cleanup: () => {
      if (!win.isDestroyed()) {
        win.removeListener('closed', onStop);
        win.removeListener('blur', onStop);
      }
    },
  });
}

function scheduleWindowDragStep(
  win: BrowserWindow,
  step: () => { continueLoop: boolean; nextIntervalMs: number },
  initialIntervalMs: number,
): void {
  const onTick = (): void => {
    if (win.isDestroyed() || !activeWindowDrags.has(win)) {
      stopWindowDragLoop(win);
      return;
    }
    const { continueLoop, nextIntervalMs } = step();
    if (!continueLoop || win.isDestroyed() || !activeWindowDrags.has(win)) {
      stopWindowDragLoop(win);
      return;
    }
    const active = activeWindowDrags.get(win);
    if (active) {
      active.timer = setTimeout(onTick, nextIntervalMs);
    }
  };
  const timer = setTimeout(onTick, initialIntervalMs);
  registerWindowDragTimer(win, timer);
}

export function startWindowMoveDragLoop(win: BrowserWindow): void {
  stopWindowDragLoop(win);
  if (win.isDestroyed() || win.isFullScreen()) return;
  if (win.isMaximized() && process.platform !== 'win32') return;

  const startCursor = screen.getCursorScreenPoint();
  let startBounds = win.getBounds();

  if (win.isMaximized() && process.platform === 'win32') {
    const maxBounds = startBounds;
    const ratio =
      maxBounds.width > 0
        ? Math.min(Math.max((startCursor.x - maxBounds.x) / maxBounds.width, 0.1), 0.9)
        : 0.5;
    const cursorOffsetY = Math.min(28, Math.max(10, startCursor.y - maxBounds.y));
    win.unmaximize();
    const normalBounds = win.getNormalBounds();
    const restoredWidth = normalBounds.width > 0 ? normalBounds.width : win.getBounds().width;
    const restoredHeight = normalBounds.height > 0 ? normalBounds.height : win.getBounds().height;
    const displayWorkArea = screen.getDisplayNearestPoint(startCursor).workArea;
    const nextX = Math.round(startCursor.x - restoredWidth * ratio);
    const nextY = Math.round(Math.max(displayWorkArea.y, startCursor.y - cursorOffsetY));
    startBounds = {
      x: nextX,
      y: nextY,
      width: restoredWidth,
      height: restoredHeight,
    };
    win.setBounds(startBounds);
  }

  let lastDx = 0;
  let lastDy = 0;
  const initialTickMs = resolveDragTickIntervalMs(startCursor, win);
  scheduleWindowDragStep(
    win,
    () => {
      if (win.isDestroyed()) {
        return { continueLoop: false, nextIntervalMs: initialTickMs };
      }
      const cursor = screen.getCursorScreenPoint();
      const dx = cursor.x - startCursor.x;
      const dy = cursor.y - startCursor.y;
      if (dx !== lastDx || dy !== lastDy) {
        lastDx = dx;
        lastDy = dy;
        // Preserve width/height explicitly via setBounds so Windows frameless
        // windows do not drift in size at fractional DPI (125%/150%/175%).
        win.setBounds(computeMoveBounds(startBounds, dx, dy));
      }
      return {
        continueLoop: true,
        nextIntervalMs: resolveDragTickIntervalMs(cursor, win),
      };
    },
    initialTickMs,
  );
}

export function startWindowResizeDragLoop(win: BrowserWindow, direction: WindowResizeDirection): void {
  stopWindowDragLoop(win);
  if (win.isDestroyed() || win.isFullScreen() || win.isMaximized() || !win.isResizable()) {
    return;
  }

  const startCursor = screen.getCursorScreenPoint();
  const startBounds = win.getBounds();
  const [minW, minH] = win.getMinimumSize();
  let lastDx = 0;
  let lastDy = 0;
  const initialTickMs = resolveDragTickIntervalMs(startCursor, win);

  scheduleWindowDragStep(
    win,
    () => {
      if (win.isDestroyed()) {
        return { continueLoop: false, nextIntervalMs: initialTickMs };
      }
      const cursor = screen.getCursorScreenPoint();
      const dx = cursor.x - startCursor.x;
      const dy = cursor.y - startCursor.y;
      if (dx !== lastDx || dy !== lastDy) {
        lastDx = dx;
        lastDy = dy;
        win.setBounds(computeResizeBounds(direction, startBounds, dx, dy, minW, minH));
      }
      return {
        continueLoop: true,
        nextIntervalMs: resolveDragTickIntervalMs(cursor, win),
      };
    },
    initialTickMs,
  );
}

type NativeHostCommandResult = { handled: true; value: unknown } | { handled: false };

type NativeHostDaemonBridge = Pick<FlintDaemonClient, 'isRunning' | 'invoke'>;

async function tryHandleNativeHostCommand(
  event: Electron.IpcMainInvokeEvent,
  command: string,
  args: unknown,
  windows: FlintWindowManager,
  daemon: NativeHostDaemonBridge = daemonClient,
): Promise<NativeHostCommandResult> {
  switch (command) {
    case 'show_main_window': {
      const target = resolveMainWindowTarget();
      if (target) {
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
      }
      return { handled: true, value: null };
    }

    case 'hide_main_window_after_close_request':
    case 'minimize_to_tray': {
      minimizeMainWindowToTray(resolveMainWindowTarget());
      return { handled: true, value: null };
    }

    case 'quit_app': {
      requestAppQuit();
      return { handled: true, value: null };
    }

    case 'restart_app': {
      requestAppQuit(true);
      return { handled: true, value: null };
    }

    case 'toggle_main_window_fullscreen': {
      const target = resolveMainWindowTarget();
      if (!target || target.isDestroyed()) {
        throw new Error('Main window not found');
      }
      return {
        handled: true,
        value: applyMainWindowFullscreen(target, !target.isFullScreen()),
      };
    }

    case 'set_main_window_fullscreen': {
      const target = resolveMainWindowTarget();
      if (!target || target.isDestroyed()) {
        throw new Error('Main window not found');
      }
      const nextFullscreen =
        extractBooleanArg(args, 'isFullscreen') ??
        extractBooleanArg(args, 'is_fullscreen') ??
        extractBooleanArg(args, 'fullscreen') ??
        extractBooleanArg(args, 'enabled');
      if (nextFullscreen === null) {
        throw new Error('set_main_window_fullscreen requires a boolean fullscreen parameter');
      }
      return {
        handled: true,
        value: applyMainWindowFullscreen(target, nextFullscreen),
      };
    }

    case 'get_main_window_state': {
      const target = resolveMainWindowTarget();
      if (!target || target.isDestroyed()) {
        throw new Error('Main window not found');
      }
      return {
        handled: true,
        value: {
          isFullscreen: target.isFullScreen(),
          isMaximized: target.isMaximized(),
          isMinimized: target.isMinimized(),
          isVisible: target.isVisible(),
          isFocused: target.isFocused(),
        },
      };
    }

    case 'startup_window_control': {
      const target = resolveMainWindowTarget();
      if (!target || target.isDestroyed()) {
        throw new Error('Main window not found');
      }
      const req = unwrapRequestRecord(args);
      const action = typeof req.action === 'string' ? req.action : '';
      let isMaximized = target.isMaximized();
      if (action === 'minimize') {
        target.minimize();
      } else if (action === 'toggle_maximize') {
        if (isMaximized) {
          target.unmaximize();
        } else {
          target.maximize();
        }
        isMaximized = !isMaximized;
      } else if (action === 'close') {
        await closeDuringStartup(target);
      }
      return { handled: true, value: { isMaximized } };
    }

    case 'set_main_window_transient_geometry': {
      const transient = extractBooleanArg(args, 'transient');
      if (transient !== null) {
        isMainWindowTransientGeometry = transient;
      }
      return { handled: true, value: null };
    }

    case 'set_tray_unread_count': {
      const req = unwrapRequestRecord(args);
      const count = typeof req.count === 'number' ? req.count : 0;
      pendingTrayUnreadCount = count;
      trayController?.setUnreadCount(count);
      return { handled: true, value: null };
    }

    case 'initialize_tray_after_startup': {
      if (!isSmokeTestMode) {
        ensureTrayInitialized();
      }
      return { handled: true, value: null };
    }

    case 'debug_devtools_available': {
      return { handled: true, value: true };
    }

    case 'debug_open_devtools': {
      const win = resolveSenderWindow(event);
      if (win && !win.isDestroyed()) {
        win.webContents.openDevTools({ mode: 'detach' });
      }
      return { handled: true, value: true };
    }

    case 'debug_close_devtools': {
      const win = resolveSenderWindow(event);
      if (win && !win.isDestroyed()) {
        win.webContents.closeDevTools();
      }
      return { handled: true, value: true };
    }

    case 'get_prevent_sleep_enabled': {
      return { handled: true, value: isPreventSleepActive() };
    }

    case 'set_prevent_sleep_enabled': {
      const enabled = extractBooleanArg(args, 'enabled');
      if (enabled === null) {
        throw new Error('set_prevent_sleep_enabled requires a boolean enabled parameter');
      }
      const previousEnabled = isPreventSleepActive();
      setPreventSleepActive(enabled);
      if (daemon.isRunning()) {
        try {
          await daemon.invoke('set_prevent_sleep_enabled', { request: { enabled } });
        } catch (error) {
          setPreventSleepActive(previousEnabled);
          throw error;
        }
      }
      return { handled: true, value: null };
    }

    case 'reveal_in_explorer': {
      const rawPath = extractPathArg(args);
      if (!rawPath) {
        throw new Error('reveal_in_explorer requires a non-empty path');
      }
      // Relative paths with workspaceId/workspacePath must be resolved by the daemon's
      // workspace store; fall through so daemon resolves and reveals them.
      const req = unwrapRequestRecord(args);
      const hasWorkspaceScope =
        (typeof req.workspaceId === 'string' && req.workspaceId.trim().length > 0) ||
        (typeof req.workspace_id === 'string' && req.workspace_id.trim().length > 0) ||
        (typeof req.workspacePath === 'string' && req.workspacePath.trim().length > 0) ||
        (typeof req.workspace_path === 'string' && req.workspace_path.trim().length > 0);
      if (!path.isAbsolute(rawPath) && hasWorkspaceScope) {
        return { handled: false };
      }
      const normalizedPath = path.normalize(rawPath);
      try {
        await fs.access(normalizedPath);
      } catch {
        throw new Error(`Path does not exist: ${rawPath}`);
      }
      shell.showItemInFolder(normalizedPath);
      return { handled: true, value: null };
    }

    case 'get_clipboard_image': {
      const image = clipboard.readImage();
      if (image.isEmpty()) {
        return { handled: true, value: { base64: null, mimeType: null } };
      }
      const pngBuffer = image.toPNG();
      if (pngBuffer.length === 0) {
        return { handled: true, value: { base64: null, mimeType: null } };
      }
      return {
        handled: true,
        value: {
          base64: pngBuffer.toString('base64'),
          mimeType: 'image/png',
        },
      };
    }

    case 'write_clipboard_image': {
      const buffer = extractImageBuffer(args);
      if (!buffer || buffer.length === 0) {
        throw new Error('write_clipboard_image received an empty image');
      }
      const image = nativeImage.createFromBuffer(buffer);
      if (image.isEmpty()) {
        throw new Error('Clipboard image is not a readable image buffer');
      }
      clipboard.writeImage(image);
      return { handled: true, value: null };
    }

    case 'flint_spark_pip_open': {
      const req = unwrapRequestRecord(args);
      openSparkPipWindowFromRecord(req, windows);
      return { handled: true, value: null };
    }

    case 'flint_spark_pip_snap': {
      const req = unwrapRequestRecord(args);
      const corner = (typeof req.corner === 'string' ? req.corner : 'br') as WindowCorner;
      windows.snapWindowToCorner(SPARK_PIP_WINDOW_LABEL, corner);
      return { handled: true, value: null };
    }

    case 'flint_spark_pip_close': {
      windows.closeWindowByLabel(SPARK_PIP_WINDOW_LABEL);
      return { handled: true, value: null };
    }

    default:
      return { handled: false };
  }
}

/** IPC-only metadata, never part of a daemon/Tauri product request. */
export function splitDaemonInvokeArgs(command: string, args: unknown): {
  params?: Record<string, unknown>; timeoutMs?: number;
} {
  const params = asPlainRecord(args) ?? undefined;
  if (!params || !Object.hasOwn(params, '__flintDaemonTimeoutMs')) return { params };
  const { __flintDaemonTimeoutMs: timeoutMs, ...rest } = params;
  if (!['remote_download_to_local_path', 'remote_upload_from_local_path', 'dispatch_submit'].includes(command)
      || typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs)
      || timeoutMs < 0 || timeoutMs > 0x7fffffff) {
    throw new RangeError('Invalid daemon timeout override');
  }
  return { params: rest, timeoutMs };
}

type ThemeWatchEvent = 'changed' | 'invalidated';

function themesDirectory(dataRoot: string): string {
  return path.join(dataRoot, 'themes');
}

function themeDirectoryIdentity(root: string): fsSync.BigIntStats {
  const stat = fsSync.lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Themes path must be a real directory');
  return stat;
}

/** Non-recursive and host-selected: there is no renderer-supplied watch path. */
function watchThemesDirectory(dataRoot: string, notify: (event: ThemeWatchEvent) => void): () => void {
  const root = themesDirectory(dataRoot);
  fsSync.mkdirSync(root, { recursive: true });
  const identity = themeDirectoryIdentity(root);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let parent: fsSync.FSWatcher | undefined;
  const sameDirectory = (): boolean => {
    try {
      const current = themeDirectoryIdentity(root);
      return current.dev === identity.dev && current.ino === identity.ino;
    } catch {
      return false;
    }
  };
  const watcher = fsSync.watch(root, { persistent: false }, () => {
    // Report one rescan per burst, even for atomic file replacements.
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!sameDirectory()) return invalidate();
      if (!closed) notify('changed');
    }, 250);
  });
  function close(): void {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    watcher.close();
    parent?.close();
  }
  function invalidate(): void {
    if (closed) return;
    close();
    notify('invalidated');
  }
  watcher.on('error', invalidate);
  watcher.on('close', invalidate);
  try {
    // Windows can silently keep watching the old directory after a rename.
    // Only its fixed directory entry matters here; no sibling names leave main.
    parent = fsSync.watch(dataRoot, { persistent: false }, (event, name) => {
      if (event === 'rename' && (!name || name.toLowerCase() === 'themes') && !sameDirectory()) {
        invalidate();
      }
    });
    parent.on('error', invalidate);
    parent.on('close', invalidate);
    if (!sameDirectory()) throw new Error('Themes directory changed during watch setup');
  } catch (error) {
    close();
    throw error;
  }
  return close;
}

export function registerIpcHandlers(
  windows: FlintWindowManager = windowManager,
  daemon: NativeHostDaemonBridge = daemonClient,
): void {
  // Registration is the channel allowlist. Authorize before any native action,
  // event emission or daemon fallback, not only inside TRANSPORT_INVOKE.
  const handle: typeof ipcMain.handle = (channel, listener) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!windows.allowsIpc(event, channel, args)) throw new Error('Desktop IPC denied');
      return listener(event, ...args);
    });
  };
  handle(
    IPC_CHANNELS.TRANSPORT_INVOKE,
    async (event, command: string, args?: unknown): Promise<TransportInvokeResponse> => {
      try {
        const intercepted = await tryHandleNativeHostCommand(event, command, args, windows, daemon);
        if (intercepted.handled) {
          return { ok: true, value: intercepted.value };
        }
        const { params: daemonArgs, timeoutMs } = splitDaemonInvokeArgs(command, args);
        if (quitLifecycle.committed && !daemon.isRunning()) {
          // beforeunload can unregister after stopAndWait. The surface is already
          // detached with its owning daemon; match the daemon's idempotent null reply.
          if (command === 'mark_openbitfun_control_surface_unready') return { ok: true, value: null };
          return {
            ok: false,
            error: `flint-daemon is shutting down while invoking '${command}'.`,
            code: 'app_quitting',
          };
        }
        const value = await daemon.invoke(command, daemonArgs, timeoutMs);
        return { ok: true, value };
      } catch (error) {
        const info = extractDaemonErrorInfo(error);
        if (
          !quitLifecycle.committed &&
          !isExpectedQuietInvokeError(command, args, info.error, info.code, info.data)
        ) {
          console.warn(`[flint:invoke] ${command} failed: ${info.error}`);
          appendElectronMainLogLine('warn', `[flint:invoke] ${command} failed: ${info.error}`);
        }
        return {
          ok: false,
          ...info,
        };
      }
    },
  );

  handle(IPC_CHANNELS.TRANSPORT_EMIT, (_event, eventName: string, payload?: unknown) => {
    windows.broadcastHostEvent({ event: eventName, payload });
  });

  handle(
    IPC_CHANNELS.TRANSPORT_EMIT_TO,
    (_event, target: string, eventName: string, payload?: unknown) => {
      windows.sendHostEventTo(target, { event: eventName, payload });
    },
  );

  handle(IPC_CHANNELS.DIALOG_OPEN, async (event, options?: OpenDialogPayload) => {
    const win = resolveSenderWindow(event);
    const properties: NonNullable<OpenDialogOptions['properties']> = [];
    properties.push(options?.directory ? 'openDirectory' : 'openFile');
    if (options?.multiple) properties.push('multiSelections');
    if (options?.canCreateDirectories) properties.push('createDirectory');

    const dialogOptions: OpenDialogOptions = {
      title: options?.title,
      defaultPath: options?.defaultPath,
      filters: options?.filters,
      properties,
    };

    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return options?.multiple ? result.filePaths : result.filePaths[0];
  });

  handle(IPC_CHANNELS.DIALOG_SAVE, async (event, options?: SaveDialogPayload) => {
    const win = resolveSenderWindow(event);
    const dialogOptions = buildSaveDialogOptions(options);
    const result = win
      ? await dialog.showSaveDialog(win, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions);
    return result.canceled ? null : (result.filePath ?? null);
  });

  handle(
    IPC_CHANNELS.DIALOG_MESSAGE,
    async (event, message: string, options?: MessageDialogPayload) => {
      const win = resolveSenderWindow(event);
      const boxOptions: MessageBoxOptions = {
        type: options?.kind ?? 'info',
        title: options?.title ?? 'Flint',
        message,
        buttons: [options?.okLabel ?? 'OK'],
      };
      if (win) {
        await dialog.showMessageBox(win, boxOptions);
      } else {
        await dialog.showMessageBox(boxOptions);
      }
    },
  );

  handle(IPC_CHANNELS.PATH_HOME_DIR, () => os.homedir());
  handle(IPC_CHANNELS.PATH_DOWNLOAD_DIR, () => app.getPath('downloads'));
  handle(IPC_CHANNELS.PATH_APP_DATA_DIR, () => resolveFlintDataDir());
  handle(IPC_CHANNELS.PATH_JOIN, (_event, parts: unknown) =>
    path.join(...validatePathJoinParts(parts)),
  );

  handle(IPC_CHANNELS.OPENER_OPEN_URL, async (_event, url: string) => {
    const parsed = new URL(url);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
      throw new Error(`Blocked external URL protocol: ${parsed.protocol}`);
    }
    await shell.openExternal(url);
  });

  handle(IPC_CHANNELS.OPENER_OPEN_PATH, async (_event, targetPath: string) => {
    const errorMessage = await shell.openPath(targetPath);
    if (errorMessage) {
      throw new Error(errorMessage);
    }
  });

  // At most one native watcher per trusted renderer. A late unlisten from a
  // previous document/subscription cannot close its successor.
  const themeWatches = new Map<number, { token: number; close: () => void }>();
  handle('flint:fs:watch-themes', (event, token: number) => {
    if (!Number.isSafeInteger(token) || token <= 0) throw new TypeError('Invalid theme watch token');
    const { sender, senderFrame } = event;
    if (!senderFrame) throw new Error('Missing theme watch owner');
    const owner = sender.id;
    themeWatches.get(owner)?.close();
    const stop = watchThemesDirectory(resolveFlintDataDir(), kind => {
      if (kind === 'invalidated') close();
      if (!sender.isDestroyed() && !senderFrame.detached) {
        try {
          senderFrame.send('flint:fs:theme-event', token, kind);
        } catch {
          close(); // The document may already be unloading.
        }
      }
    });
    function onNavigation(details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void {
      if (details.isMainFrame && !details.isSameDocument) close();
    }
    function close(): void {
      stop();
      themeWatches.delete(owner);
      sender.removeListener('destroyed', close);
      sender.removeListener('render-process-gone', close);
      sender.removeListener('did-start-navigation', onNavigation);
    }
    themeWatches.set(owner, { token, close });
    sender.once('destroyed', close);
    sender.once('render-process-gone', close);
    sender.on('did-start-navigation', onNavigation);
  });
  handle('flint:fs:unwatch-themes', ({ sender }, token: number) => {
    const current = themeWatches.get(sender.id);
    if (current && current.token === token) current.close();
  });

  handle(IPC_CHANNELS.FS_READ_FILE, async (_event, targetPath: string) => {
    return fs.readFile(targetPath);
  });

  handle(IPC_CHANNELS.FS_WRITE_FILE, async (_event, targetPath: string, data: Uint8Array) => {
    await fs.writeFile(targetPath, Buffer.from(data));
  });

  handle(
    IPC_CHANNELS.FS_WRITE_TEXT_FILE,
    async (_event, targetPath: string, content: string) => {
      await fs.writeFile(targetPath, content, 'utf8');
    },
  );

  handle(IPC_CHANNELS.FS_EXISTS, async (_event, targetPath: string) => {
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  });

  handle(
    IPC_CHANNELS.FS_MKDIR,
    async (_event, targetPath: string, options?: { recursive?: boolean }) => {
      await fs.mkdir(targetPath, { recursive: options?.recursive ?? false });
    },
  );

  handle(IPC_CHANNELS.FS_READ_DIR, async (_event, targetPath: string) => {
    // Keep the same root boundary during the initial/fallback scan, even
    // when attaching a watcher failed because themes is a link.
    if (path.resolve(targetPath) === path.resolve(themesDirectory(resolveFlintDataDir()))) {
      themeDirectoryIdentity(targetPath);
    }
    const entries = await fs.readdir(targetPath, { withFileTypes: true });
    return mapInBatches(entries, FS_READ_DIR_STAT_BATCH_SIZE, async entry => {
      const fullPath = path.join(targetPath, entry.name);
      let size: number | undefined;
      let mtimeMs: number | undefined;
      let isSymlink = entry.isSymbolicLink();
      try {
        const stat = await fs.lstat(fullPath);
        isSymlink = stat.isSymbolicLink();
        size = stat.size;
        mtimeMs = stat.mtimeMs;
      } catch {
        // Ignore stat failures for transient entries.
      }
      return {
        name: entry.name,
        isFile: entry.isFile(),
        isDirectory: entry.isDirectory(),
        isSymlink,
        size,
        mtimeMs,
      };
    });
  });

  handle(IPC_CHANNELS.CLIPBOARD_READ_TEXT, () => clipboard.readText());
  handle(IPC_CHANNELS.CLIPBOARD_WRITE_TEXT, (_event, text: string) => {
    clipboard.writeText(text);
  });
  handle(IPC_CHANNELS.CLIPBOARD_PASTE, event => {
    if (!event.sender || event.sender.isDestroyed()) {
      return false;
    }
    event.sender.paste();
    return true;
  });

  handle(IPC_CHANNELS.WINDOW_SHOW, event => {
    resolveSenderWindow(event)?.show();
  });
  handle(IPC_CHANNELS.WINDOW_SET_FOCUS, event => {
    resolveSenderWindow(event)?.focus();
  });
  handle(IPC_CHANNELS.WINDOW_MINIMIZE, event => {
    resolveSenderWindow(event)?.minimize();
  });
  handle(IPC_CHANNELS.WINDOW_MAXIMIZE, event => {
    resolveSenderWindow(event)?.maximize();
  });
  handle(IPC_CHANNELS.WINDOW_UNMAXIMIZE, event => {
    resolveSenderWindow(event)?.unmaximize();
  });
  handle(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE, event => {
    const win = resolveSenderWindow(event);
    if (!win) return;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });
  handle(IPC_CHANNELS.WINDOW_CLOSE, event => {
    resolveSenderWindow(event)?.close();
  });
  handle(IPC_CHANNELS.WINDOW_IS_VISIBLE, event => {
    return resolveSenderWindow(event)?.isVisible() ?? false;
  });
  handle(IPC_CHANNELS.WINDOW_IS_MINIMIZED, event => {
    return resolveSenderWindow(event)?.isMinimized() ?? false;
  });
  handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, event => {
    return resolveSenderWindow(event)?.isMaximized() ?? false;
  });
  handle(IPC_CHANNELS.WINDOW_IS_FULLSCREEN, event => {
    return resolveSenderWindow(event)?.isFullScreen() ?? false;
  });
  handle(IPC_CHANNELS.WINDOW_SCALE_FACTOR, event => {
    const win = resolveSenderWindow(event);
    if (!win) return 1;
    return getWindowScaleFactor(win);
  });
  handle(IPC_CHANNELS.WINDOW_SET_ZOOM, (event, factor: number) => {
    event.sender.setZoomFactor(factor);
  });

  handle(IPC_CHANNELS.WINDOW_START_DRAGGING, event => {
    const win = resolveSenderWindow(event);
    if (win) {
      startWindowMoveDragLoop(win);
    }
  });
  handle(
    IPC_CHANNELS.WINDOW_START_RESIZE_DRAGGING,
    (event, direction: WindowResizeDirection) => {
      const win = resolveSenderWindow(event);
      if (win && VALID_RESIZE_DIRECTIONS.has(direction)) {
        startWindowResizeDragLoop(win, direction);
      }
    },
  );
  handle(IPC_CHANNELS.WINDOW_STOP_DRAGGING, event => {
    stopWindowDragLoop(resolveSenderWindow(event));
  });

  // Window geometry & chrome controls
  handle(IPC_CHANNELS.WINDOW_GET_GEOMETRY, (event): WindowGeometryPayload => {
    const win = resolveSenderWindow(event);
    if (!win) {
      return {
        x: 0,
        y: 0,
        innerWidth: 0,
        innerHeight: 0,
        outerWidth: 0,
        outerHeight: 0,
        scaleFactor: 1,
        isMaximized: false,
        isDecorated: false,
      };
    }
    const bounds = win.getBounds();
    const [innerW, innerH] = win.getContentSize();
    const sf = getWindowScaleFactor(win);
    return {
      x: Math.round(bounds.x * sf),
      y: Math.round(bounds.y * sf),
      innerWidth: Math.round(innerW * sf),
      innerHeight: Math.round(innerH * sf),
      outerWidth: Math.round(bounds.width * sf),
      outerHeight: Math.round(bounds.height * sf),
      scaleFactor: sf,
      isMaximized: win.isMaximized(),
      isDecorated: windows.isWindowDecorated(win),
    };
  });

  handle(
    IPC_CHANNELS.WINDOW_GET_MONITOR_WORK_AREA,
    (event): MonitorWorkAreaPayload | null => {
      const win = resolveSenderWindow(event);
      const display = win
        ? screen.getDisplayMatching(win.getBounds())
        : screen.getPrimaryDisplay();
      if (!display) {
        return null;
      }
      const sf = display.scaleFactor || 1;
      return {
        position: {
          x: Math.round(display.bounds.x * sf),
          y: Math.round(display.bounds.y * sf),
        },
        size: {
          width: Math.round(display.bounds.width * sf),
          height: Math.round(display.bounds.height * sf),
        },
        workArea: {
          position: {
            x: Math.round(display.workArea.x * sf),
            y: Math.round(display.workArea.y * sf),
          },
          size: {
            width: Math.round(display.workArea.width * sf),
            height: Math.round(display.workArea.height * sf),
          },
        },
        scaleFactor: sf,
      };
    },
  );

  handle(IPC_CHANNELS.WINDOW_SET_BOUNDS, (event, bounds: WindowBoundsPayload) => {
    const win = resolveSenderWindow(event);
    if (!win) return;
    const current = win.getBounds();
    const sf = getWindowScaleFactor(win);
    win.setBounds({
      x: bounds.x !== undefined ? toDip(bounds.x, bounds.unit, sf) : current.x,
      y: bounds.y !== undefined ? toDip(bounds.y, bounds.unit, sf) : current.y,
      width:
        bounds.width !== undefined
          ? Math.max(1, toDip(bounds.width, bounds.unit, sf))
          : current.width,
      height:
        bounds.height !== undefined
          ? Math.max(1, toDip(bounds.height, bounds.unit, sf))
          : current.height,
    });
  });

  handle(IPC_CHANNELS.WINDOW_SET_SIZE, (event, size: WindowSizePayload) => {
    const win = resolveSenderWindow(event);
    if (!win) return;
    const sf = getWindowScaleFactor(win);
    const width = Math.max(1, toDip(size.width, size.unit, sf));
    const height = Math.max(1, toDip(size.height, size.unit, sf));
    win.setContentSize(width, height);
  });

  handle(IPC_CHANNELS.WINDOW_SET_POSITION, (event, position: WindowPositionPayload) => {
    const win = resolveSenderWindow(event);
    if (!win) return;
    const sf = getWindowScaleFactor(win);
    win.setPosition(
      toDip(position.x, position.unit, sf),
      toDip(position.y, position.unit, sf),
    );
  });

  handle(IPC_CHANNELS.WINDOW_SET_MIN_SIZE, (event, size: WindowSizePayload | null) => {
    const win = resolveSenderWindow(event);
    if (!win) return;
    if (size === null) {
      win.setMinimumSize(0, 0);
      return;
    }
    const sf = getWindowScaleFactor(win);
    win.setMinimumSize(
      Math.max(0, toDip(size.width, size.unit, sf)),
      Math.max(0, toDip(size.height, size.unit, sf)),
    );
  });

  handle(IPC_CHANNELS.WINDOW_SET_RESIZABLE, (event, resizable: boolean) => {
    resolveSenderWindow(event)?.setResizable(Boolean(resizable));
  });

  handle(IPC_CHANNELS.WINDOW_SET_DECORATIONS, (event, decorations: boolean) => {
    const win = resolveSenderWindow(event);
    if (win) {
      windows.setWindowDecorations(win, Boolean(decorations));
    }
  });

  handle(IPC_CHANNELS.WINDOW_SET_SKIP_TASKBAR, (event, skip: boolean) => {
    resolveSenderWindow(event)?.setSkipTaskbar(Boolean(skip));
  });

  handle(IPC_CHANNELS.WINDOW_SET_ALWAYS_ON_TOP, (event, alwaysOnTop: boolean) => {
    const win = resolveSenderWindow(event);
    if (!win) return;
    win.setAlwaysOnTop(Boolean(alwaysOnTop), alwaysOnTop ? 'floating' : 'normal');
  });

  handle(IPC_CHANNELS.WINDOW_SET_TITLE_BAR_STYLE, (event, style: WindowTitleBarStyle) => {
    const win = resolveSenderWindow(event);
    if (!win || process.platform !== 'darwin') return;
    if (typeof win.setWindowButtonVisibility === 'function') {
      win.setWindowButtonVisibility(style !== 'transparent');
    }
  });

  handle(IPC_CHANNELS.WINDOW_CENTER, event => {
    resolveSenderWindow(event)?.center();
  });

  // Multi-window registry (main, desktop-card, spark-pip, auxiliary)
  handle(
    IPC_CHANNELS.WINDOW_OPEN_AUXILIARY,
    (_event, options: OpenAuxiliaryWindowPayload) => windows.openAuxiliaryWindow(options),
  );
  handle(IPC_CHANNELS.WINDOW_CLOSE_BY_LABEL, (_event, label: string) =>
    windows.closeWindowByLabel(label),
  );
  handle(IPC_CHANNELS.WINDOW_FOCUS_BY_LABEL, (_event, label: string) =>
    windows.focusWindowByLabel(label),
  );
  handle(IPC_CHANNELS.WINDOW_LIST_OPEN, () => windows.listOpenWindows());
  handle(IPC_CHANNELS.WINDOW_SNAP_CORNER, (_event, label: string, corner: WindowCorner) =>
    windows.snapWindowToCorner(label, corner),
  );

  ipcMain.on(IPC_CHANNELS.LOG_FORWARD, (event, level: string, message: string) => {
    if (!windows.allowsIpc(event, IPC_CHANNELS.LOG_FORWARD, [])) return;
    message = safeDiagnosticText(String(message));
    appendRendererLogLine(level, message);
    if (level === 'error') {
      console.error(`[renderer:error] ${message}`);
    } else if (level === 'warn') {
      console.warn(`[renderer] ${message}`);
    } else {
      console.log(`[renderer:${level}] ${message}`);
    }
  });

  ipcMain.on(IPC_CHANNELS.DIAGNOSTICS_APPEND_EVENTS, (event, events: unknown) => {
    if (!windows.allowsIpc(event, IPC_CHANNELS.DIAGNOSTICS_APPEND_EVENTS, [])) return;
    if (!Array.isArray(events) || events.length === 0) return;
    try {
      void getUiFreezeDiagnosticsWriter().appendEvents(events);
    } catch {
      // Best-effort diagnostics persistence; never throw into Electron main.
    }
  });
}

export interface ElectronSessionLogPaths {
  dir: string;
  webview: string;
  electron: string;
  daemon: string;
}

let sessionLogPaths: ElectronSessionLogPaths | null = null;

export function formatElectronLogLine(
  source: 'webview' | 'electron' | 'daemon',
  level: string,
  message: string,
  timestampIso: string = new Date().toISOString(),
): string {
  return `[${timestampIso}][${level.toUpperCase()}][${source}] ${safeDiagnosticText(message)}\n`;
}

export function createElectronSessionLogPaths(
  options?: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
  },
): ElectronSessionLogPaths {
  const env = options?.env ?? process.env;
  const now = options?.now ?? new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}T${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const dir =
    env.FLINT_SESSION_LOG_DIR?.trim() ||
    path.join(resolveFlintDataDir(env), 'logs', `electron-${stamp}`);
  return {
    dir,
    webview: path.join(dir, 'webview.log'),
    electron: path.join(dir, 'electron.log'),
    daemon: path.join(dir, 'daemon.log'),
  };
}

function initElectronSessionLogFile(): void {
  if (sessionLogPaths) return;
  try {
    const paths = createElectronSessionLogPaths();
    fsSync.mkdirSync(paths.dir, { recursive: true });
    process.env.FLINT_SESSION_LOG_DIR = paths.dir;
    sessionLogPaths = paths;
    recordElectronStartupMilestone('session_log_initialized', {
      pid: process.pid,
      platform: process.platform,
    });
  } catch {
    sessionLogPaths = null;
  }
}

function appendLogFile(
  filePath: string | undefined,
  source: 'webview' | 'electron' | 'daemon',
  level: string,
  message: string,
): void {
  if (!filePath) return;
  const line = formatElectronLogLine(source, level, message);
  fsSync.appendFile(filePath, line, () => {
    // Best-effort log persistence; never block or throw into Electron main.
  });
}

function appendRendererLogLine(level: string, message: string): void {
  appendLogFile(sessionLogPaths?.webview, 'webview', level, message);
}

function appendElectronMainLogLine(level: string, message: string): void {
  appendLogFile(sessionLogPaths?.electron, 'electron', level, message);
}

// Quit-path evidence must survive a forced exit: thread-pooled appends can be
// dropped by process.exit(), so the shutdown stages append synchronously.
function appendElectronMainLogLineSync(level: string, message: string): void {
  const filePath = sessionLogPaths?.electron;
  if (!filePath) return;
  try {
    fsSync.appendFileSync(filePath, formatElectronLogLine('electron', level, message));
  } catch {
    // Best-effort persistence; never crash the quit path on logging.
  }
}

function appendDaemonLogLine(level: string, message: string): void {
  appendLogFile(sessionLogPaths?.daemon, 'daemon', level, message);
}

function recordElectronStartupMilestone(
  phase: string,
  detail?: Record<string, unknown>,
): void {
  const elapsedMs = Math.max(0, Date.now() - electronProcessStartMs);
  const suffix = detail ? ` ${JSON.stringify(detail)}` : '';
  appendElectronMainLogLine('info', `[startup] ${phase} (+${elapsedMs}ms)${suffix}`);
}

function createMainWindow(options?: {
  smokeMode?: boolean;
  bootstrapState?: ReturnType<typeof loadStartupBootstrapState>;
}): BrowserWindow {
  const smokeMode = options?.smokeMode ?? false;
  const isMac = process.platform === 'darwin';
  const isWindows = process.platform === 'win32';
  const persisted = smokeMode ? { width: 1200, height: 800 } : loadPersistedWindowBounds();
  const appIconPath = resolveAppIconPath();
  const bootstrap =
    options?.bootstrapState?.payload ??
    loadStartupBootstrapState({
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    }).payload;
  currentAppLocale = bootstrap.locale;

  const buildMainWindowOptions = (
    useNativeMaterial: boolean,
  ): BrowserWindowConstructorOptions => {
    const effectiveBootstrap = {
      ...bootstrap,
      nativeSidebarMaterial: useNativeMaterial,
    };
    return {
      title: 'Flint',
      ...(appIconPath ? { icon: appIconPath } : {}),
      ...(!smokeMode && persisted.x !== undefined ? { x: persisted.x } : {}),
      ...(!smokeMode && persisted.y !== undefined ? { y: persisted.y } : {}),
      width: persisted.width,
      height: persisted.height,
      minWidth: 800,
      minHeight: 600,
      show: false,
      titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
      backgroundColor: useNativeMaterial ? '#00000000' : bootstrap.appearance.bgPrimary,
      ...(isMac && useNativeMaterial
        ? { trafficLightPosition: { x: 14, y: 14 }, vibrancy: 'sidebar' as const }
        : isMac
          ? { trafficLightPosition: { x: 14, y: 14 } }
          : {}),
      ...(isWindows && useNativeMaterial ? { backgroundMaterial: 'acrylic' as const } : {}),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        ...(isHiddenSandboxWindow ? { backgroundThrottling: false } : {}),
        additionalArguments: [
          ...windowManager.bridgeArguments('main', MAIN_WINDOW_LABEL),
          encodeBootstrapArg(effectiveBootstrap),
        ],
      },
    };
  };

  const wantNativeMaterial = !smokeMode && bootstrap.nativeSidebarMaterial;
  let win: BrowserWindow;
  if (wantNativeMaterial && (isWindows || isMac)) {
    try {
      win = new BrowserWindow(buildMainWindowOptions(true));
    } catch (error) {
      console.warn(
        '[flint:window] Native window material unavailable, falling back to opaque background:',
        error instanceof Error ? error.message : String(error),
      );
      win = new BrowserWindow(buildMainWindowOptions(false));
    }
  } else {
    win = new BrowserWindow(buildMainWindowOptions(wantNativeMaterial));
  }

  windowManager.registerMainWindow(win, false);

  if (!smokeMode) {
    attachWindowBoundsPersistence(win, {
      shouldPersist: () => !isMainWindowTransientGeometry,
    });

    win.on('close', event => {
      if (quitLifecycle.closingWindows || isSmokeTestMode) {
        return;
      }
      event.preventDefault();
      windowManager.sendHostEventTo(MAIN_WINDOW_LABEL, {
        event: 'openbitfun_main_window_close_requested',
        payload: null,
      });
    });

    attachMainWindowReveal(win, {
      maximized: persisted.maximized,
      hidden: isHiddenSandboxWindow,
      onRevealed: trigger => {
        recordElectronStartupMilestone('main_window_shown', {
          trigger,
          maximized: Boolean(persisted.maximized),
        });
      },
    });
    mainWindowDiagnosticsWatchdog?.dispose();
    mainWindowDiagnosticsWatchdog = attachMainWindowDiagnosticsWatchdog(win, {
      writer: getUiFreezeDiagnosticsWriter(),
      getAppMetrics: () => app.getAppMetrics(),
      onLog: (level, message) => appendElectronMainLogLine(level, message),
    });
  }

  win.on('closed', () => {
    stopWindowDragLoop(win);
    if (mainWindow === win) {
      mainWindowDiagnosticsWatchdog?.dispose();
      mainWindowDiagnosticsWatchdog = null;
      mainWindow = null;
      quitLifecycle.mainClosed();
    }
  });
  if (!smokeMode) {
    windowManager.loadRenderer(win);
  }

  return win;
}

/** Compatibility delegate; GET/HEAD and security policy have one protocol owner. */
export function handleDesktopHtmlPreview(request: Request, invoke: DaemonInvokeFn): Promise<Response> {
  return handleFlintPreviewProtocolRequest(request, { daemonInvoke: invoke });
}

function registerDesktopProtocols(allowWorkbenchRevision: boolean): void {
  const daemonInvoke: DaemonInvokeFn = (cmd, args) => daemonClient.invoke(cmd, args);
  registerFlintAppProtocolHandler({ daemonInvoke, allowWorkbenchRevision, uiTrack: activeUiTrack });
}

interface SmokeProbeBridgeResult {
  present: boolean;
  host: string | null;
  protocolVersion: number | null;
  platform: string | null;
  apis: {
    transportInvoke: boolean;
    window: boolean;
    dialog: boolean;
    fs: boolean;
    path: boolean;
    opener: boolean;
    clipboard: boolean;
  };
}

interface SmokeProbeExecutionResult {
  bridge: SmokeProbeBridgeResult;
  uiNextMounted: boolean;
  uiNextShellMounted: boolean;
  uiNextChatMounted: boolean;
  sidebarTextLength: number;
  rpc: {
    daemon_ping?: unknown;
    get_app_version?: unknown;
    get_system_info?: unknown;
    get_i18n_config?: unknown;
    debug_devtools_available?: unknown;
    get_prevent_sleep_enabled?: unknown;
  };
  rpcErrors: Record<string, string>;
}

interface SmokeTestResult {
  ok: boolean;
  uiTrack: UiTrack;
  uiNextMounted: boolean;
  uiNextShellMounted?: boolean;
  uiNextChatMounted?: boolean;
  sidebarTextLength?: number;
  durationMs: number;
  rendererUrl: string;
  daemonBinary: string | null;
  daemonRunning: boolean;
  bridge: SmokeProbeBridgeResult | null;
  rpc: SmokeProbeExecutionResult['rpc'] | null;
  rpcErrors: Record<string, string>;
  pageErrors: string[];
  consoleErrors: string[];
  error?: string;
}

async function runSmokeTest(): Promise<void> {
  const startedAt = Date.now();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  let finished = false;
  let rendererUrl = '';
  let settleTimer: NodeJS.Timeout | null = null;
  let cleanupSmokeListeners: (() => void) | null = null;

  const finalize = (result: SmokeTestResult): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timeoutHandle);
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    cleanupSmokeListeners?.();
    cleanupSmokeListeners = null;
    console.log(`[FLINT_ELECTRON_SMOKE_RESULT] ${JSON.stringify(result)}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    setPreventSleepActive(false);
    daemonClient.stop();
    app.exit(result.ok ? 0 : 1);
  };

  const timeoutHandle = setTimeout(() => {
    finalize({
      ok: false,
      uiTrack: activeUiTrack,
      uiNextMounted: false,
      durationMs: Date.now() - startedAt,
      rendererUrl,
      daemonBinary: resolvedDaemonBinaryPath ?? null,
      daemonRunning: daemonClient.isRunning(),
      bridge: null,
      rpc: null,
      rpcErrors: {},
      pageErrors,
      consoleErrors,
      error: `Smoke test timed out after ${SMOKE_TEST_TIMEOUT_MS}ms`,
    });
  }, SMOKE_TEST_TIMEOUT_MS);

  try {
    registerDesktopProtocols(false);
    registerIpcHandlers();
    daemonClient.start();

    const win = createMainWindow({ smokeMode: true });
    mainWindow = win;
    const { webContents } = win;

    const onConsoleMessage = (details: Electron.Event & { level: string; message: string; sourceId: string; lineNumber: number }) => {
      if (details.level === 'error') {
        const location = details.sourceId ? ` (${details.sourceId}:${details.lineNumber})` : '';
        const formatted = safeDiagnosticText(`${details.message}${location}`);
        consoleErrors.push(formatted);
        console.error(`[smoke:console-error] ${formatted}`);
        if (details.message.startsWith('Uncaught ')) {
          pageErrors.push(formatted);
        }
      }
    };
    const onPreloadError = (_event: Electron.Event, preloadPath: string, error: Error) => {
      const formatted = safeDiagnosticText(`preload-error (${preloadPath}): ${error?.message ?? String(error)}`);
      pageErrors.push(formatted);
      console.error(`[smoke:preload-error] ${formatted}`);
    };
    const onRenderProcessGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails) => {
      const formatted = `render-process-gone: reason=${details.reason} exitCode=${details.exitCode}`;
      pageErrors.push(formatted);
      console.error(`[smoke:render-process-gone] ${formatted}`);
    };

    webContents.on('console-message', onConsoleMessage as unknown as (...args: unknown[]) => void);
    webContents.on('preload-error', onPreloadError);
    webContents.on('render-process-gone', onRenderProcessGone);

    let onFinishLoad: (() => void) | null = null;
    let onFailLoad:
      | ((
          event: Electron.Event,
          errorCode: number,
          errorDescription: string,
          validatedURL: string,
          isMainFrame: boolean,
        ) => void)
      | null = null;

    cleanupSmokeListeners = () => {
      if (!webContents.isDestroyed()) {
        if (onFinishLoad) webContents.removeListener('did-finish-load', onFinishLoad);
        if (onFailLoad) webContents.removeListener('did-fail-load', onFailLoad);
        webContents.removeListener(
          'console-message',
          onConsoleMessage as unknown as (...args: unknown[]) => void,
        );
        webContents.removeListener('preload-error', onPreloadError);
        webContents.removeListener('render-process-gone', onRenderProcessGone);
      }
      onFinishLoad = null;
      onFailLoad = null;
    };

    const loadedPromise = new Promise<void>((resolve, reject) => {
      onFinishLoad = () => {
        if (onFailLoad && !webContents.isDestroyed()) {
          webContents.removeListener('did-fail-load', onFailLoad);
        }
        onFinishLoad = null;
        onFailLoad = null;
        resolve();
      };
      onFailLoad = (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) return;
        if (onFinishLoad && !webContents.isDestroyed()) {
          webContents.removeListener('did-finish-load', onFinishLoad);
        }
        onFinishLoad = null;
        onFailLoad = null;
        const formatted = `did-fail-load (${errorCode}): ${errorDescription} [${validatedURL}]`;
        pageErrors.push(formatted);
        reject(new Error(formatted));
      };
      webContents.once('did-finish-load', onFinishLoad);
      webContents.on('did-fail-load', onFailLoad);
    });

    rendererUrl = windowManager.loadRenderer(win);
    await loadedPromise;

    // Allow initial module scripts a brief settle window so synchronous bootstrap errors surface.
    await new Promise<void>(resolve => {
      settleTimer = setTimeout(() => {
        settleTimer = null;
        resolve();
      }, 400);
    });

    const probeScript = `
      (async () => {
        const host = window.__FLINT_DESKTOP_HOST__;
        const bridge = {
          present: Boolean(host && typeof host === 'object'),
          host: host && typeof host.host === 'string' ? host.host : null,
          protocolVersion: host && typeof host.protocolVersion === 'number' ? host.protocolVersion : null,
          platform: host && typeof host.platform === 'string' ? host.platform : null,
          apis: {
            transportInvoke: Boolean(host && host.transport && typeof host.transport.invoke === 'function'),
            window: Boolean(host && host.window && typeof host.window === 'object'),
            dialog: Boolean(host && host.dialog && typeof host.dialog === 'object'),
            fs: Boolean(host && host.fs && typeof host.fs === 'object'),
            path: Boolean(host && host.path && typeof host.path === 'object'),
            opener: Boolean(host && host.opener && typeof host.opener === 'object'),
            clipboard: Boolean(host && host.clipboard && typeof host.clipboard === 'object'),
          },
        };
        const rpc = {};
        const rpcErrors = {};
        const commands = [
          'daemon_ping',
          'get_app_version',
          'get_system_info',
          'get_i18n_config',
          'debug_devtools_available',
          'get_prevent_sleep_enabled',
        ];
        if (bridge.apis.transportInvoke) {
          for (const cmd of commands) {
            try {
              rpc[cmd] = await host.transport.invoke(cmd);
            } catch (err) {
              rpcErrors[cmd] = err instanceof Error ? err.message : String(err);
            }
          }
        } else {
          for (const cmd of commands) {
            rpcErrors[cmd] = 'window.__FLINT_DESKTOP_HOST__.transport.invoke is unavailable';
          }
        }
        // Wait briefly for lazy ChatScene & initial daemon hydration when on next track
        const deadline = Date.now() + 1800;
        while (Date.now() < deadline) {
          const hasShell = Boolean(document.querySelector('[data-flint-shell="ready"]'));
          const hasChat = Boolean(document.querySelector('[data-scene="chat"]'));
          if (hasShell && hasChat) break;
          await new Promise(r => setTimeout(r, 60));
        }
        const uiNextMounted = Boolean(document.querySelector('[data-flint-ui-next="ready"]'));
        const uiNextShellMounted = Boolean(document.querySelector('[data-flint-shell="ready"]'));
        const uiNextChatMounted = Boolean(document.querySelector('[data-scene="chat"]'));
        const asideEl = document.querySelector('aside');
        const sidebarTextLength = asideEl ? (asideEl.textContent || '').trim().length : 0;
        return { bridge, uiNextMounted, uiNextShellMounted, uiNextChatMounted, sidebarTextLength, rpc, rpcErrors };
      })()
    `;

    const probe = (await webContents.executeJavaScript(probeScript, true)) as SmokeProbeExecutionResult;

    const apis = probe.bridge.apis;
    const bridgeOk =
      probe.bridge.present &&
      probe.bridge.host === 'electron' &&
      apis.transportInvoke &&
      apis.window &&
      apis.dialog &&
      apis.fs &&
      apis.path &&
      apis.opener &&
      apis.clipboard;

    const pingResult = probe.rpc.daemon_ping as { pong?: unknown } | undefined;
    const versionResult = probe.rpc.get_app_version;
    const sysInfoResult = probe.rpc.get_system_info as { platform?: unknown; arch?: unknown } | undefined;
    const i18nResult = probe.rpc.get_i18n_config as
      | { currentLanguage?: unknown; fallbackLanguage?: unknown }
      | undefined;
    const devtoolsAvailable = probe.rpc.debug_devtools_available;
    const preventSleepEnabled = probe.rpc.get_prevent_sleep_enabled;

    const rpcOk =
      Object.keys(probe.rpcErrors).length === 0 &&
      pingResult?.pong === true &&
      typeof versionResult === 'string' &&
      versionResult.length > 0 &&
      typeof sysInfoResult?.platform === 'string' &&
      typeof sysInfoResult?.arch === 'string' &&
      typeof i18nResult?.currentLanguage === 'string' &&
      typeof i18nResult?.fallbackLanguage === 'string' &&
      devtoolsAvailable === true &&
      preventSleepEnabled === false;

    const trackUiOk =
      activeUiTrack !== 'next' || (probe.uiNextMounted && probe.uiNextShellMounted);
    const ok =
      bridgeOk &&
      rpcOk &&
      trackUiOk &&
      pageErrors.length === 0 &&
      (activeUiTrack !== 'next' || consoleErrors.length === 0);
    const failureReasons: string[] = [];
    if (!bridgeOk) failureReasons.push('Desktop host bridge verification failed');
    if (!rpcOk) failureReasons.push(`Daemon RPC verification failed: ${JSON.stringify(probe.rpcErrors)}`);
    if (!trackUiOk) failureReasons.push('web-ui-next AppShell markers not mounted');
    if (pageErrors.length > 0) failureReasons.push(`Uncaught renderer page errors (${pageErrors.length})`);
    if (activeUiTrack === 'next' && consoleErrors.length > 0) {
      failureReasons.push(`Renderer console errors (${consoleErrors.length})`);
    }

    finalize({
      ok,
      uiTrack: activeUiTrack,
      uiNextMounted: probe.uiNextMounted,
      uiNextShellMounted: probe.uiNextShellMounted,
      uiNextChatMounted: probe.uiNextChatMounted,
      sidebarTextLength: probe.sidebarTextLength,
      durationMs: Date.now() - startedAt,
      rendererUrl,
      daemonBinary: resolvedDaemonBinaryPath ?? null,
      daemonRunning: daemonClient.isRunning(),
      bridge: probe.bridge,
      rpc: probe.rpc,
      rpcErrors: probe.rpcErrors,
      pageErrors,
      consoleErrors,
      ...(failureReasons.length > 0 ? { error: failureReasons.join('; ') } : {}),
    });
  } catch (error) {
    finalize({
      ok: false,
      uiTrack: activeUiTrack,
      uiNextMounted: false,
      durationMs: Date.now() - startedAt,
      rendererUrl,
      daemonBinary: resolvedDaemonBinaryPath ?? null,
      daemonRunning: daemonClient.isRunning(),
      bridge: null,
      rpc: null,
      rpcErrors: {},
      pageErrors,
      consoleErrors,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function syncStartupConfigSideEffects(
  initialSideEffects?: StartupHostSideEffects,
): Promise<void> {
  if (initialSideEffects?.loadedFromDisk) {
    if (typeof initialSideEffects.preventSleep === 'boolean') {
      setPreventSleepActive(initialSideEffects.preventSleep);
    }
    if (typeof initialSideEffects.launchAtLogin === 'boolean') {
      setLaunchAtLoginEnabled(initialSideEffects.launchAtLogin);
    }
    if (typeof initialSideEffects.locale === 'string' && initialSideEffects.locale.trim()) {
      currentAppLocale = initialSideEffects.locale.trim();
      trayController?.setLocale(currentAppLocale);
    }
    return;
  }

  if (!daemonClient.isRunning()) return;

  await Promise.allSettled([
    daemonClient
      .invoke<unknown>('get_config', {
        request: { path: 'app.prevent_sleep', skipRetryOnNotFound: true },
      })
      .then(preventSleep => {
        if (typeof preventSleep === 'boolean') {
          setPreventSleepActive(preventSleep);
        }
      }),
    daemonClient
      .invoke<unknown>('get_config', {
        request: { path: 'system.launch_at_login', skipRetryOnNotFound: true },
      })
      .then(launchAtLogin => {
        if (typeof launchAtLogin === 'boolean') {
          setLaunchAtLoginEnabled(launchAtLogin);
        }
      }),
    daemonClient
      .invoke<unknown>('get_config', {
        request: { path: 'app.language', skipRetryOnNotFound: true },
      })
      .then(language => {
        if (typeof language === 'string' && language.trim()) {
          currentAppLocale = language.trim();
          trayController?.setLocale(currentAppLocale);
        }
      }),
  ]);
}

function cleanupNonDaemonProcessResources(): void {
  mainWindowDiagnosticsWatchdog?.dispose();
  mainWindowDiagnosticsWatchdog = null;
  notificationOverlay.dispose();
  setPreventSleepActive(false);
  trayController?.destroy();
  trayController = null;
}

async function cleanupProcessResourcesAsync(graceMs: number = 3000): Promise<void> {
  // 退出已不可逆，正式将更新流程交棒给外部 Waiter，不再取消。
  armedUpdateWaiterPid = null;
  appendElectronMainLogLineSync('info', 'Shutting down Electron host and flint-daemon');
  try {
    appendElectronMainLogLineSync(
      'info',
      'cleanup: releasing native resources (watchdog/tray/overlay/power-save)',
    );
    cleanupNonDaemonProcessResources();
    appendElectronMainLogLineSync('info', 'cleanup: native resources released');
  } finally {
    appendElectronMainLogLineSync('info', `cleanup: stopping flint-daemon (grace=${graceMs}ms)`);
    await daemonClient.stopAndWait(graceMs);
    appendElectronMainLogLineSync('info', 'cleanup: flint-daemon stop sequence settled');
  }
}

const SPARK_IDB_MIGRATION_DELAY_MS = 6_000;
let sparkIdbMigrationScheduled = false;

/**
 * One-time, best-effort migration of Spark browser-local IndexedDB data
 * (e.g. SnapShelf photos) from legacy Tauri/WebView2 profiles into this
 * shell's own storage partitions. Runs off the critical path; every failure
 * is logged and swallowed. See sparkIdbMigration.ts for the root cause.
 */
function scheduleSparkLocalStorageMigration(): void {
  if (process.platform !== 'win32' || sparkIdbMigrationScheduled || isSmokeTestMode) return;
  sparkIdbMigrationScheduled = true;
  const timer = setTimeout(() => {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() || path.join(app.getPath('home'), 'AppData', 'Local');
    void runSparkLocalStorageMigration({
      sessionFromPath: (dir) => session.fromPath(dir),
      createHiddenWindow: (options) => {
        const win = new BrowserWindow({
          ...(options as { webPreferences?: Record<string, unknown> }),
          show: false,
          width: 480,
          height: 360,
        });
        return {
          loadURL: (url) => win.loadURL(url),
          webContents: win.webContents,
          destroy: () => win.destroy(),
        };
      },
      localAppData,
      targetProfile: app.getPath('sessionData'),
      sparksRoot: resolveSparksRootDir(),
      markerPath: path.join(resolveFlintDataDir(), 'data', 'spark-local-storage-import.json'),
      log: (...parts) => console.log('[spark-idb-migration]', ...parts),
    })
      .then((report: SparkLocalStorageMigrationReport) => {
        if (report.skipped) return;
        console.log(
          '[spark-idb-migration] complete:',
          JSON.stringify({
            profilesProbed: report.profilesProbed,
            snapshotsRead: report.snapshotsRead,
            recordsRead: report.recordsRead,
            imports: report.imports,
            errors: report.errors,
          }),
        );
      })
      .catch((error: unknown) => {
        console.log('[spark-idb-migration] failed:', error instanceof Error ? error.message : String(error));
      });
  }, SPARK_IDB_MIGRATION_DELAY_MS);
  timer.unref?.();
}

function bootstrapElectronMain(): void {
  app.setName('Flint');
  // Keep Chromium caches/LocalStorage isolated inside %APPDATA%/flint/electron-userdata
  // so they never clutter Flint's shared config/data root (%APPDATA%/flint).
  let pendingLegacyThemesAppDataRoot: string | null = null;
  if (sandboxUserDataDir) {
    // Set both before app.ready so Chromium's profile, cache, and local storage stay isolated.
    app.setPath('userData', sandboxUserDataDir);
    app.setPath('sessionData', sandboxUserDataDir);
  } else {
    const appDataRoot = app.getPath('appData');
    app.setPath('userData', path.join(appDataRoot, 'flint', 'electron-userdata'));
    pendingLegacyThemesAppDataRoot = appDataRoot;
  }
  if (process.platform === 'win32') {
    app.setAppUserModelId('dev.yunmeng.flint');
  }

  registerFlintAppSchemePrivileges();

  // Signals, tray, updater, restart, and native menu quit share the same veto.
  const onTerminationSignal = (): void => {
    if (isSmokeTestMode) {
      quitWatchdog.arm('termination signal');
      void cleanupProcessResourcesAsync().finally(() => app.exit(0));
    } else app.quit();
  };
  process.on('SIGINT', onTerminationSignal);
  process.on('SIGTERM', onTerminationSignal);

  if (isSmokeTestMode) {
    initElectronSessionLogFile();
    void app.whenReady().then(() => {
      void runSmokeTest();
    });
    return;
  }

  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  // Initialize session logs only after acquiring the single-instance lock so
  // secondary launches that immediately exit do not leave empty electron-* dirs.
  initElectronSessionLogFile();

  app.on('second-instance', () => {
    if (quitLifecycle.closingWindows) return;
    const target = resolveMainWindowTarget();
    if (target) {
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    }
  });

  void app.whenReady().then(() => {
    recordElectronStartupMilestone('app_ready');
    registerDesktopProtocols(activeUiTrack !== 'next');
    registerIpcHandlers();
    applyMacosApplicationMenu('system');
    daemonClient.start();
    recordElectronStartupMilestone('daemon_spawned', {
      binaryResolved: Boolean(resolvedDaemonBinaryPath),
    });
    const bootstrapState = loadStartupBootstrapState({
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    });
    mainWindow = createMainWindow({ bootstrapState });
    recordElectronStartupMilestone('main_window_created', {
      nativeSidebarMaterial: bootstrapState.payload.nativeSidebarMaterial,
      appearanceId: bootstrapState.payload.appearance.id,
    });
    scheduleSparkLocalStorageMigration();
    void syncStartupConfigSideEffects(bootstrapState.sideEffects);

    // Keep legacy theme migration and tray creation off the critical path to first paint.
    // The renderer triggers `initialize_tray_after_startup` after the shell becomes interactive,
    // and close-to-tray initializes the tray on demand; this timer is only a safety net.
    if (pendingLegacyThemesAppDataRoot) {
      const legacyRoot = pendingLegacyThemesAppDataRoot;
      const legacySyncTimer = setTimeout(() => {
        syncLegacyThemesDirectory(legacyRoot);
      }, 0);
      legacySyncTimer.unref?.();
    }
    const trayFallbackTimer = setTimeout(() => {
      if (!quitLifecycle.committed && !isSmokeTestMode) {
        ensureTrayInitialized();
      }
    }, TRAY_STARTUP_FALLBACK_MS);
    trayFallbackTimer.unref?.();

    app.on('activate', () => {
      if (quitLifecycle.closingWindows) return;
      const target = resolveMainWindowTarget();
      if (target && !target.isDestroyed()) {
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
        return;
      }
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      }
    });
  });

  app.on('before-quit', event => {
    const win = mainWindow;
    quitLifecycle.beforeQuit(event, win && !win.isDestroyed() ? () => win.close() : null);
  });
  app.on('browser-window-created', (_event, win) => {
    win.webContents.on('will-prevent-unload', event => {
      quitLifecycle.onUnloadVeto(event, () => {
        if (win.isMinimized()) win.restore();
        if (!win.isVisible()) win.show();
        const strings = resolveTrayStrings(currentAppLocale);
        const discard = dialog.showMessageBoxSync(win, {
          type: 'warning', title: 'Flint', message: strings.discardPrompt,
          buttons: [strings.cancel, strings.quitApp], cancelId: 0, defaultId: 0,
        }) === 1;
        if (!discard) {
          cancelArmedUpdateWaiter('unload-veto');
          windowManager.broadcastHostEvent({
            event: 'app-update://apply-aborted',
            payload: { reason: 'unload-veto' },
          });
        }
        return discard;
      });
    });
  });
  app.on('will-quit', event => {
    void quitLifecycle.willQuit(event);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

if (typeof process !== 'undefined' && Boolean(process.versions?.electron)) {
  bootstrapElectronMain();
}
