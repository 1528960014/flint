import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isDaemonNotificationFrame,
  isDaemonResponseFrame,
  type DaemonErrorObject,
  type DaemonRequestFrame,
  type HostEventEnvelope,
} from './protocol.ts';

export const MAX_DAEMON_LINE_BYTES = 64 * 1024 * 1024; // 64 MiB
const OVERFLOW_PREVIEW_BYTES = 512;
const DEFAULT_SHUTDOWN_GRACE_MS = 50;
// Only the interactive Chrome approval command gets this longer deadline. Leave
// room for the daemon to report a CLI timeout over stdio before the UI expires.
const SLIPWING_CONNECT_RPC_TIMEOUT_MS = 130_000;
const RESTART_STABLE_MS = 30_000;
const LAGGED_EVENT = 'flint://event-stream-lagged';

// The stdio daemon writes the routing fields before params/result/error. Only
// trust this top-level header, never an id or method found inside a payload.
const overflowHeader = /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?(?:"method"\s*:\s*"host\/event"|"id"\s*:\s*"([^"]+)"\s*,\s*"(?:result|error)"\s*:)/;

const DIAGNOSTIC_LINE_BYTES = 4096;
const REDACTED = '[credential-bearing diagnostic redacted]';
const sensitiveKey = /(?:authorization|api[_-]?key|token|secret|password|passwd)$/i;
const credentialLine = /(?:authorization|api[_-]?key|token|secret|password|passwd)[\x5c'"\s]*[:=]|\b(?:bearer|basic)\s+\S|:\/\/[^\s/?#]*@|\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[bp]-|AIza|AKIA|ASIA)[a-z0-9_-]+/i;

// Treat the whole credential-bearing line as private (including quoted and
// escaped values). In particular, never keep an oversized URL's raw prefix.
export function safeDiagnosticText(text: string): string {
  return text.split('\n').map(line => {
    if (Buffer.byteLength(line) > DIAGNOSTIC_LINE_BYTES) return '[oversized diagnostic line omitted]';
    return credentialLine.test(line) ? REDACTED : line;
  }).join('\n');
}

export function safeDiagnosticData(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return safeDiagnosticText(value);
  if (!value || typeof value !== 'object') return value;
  if (depth >= 32) return '[nested diagnostic omitted]';
  if (Array.isArray(value)) return value.map(item => safeDiagnosticData(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [safeDiagnosticText(key), sensitiveKey.test(key) ? REDACTED : safeDiagnosticData(item, depth + 1)]));
}

/**
 * Structured error preserving JSON-RPC `{ code, message, data }` returned by
 * `flint-daemon` so callers (e.g. `ExternalSourceOperationError` handling) can
 * inspect machine-readable codes and payloads.
 */
export class DaemonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  readonly rpcMessage: string;

  constructor(error: DaemonErrorObject) {
    const message = safeDiagnosticText(String(error.message));
    const data = safeDiagnosticData(error.data);
    super(safeDiagnosticText(data === undefined ? message
      : `${message}: ${typeof data === 'string' ? data : JSON.stringify(data)}`));
    this.name = 'DaemonRpcError';
    this.code = error.code;
    this.data = data;
    this.rpcMessage = message;
  }
}

export interface NdjsonLineSplitter {
  push(chunk: Buffer | string): void;
  flush(): void;
  reset(): void;
}

/**
 * Splits chunked `Buffer` streams on `\n` (0x0a) while stripping optional `\r`
 * (0x0d), preserving multi-byte UTF-8 characters split across chunks, and
 * bounding per-line memory to `maxLineBytes`.
 */
export function createNdjsonLineSplitter(
  onLine: (line: string) => void,
  onOverflow?: (maxLineBytes: number, prefix?: string) => void,
  maxLineBytes: number = MAX_DAEMON_LINE_BYTES,
): NdjsonLineSplitter {
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let overflowed = false;

  const extractPrefix = (tail: Buffer): string => {
    const parts: Buffer[] = [];
    let remaining = OVERFLOW_PREVIEW_BYTES;
    for (const c of chunks) {
      if (remaining <= 0) break;
      const take = c.subarray(0, remaining);
      parts.push(take);
      remaining -= take.length;
    }
    if (remaining > 0 && tail.length > 0) {
      parts.push(tail.subarray(0, remaining));
    }
    return Buffer.concat(parts).toString('utf8');
  };

  const decodeSegment = (tail: Buffer): string => {
    const combined =
      chunks.length === 0
        ? tail
        : tail.length === 0
          ? Buffer.concat(chunks, bufferedBytes)
          : Buffer.concat([...chunks, tail], bufferedBytes + tail.length);
    const trimmedCr =
      combined.length > 0 && combined[combined.length - 1] === 0x0d
        ? combined.subarray(0, combined.length - 1)
        : combined;
    return trimmedCr.toString('utf8');
  };

  const reset = (): void => {
    chunks = [];
    bufferedBytes = 0;
    overflowed = false;
  };

  const push = (chunk: Buffer | string): void => {
    let data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    while (data.length > 0) {
      const newlineIdx = data.indexOf(0x0a);
      if (overflowed) {
        if (newlineIdx === -1) {
          return;
        }
        overflowed = false;
        data = data.subarray(newlineIdx + 1);
        continue;
      }

      if (newlineIdx === -1) {
        if (bufferedBytes + data.length > maxLineBytes) {
          const prefix = extractPrefix(data);
          chunks = [];
          bufferedBytes = 0;
          overflowed = true;
          onOverflow?.(maxLineBytes, prefix);
          return;
        }
        chunks.push(data);
        bufferedBytes += data.length;
        return;
      }

      const segment = data.subarray(0, newlineIdx);
      if (bufferedBytes + segment.length > maxLineBytes) {
        const prefix = extractPrefix(segment);
        chunks = [];
        bufferedBytes = 0;
        onOverflow?.(maxLineBytes, prefix);
        data = data.subarray(newlineIdx + 1);
        continue;
      }

      const line = decodeSegment(segment);
      chunks = [];
      bufferedBytes = 0;
      onLine(line);
      data = data.subarray(newlineIdx + 1);
    }
  };

  const flush = (): void => {
    if (!overflowed && bufferedBytes > 0) {
      const line = decodeSegment(Buffer.alloc(0));
      chunks = [];
      bufferedBytes = 0;
      onLine(line);
      return;
    }
    reset();
  };

  return { push, flush, reset };
}

export type DaemonConnectionState =
  | 'stopped'
  | 'starting'
  | 'ready'
  | 'disconnected'
  | 'recovering';

export interface ResolveBundledResourceOptions {
  binaryPath?: string;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
}

export function getFlashgrepBinaryNames(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  if (platform === 'win32') {
    const triple =
      arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    return [`flashgrep-${triple}.exe`, 'flashgrep.exe', 'flashgrep'];
  }
  if (platform === 'darwin') {
    const triple = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
    return [`flashgrep-${triple}`, 'flashgrep'];
  }
  const triple =
    arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
  const gnuTriple =
    arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
  return [`flashgrep-${triple}`, `flashgrep-${gnuTriple}`, 'flashgrep'];
}

function isExistingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isExistingDir(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export function resolveBundledFlashgrepBin(
  options: ResolveBundledResourceOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const binaryNames = getFlashgrepBinaryNames(platform, arch);

  const searchDirs: string[] = [];
  if (resourcesPath) {
    searchDirs.push(path.join(resourcesPath, 'flashgrep'));
    searchDirs.push(path.join(resourcesPath, 'resources', 'flashgrep'));
  }
  if (options.binaryPath) {
    const binDir = path.dirname(options.binaryPath);
    searchDirs.push(path.resolve(binDir, '..', 'flashgrep'));
    searchDirs.push(path.resolve(binDir, '..', 'resources', 'flashgrep'));
    searchDirs.push(path.join(binDir, 'flashgrep'));
  }

  const seen = new Set<string>();
  for (const dir of searchDirs) {
    for (const name of binaryNames) {
      const candidate = path.join(dir, name);
      const normalized = path.resolve(candidate);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      if (isExistingFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

export function resolveBundledDshProfileDir(
  options: ResolveBundledResourceOptions = {},
): string | undefined {
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const candidates: string[] = [];
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'resources', 'dsh-profile'));
    candidates.push(path.join(resourcesPath, 'dsh-profile'));
  }
  if (options.binaryPath) {
    const binDir = path.dirname(options.binaryPath);
    candidates.push(path.resolve(binDir, '..', 'resources', 'dsh-profile'));
    candidates.push(path.resolve(binDir, '..', 'dsh-profile'));
    candidates.push(path.join(binDir, 'resources', 'dsh-profile'));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (
      isExistingDir(candidate) &&
      isExistingFile(path.join(candidate, '.openbitfun-bridge.json'))
    ) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * 定位随包内置的独立 Node.js 22+ 单可执行文件，覆盖 Electron 安装版/便携版/macOS `.app`
 * （`<resources>/node/node(.exe)`）以及 Tauri / 同级目录布局。
 */
export function resolveBundledNodeBin(
  options: ResolveBundledResourceOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const binaryName = platform === 'win32' ? 'node.exe' : 'node';
  const candidates: string[] = [];
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'node', binaryName));
    candidates.push(path.join(resourcesPath, 'resources', 'node', binaryName));
  }
  if (options.binaryPath) {
    const binDir = path.dirname(options.binaryPath);
    const parentDir = path.dirname(binDir);
    const isStandardElectronBinLayout =
      path.basename(binDir).toLowerCase() === 'bin' &&
      path.basename(parentDir).toLowerCase() === 'resources';
    if (isStandardElectronBinLayout) {
      candidates.push(path.join(parentDir, 'node', binaryName));
      candidates.push(path.join(parentDir, 'resources', 'node', binaryName));
    }
    candidates.push(path.join(binDir, 'node', binaryName));
    candidates.push(path.join(binDir, 'resources', 'node', binaryName));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * macOS GUI apps launched from Finder/Dock inherit a minimal launchd PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`), missing Homebrew, Node, Cargo, and user
 * CLI shims. Append standard macOS tool directories (preserving existing order
 * and deduplicating) without spawning a slow login shell during startup.
 */
export function augmentMacosGuiPath(
  currentPath: string | undefined,
  homeDir: string = os.homedir(),
): string {
  const existing = (currentPath ?? '')
    .split(':')
    .map(seg => seg.trim())
    .filter(seg => seg.length > 0);
  const seen = new Set(existing);
  const extras = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    ...(homeDir
      ? [
          path.posix.join(homeDir, '.local', 'bin'),
          path.posix.join(homeDir, '.cargo', 'bin'),
          path.posix.join(homeDir, '.volta', 'bin'),
          path.posix.join(homeDir, '.bun', 'bin'),
        ]
      : []),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const merged = [...existing];
  for (const dir of extras) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  return merged.join(':');
}

export function buildDaemonSpawnEnv(
  options: ResolveBundledResourceOptions & {
    baseEnv?: NodeJS.ProcessEnv;
    extraEnv?: NodeJS.ProcessEnv;
    parentPid?: number;
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const merged: NodeJS.ProcessEnv = {
    ...(options.baseEnv ?? process.env),
    ...(options.extraEnv ?? {}),
    FLINT_HOST_SHELL: 'electron',
    FLINT_PARENT_PID: String(options.parentPid ?? process.pid),
  };

  if (platform === 'darwin') {
    const home = merged.HOME?.trim() || os.homedir();
    merged.PATH = augmentMacosGuiPath(merged.PATH, home);
  }

  if (!merged.FLASHGREP_DAEMON_BIN?.trim()) {
    const flashgrepBin = resolveBundledFlashgrepBin(options);
    if (flashgrepBin) {
      merged.FLASHGREP_DAEMON_BIN = flashgrepBin;
    }
  }

  if (!merged.OPENBITFUN_DSH_PROFILE_DIR?.trim()) {
    const dshProfileDir = resolveBundledDshProfileDir(options);
    if (dshProfileDir) {
      merged.OPENBITFUN_DSH_PROFILE_DIR = dshProfileDir;
    }
  }

  if (!merged.FLINT_NODE_BIN?.trim() && !merged.FLINT_BUNDLED_NODE_PATH?.trim()) {
    const bundledNode = resolveBundledNodeBin(options);
    if (bundledNode) {
      merged.FLINT_NODE_BIN = bundledNode;
    }
  }

  return merged;
}

export interface FlintDaemonClientOptions {
  /** Absolute path to the `flint-daemon` binary. */
  binaryPath?: string;
  /** Additional CLI arguments passed to `flint-daemon`. */
  args?: string[];
  /** Optional extra environment variables merged into the daemon child process. */
  env?: NodeJS.ProcessEnv;
  /** Per-request timeout in milliseconds (default 120s). */
  requestTimeoutMs?: number;
  /** Graceful wait before SIGTERM/kill during `stop()` (default 50ms). */
  shutdownGraceMs?: number;
  /** Callback invoked for every `host/event` pushed by Rust `HostEventSink`. */
  onHostEvent: (envelope: HostEventEnvelope) => void;
  /** Optional max line size in bytes for NDJSON frames (default 64 MiB). */
  maxLineBytes?: number;
  /** Automatically restart the daemon with bounded exponential backoff on unexpected exit. */
  autoRestart?: boolean;
  /** Maximum consecutive unexpected restart attempts before staying disconnected (default 5). */
  maxRestartAttempts?: number;
  /** Initial backoff delay in milliseconds for automatic restarts (default 500ms). */
  restartBaseDelayMs?: number;
  /** Callback invoked whenever the daemon lifecycle connection state transitions. */
  onStateChange?: (state: DaemonConnectionState, detail?: string, attempt?: number) => void;
  /** Optional diagnostic logger for daemon stderr / lifecycle messages. */
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForDaemonExit(
  child: ChildProcessWithoutNullStreams, ms: number, unref: boolean,
): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  if (ms <= 0) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = (exited: boolean): void => {
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const onError = (): void => finish(hasExited(child) || child.pid === undefined);
    const timer = setTimeout(() => finish(hasExited(child)), ms);
    if (unref) timer.unref();
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

async function forceTerminateDaemon(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (hasExited(child) || child.pid === undefined) return;
  if (process.platform !== 'win32') {
    child.kill();
    return;
  }
  // Use the PID of the captured child, never an image name or the PID of a
  // replacement daemon. Killing the parent first would orphan its descendants.
  const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  await new Promise<void>((resolve, reject) => {
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, error => {
      // The daemon may have completed graceful shutdown while taskkill started.
      if (error && !hasExited(child)) reject(error);
      else resolve();
    });
  });
}

interface PendingRequest {
  command: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

/**
 * Manages the Rust `flint-daemon` child process over newline-delimited JSON-RPC
 * 2.0 on stdin/stdout.
 */
export class FlintDaemonClient {
  private process: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingRequest>();
  private activeCleanup: (() => void) | null = null;
  private connectionState: DaemonConnectionState = 'stopped';
  private lastStateDetail: string | undefined = undefined;
  private lastStateAttempt: number | undefined = undefined;
  private stopping = false;
  private shutdownPromise: Promise<void> | null = null;
  private maxRequestBytes = MAX_DAEMON_LINE_BYTES;
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private readonly options: FlintDaemonClientOptions;
  private readonly timeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly autoRestart: boolean;
  private readonly maxRestartAttempts: number;
  private readonly restartBaseDelayMs: number;

  constructor(options: FlintDaemonClientOptions) {
    const { onLog } = options;
    this.options = {
      ...options,
      onLog: onLog ? (level, message) => onLog(level, safeDiagnosticText(message)) : undefined,
    };
    this.timeoutMs = options.requestTimeoutMs ?? 120_000;
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.autoRestart = options.autoRestart ?? false;
    this.maxRestartAttempts = options.maxRestartAttempts ?? 5;
    this.restartBaseDelayMs = options.restartBaseDelayMs ?? 500;
  }

  getConnectionState(): DaemonConnectionState {
    return this.connectionState;
  }

  private setConnectionState(
    next: DaemonConnectionState,
    detail?: string,
    attempt?: number,
  ): void {
    if (
      this.connectionState === next &&
      this.lastStateDetail === detail &&
      this.lastStateAttempt === attempt
    ) {
      return;
    }
    this.connectionState = next;
    this.lastStateDetail = detail;
    this.lastStateAttempt = attempt;
    this.options.onStateChange?.(next, detail, attempt);
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private scheduleAutoRestart(reason: string, readySince: number | undefined): void {
    if (!this.autoRestart || this.stopping || this.process !== null) {
      return;
    }
    // Account for uptime at failure, so there is no reset timer that could
    // outlive this child. Time spent starting does not count as healthy.
    if (readySince !== undefined && performance.now() - readySince >= RESTART_STABLE_MS) {
      this.restartAttempts = 0;
    }
    if (this.restartAttempts >= this.maxRestartAttempts) {
      this.options.onLog?.(
        'error',
        `flint-daemon exceeded max restart attempts (${this.maxRestartAttempts}); staying disconnected (${reason})`,
      );
      this.setConnectionState('disconnected', reason, this.restartAttempts);
      return;
    }
    this.clearRestartTimer();
    const attempt = this.restartAttempts + 1;
    this.restartAttempts = attempt;
    const delayMs = Math.min(8_000, this.restartBaseDelayMs * Math.pow(2, attempt - 1));
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping || this.isRunning()) {
        return;
      }
      this.start();
    }, delayMs);
    this.restartTimer.unref();
    this.setConnectionState('recovering', reason, attempt);
    this.options.onLog?.(
      'warn',
      `Scheduling flint-daemon restart attempt ${attempt}/${this.maxRestartAttempts} in ${delayMs}ms (${reason})`,
    );
  }

  isRunning(): boolean {
    return (
      this.process !== null &&
      !this.process.killed &&
      this.process.exitCode === null &&
      this.process.signalCode === null
    );
  }

  start(): void {
    if (this.isRunning()) {
      return;
    }
    this.stopping = false;
    this.shutdownPromise = null;
    this.clearRestartTimer();

    const binaryPath = this.options.binaryPath ?? process.env.FLINT_DAEMON_BIN;
    if (!binaryPath) {
      this.setConnectionState('disconnected', 'FLINT_DAEMON_BIN not configured');
      this.options.onLog?.(
        'warn',
        'FLINT_DAEMON_BIN is not configured; Electron shell started in UI-only preview mode.',
      );
      return;
    }

    this.setConnectionState('starting');

    const args = this.options.args ?? ['--stdio'];
    const child = spawn(binaryPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildDaemonSpawnEnv({
        binaryPath,
        extraEnv: this.options.env,
      }),
    });
    this.process = child;
    this.maxRequestBytes = MAX_DAEMON_LINE_BYTES;

    let readySince: number | undefined;
    const onReady = (payload: unknown): boolean => {
      if (readySince !== undefined || !this.isRunning()) return false;
      const limit = (payload as { maxRequestBytes?: unknown } | null)?.maxRequestBytes;
      if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0) {
        this.maxRequestBytes = Math.min(limit, MAX_DAEMON_LINE_BYTES);
      }
      readySince = performance.now();
      this.setConnectionState('ready');
      return this.process === child;
    };
    const stdoutSplitter = createNdjsonLineSplitter(
      line => {
        if (this.process === child) this.handleStdoutLine(line, onReady);
      },
      (limit, prefix) => {
        if (this.process === child) this.handleStdoutOverflow(limit, prefix);
      },
      this.options.maxLineBytes ?? MAX_DAEMON_LINE_BYTES,
    );

    const stderrSplitter = createNdjsonLineSplitter(
      line => {
        if (line.trim().length > 0) {
          this.options.onLog?.('info', `[flint-daemon] ${line}`);
        }
      },
      limit => {
        this.options.onLog?.(
          'warn',
          `flint-daemon stderr line exceeded ${limit} bytes and was omitted`,
        );
      },
      DIAGNOSTIC_LINE_BYTES,
    );

    const onStdoutData = (chunk: Buffer) => stdoutSplitter.push(chunk);
    const onStdoutEnd = () => stdoutSplitter.flush();
    const onStdoutError = (error: Error) => {
      this.options.onLog?.('warn', `flint-daemon stdout stream error: ${error.message}`);
    };

    const onStderrData = (chunk: Buffer) => stderrSplitter.push(chunk);
    const onStderrEnd = () => stderrSplitter.flush();
    const onStderrError = (error: Error) => {
      this.options.onLog?.('warn', `flint-daemon stderr stream error: ${error.message}`);
    };

    const onStdinError = (error: Error) => {
      this.options.onLog?.('warn', `flint-daemon stdin stream error: ${error.message}`);
    };

    let cleaned = false;
    const cleanupChild = (): void => {
      if (cleaned) return;
      cleaned = true;
      child.stdout.removeListener('data', onStdoutData);
      child.stdout.removeListener('end', onStdoutEnd);
      child.stdout.removeListener('error', onStdoutError);
      child.stderr.removeListener('data', onStderrData);
      child.stderr.removeListener('end', onStderrEnd);
      child.stderr.removeListener('error', onStderrError);
      child.stdin.removeListener('error', onStdinError);
      child.removeListener('error', onChildError);
      child.removeListener('exit', onChildExit);
      stdoutSplitter.reset();
      stderrSplitter.reset();
      if (this.activeCleanup === cleanupChild) {
        this.activeCleanup = null;
      }
    };

    const onChildError = (error: Error) => {
      cleanupChild();
      if (this.process !== child) return;
      this.process = null;
      const reason = safeDiagnosticText(`process error: ${error.message}`);
      this.rejectAllPending(new Error(`flint-daemon ${reason}`));
      this.options.onLog?.('error', `flint-daemon ${reason}`);
      this.setConnectionState('disconnected', safeDiagnosticText(error.message));
      const errCode = (error as NodeJS.ErrnoException).code;
      if (errCode !== 'ENOENT' && errCode !== 'EACCES') {
        this.scheduleAutoRestart(reason, readySince);
      }
    };

    const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.process === child) {
        stdoutSplitter.flush();
        stderrSplitter.flush();
      }
      cleanupChild();
      if (this.process !== child) return;
      this.process = null;
      const reason = `exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      this.rejectAllPending(new Error(`flint-daemon ${reason}`));
      this.options.onLog?.('warn', `flint-daemon ${reason}`);
      this.setConnectionState('disconnected', reason);
      this.scheduleAutoRestart(reason, readySince);
    };

    this.activeCleanup = cleanupChild;
    child.stdout.on('data', onStdoutData);
    child.stdout.on('end', onStdoutEnd);
    child.stdout.on('error', onStdoutError);
    child.stderr.on('data', onStderrData);
    child.stderr.on('end', onStderrEnd);
    child.stderr.on('error', onStderrError);
    child.stdin.on('error', onStdinError);
    child.on('error', onChildError);
    child.on('exit', onChildExit);
  }

  async invoke<T = unknown>(
    command: string, params?: Record<string, unknown>,
    timeoutMs = command === 'slipwing_browser_connect' ? SLIPWING_CONNECT_RPC_TIMEOUT_MS : this.timeoutMs,
  ): Promise<T> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0x7fffffff) {
      throw new RangeError('Invalid daemon request timeout (expected 0–2147483647 ms)');
    }
    const child = this.process;
    if (!this.isRunning() || !child) {
      throw new Error(
        `flint-daemon is not running while invoking '${command}'. Set FLINT_DAEMON_BIN to attach the Rust backend.`,
      );
    }

    if (!child.stdin.writable || child.stdin.destroyed || child.stdin.writableEnded) {
      throw new Error(`flint-daemon stdin is closed while invoking '${command}'.`);
    }

    const id = crypto.randomUUID();
    const frame: DaemonRequestFrame = {
      jsonrpc: '2.0',
      id,
      method: command,
      ...(params !== undefined ? { params } : {}),
    };

    // A truncated frame has no trustworthy id on the daemon side. Reject locally
    // before allocating a pending slot, including for calls with no timeout.
    const json = JSON.stringify(frame);
    if (Buffer.byteLength(json, 'utf8') > this.maxRequestBytes) {
      throw new RangeError('flint-daemon request frame exceeds ' + this.maxRequestBytes + ' bytes');
    }
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs === 0 ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`flint-daemon request '${command}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        command,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const failWrite = (err: Error): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(`Failed to write command '${command}' to flint-daemon: ${err.message}`));
      };

      const line = `${json}\n`;
      try {
        child.stdin.write(line, 'utf8', err => {
          if (err) {
            failWrite(err);
          }
        });
      } catch (err) {
        failWrite(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  stop(): void {
    void this.initiateStop(this.shutdownGraceMs, true).catch(error => {
      this.options.onLog?.('error', `Failed to stop flint-daemon: ${error}`);
    });
  }

  /**
   * Sends a graceful `daemon_shutdown` request, closes stdin, and awaits child
   * exit up to `graceMs` before force-killing. Resolves immediately if the
   * daemon is not running or has already exited.
   */
  async stopAndWait(graceMs: number = 3000): Promise<void> {
    return this.initiateStop(graceMs, false);
  }

  private initiateStop(graceMs: number, unrefTimers: boolean): Promise<void> {
    if (this.stopping && this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.stopping = true;
    this.clearRestartTimer();
    this.restartAttempts = 0;
    this.setConnectionState('stopped');
    this.rejectAllPending(new Error('flint-daemon is shutting down'));
    const child = this.process;
    this.process = null;
    const cleanup = this.activeCleanup;
    this.activeCleanup = null;

    if (!child || hasExited(child)) {
      cleanup?.();
      this.options.onLog?.('info', 'flint-daemon shutdown: not running; nothing to stop');
      return Promise.resolve();
    }

    this.options.onLog?.(
      'info',
      `flint-daemon shutdown: daemon_shutdown sent; waiting up to ${graceMs}ms for exit`,
    );
    try {
      if (child.stdin.writable && !child.stdin.destroyed && !child.stdin.writableEnded) {
        const shutdownFrame: DaemonRequestFrame = {
          jsonrpc: '2.0',
          id: crypto.randomUUID(),
          method: 'daemon_shutdown',
        };
        child.stdin.write(`${JSON.stringify(shutdownFrame)}\n`, 'utf8', () => {});
      }
      child.stdin.end();
    } catch {
      // Ignore broken pipe on shutdown.
    }

    const promise = (async () => {
      try {
        if (await waitForDaemonExit(child, graceMs, unrefTimers)) {
          this.options.onLog?.('info', 'flint-daemon shutdown: exit confirmed (graceful)');
          return;
        }
        this.options.onLog?.(
          'warn',
          'flint-daemon shutdown: grace expired; force terminating',
        );
        await forceTerminateDaemon(child);
        if (!await waitForDaemonExit(child, 2_000, unrefTimers)) {
          throw new Error('Daemon exit was not confirmed after forced termination');
        }
        this.options.onLog?.('warn', 'flint-daemon shutdown: exit confirmed (forced)');
      } finally {
        cleanup?.();
      }
    })();

    const tracked = promise.finally(() => {
      if (this.shutdownPromise === tracked) {
        this.shutdownPromise = null;
      }
    });
    this.shutdownPromise = tracked;
    return tracked;
  }

  private handleStdoutLine(line: string, onReady: (payload: unknown) => boolean): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.options.onLog?.(
        'warn',
        'Ignored non-JSON stdout line from flint-daemon',
      );
      return;
    }

    if (isDaemonNotificationFrame(parsed)) {
      if (parsed.params.event === 'flint://daemon-ready' && !onReady(parsed.params.payload)) return;
      this.emitHostEvent(parsed.params);
      return;
    }

    if (isDaemonResponseFrame(parsed)) {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(parsed.id);

      if (parsed.error) {
        entry.reject(new DaemonRpcError(parsed.error));
      } else {
        entry.resolve(parsed.result);
      }
    }
  }

  private handleStdoutOverflow(limit: number, prefix?: string): void {
    this.options.onLog?.(
      'error',
      `flint-daemon stdout line exceeded ${limit} bytes and was discarded`,
    );

    const header = overflowHeader.exec(prefix ?? '');
    const responseId = header?.[1];
    if (responseId !== undefined) {
      const entry = this.pending.get(responseId);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(responseId);
        entry.reject(new Error(
          `flint-daemon response for '${entry.command}' exceeded maximum line size (${limit} bytes)`,
        ));
      }
      return;
    }

    // Even with no RPCs pending a dropped event requires renderer backfill.
    // An unknown prefix could also be an event, not a reply to the sole caller.
    this.emitHostEvent({
      event: LAGGED_EVENT,
      payload: {
        dropped: 1,
        reason: header ? 'oversized_event_frame' : 'uncorrelated_oversized_frame',
        limitBytes: limit,
        ...(!header && { inFlightRequests: this.pending.size }),
      },
    });
  }

  private emitHostEvent(envelope: HostEventEnvelope): void {
    const { event, payload } = envelope;
    if (event === LAGGED_EVENT && payload && typeof payload === 'object') {
      // Older daemons/listeners use droppedCount; the renderer SDK uses dropped.
      const { dropped, droppedCount } = payload as { dropped?: number; droppedCount?: number };
      const count = droppedCount ?? dropped;
      if (typeof count === 'number') {
        envelope = { ...envelope, payload: { ...payload, dropped: count, droppedCount: count } };
      }
    }
    this.options.onHostEvent(envelope);
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
