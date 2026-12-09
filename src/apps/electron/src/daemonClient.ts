import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
    const formatted =
      error.data !== undefined
        ? `${error.message}: ${typeof error.data === 'string' ? error.data : JSON.stringify(error.data)}`
        : error.message;
    super(formatted);
    this.name = 'DaemonRpcError';
    this.code = error.code;
    this.data = error.data;
    this.rpcMessage = error.message;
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

export function buildDaemonSpawnEnv(
  options: ResolveBundledResourceOptions & {
    baseEnv?: NodeJS.ProcessEnv;
    extraEnv?: NodeJS.ProcessEnv;
    parentPid?: number;
  } = {},
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {
    ...(options.baseEnv ?? process.env),
    ...(options.extraEnv ?? {}),
    FLINT_HOST_SHELL: 'electron',
    FLINT_PARENT_PID: String(options.parentPid ?? process.pid),
  };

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

interface PendingRequest {
  command: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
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
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private readonly options: FlintDaemonClientOptions;
  private readonly timeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly autoRestart: boolean;
  private readonly maxRestartAttempts: number;
  private readonly restartBaseDelayMs: number;

  constructor(options: FlintDaemonClientOptions) {
    this.options = options;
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

  private scheduleAutoRestart(reason: string): void {
    if (!this.autoRestart || this.stopping) {
      return;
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
    this.setConnectionState('recovering', reason, attempt);
    this.options.onLog?.(
      'warn',
      `Scheduling flint-daemon restart attempt ${attempt}/${this.maxRestartAttempts} in ${delayMs}ms (${reason})`,
    );
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping || this.isRunning()) {
        return;
      }
      this.start();
    }, delayMs);
    this.restartTimer.unref();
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

    const stdoutSplitter = createNdjsonLineSplitter(
      line => this.handleStdoutLine(line),
      (limit, prefix) => {
        this.handleStdoutOverflow(limit, prefix);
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
          `flint-daemon stderr line exceeded ${limit} bytes and was truncated`,
        );
      },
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
      this.options.onLog?.('error', `flint-daemon process error: ${error.message}`);
      const isCurrent = this.process === child;
      if (isCurrent) {
        this.process = null;
      }
      cleanupChild();
      if (isCurrent) {
        this.setConnectionState('disconnected', error.message);
        this.rejectAllPending(new Error(`flint-daemon process error: ${error.message}`));
        const errCode = (error as NodeJS.ErrnoException).code;
        if (errCode !== 'ENOENT' && errCode !== 'EACCES') {
          this.scheduleAutoRestart(`process error: ${error.message}`);
        }
      }
    };

    const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
      this.options.onLog?.(
        'warn',
        `flint-daemon exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      );
      const isCurrent = this.process === child;
      if (isCurrent) {
        this.process = null;
      }
      stdoutSplitter.flush();
      stderrSplitter.flush();
      cleanupChild();
      if (isCurrent) {
        const reason = `exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
        this.setConnectionState('disconnected', reason);
        this.rejectAllPending(new Error(`flint-daemon ${reason}`));
        this.scheduleAutoRestart(reason);
      }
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

  async invoke<T = unknown>(command: string, params?: Record<string, unknown>): Promise<T> {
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

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`flint-daemon request '${command}' timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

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

      const line = `${JSON.stringify(frame)}\n`;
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
    void this.initiateStop(this.shutdownGraceMs, true);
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

    if (!child || child.killed || child.exitCode !== null || child.signalCode !== null) {
      cleanup?.();
      return Promise.resolve();
    }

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

    if (graceMs <= 0) {
      try {
        child.kill();
      } catch {
        // Ignore errors when child already exited.
      }
      cleanup?.();
      return Promise.resolve();
    }

    const promise = new Promise<void>(resolve => {
      let finished = false;
      let postKillTimer: NodeJS.Timeout | null = null;

      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        if (postKillTimer !== null) {
          clearTimeout(postKillTimer);
          postKillTimer = null;
        }
        child.removeListener('exit', finish);
        child.removeListener('error', finish);
        cleanup?.();
        resolve();
      };

      const killTimer = setTimeout(() => {
        if (finished) return;
        if (!child.killed && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill();
          } catch {
            // Ignore errors when child already exited.
          }
        }
        if (unrefTimers) {
          finish();
          return;
        }
        // Give the OS a brief moment to emit 'exit' after kill before settling.
        postKillTimer = setTimeout(finish, 200);
        postKillTimer.unref();
      }, graceMs);

      if (unrefTimers) {
        killTimer.unref();
      }
      child.once('exit', finish);
      child.once('error', finish);
    });

    const tracked = promise.finally(() => {
      if (this.shutdownPromise === tracked) {
        this.shutdownPromise = null;
      }
    });
    this.shutdownPromise = tracked;
    return tracked;
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.options.onLog?.(
        'warn',
        `Ignored non-JSON stdout line from flint-daemon: ${trimmed.slice(0, 200)}`,
      );
      return;
    }

    if (isDaemonNotificationFrame(parsed)) {
      if (parsed.params.event === 'flint://daemon-ready') {
        this.restartAttempts = 0;
        this.setConnectionState('ready');
      }
      this.options.onHostEvent(parsed.params);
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

    if (this.pending.size === 0) {
      return;
    }

    // Try to correlate the discarded response frame to its exact pending request id.
    const idMatch = prefix ? /"id"\s*:\s*"([^"]+)"/.exec(prefix) : null;
    if (idMatch && idMatch[1]) {
      const entry = this.pending.get(idMatch[1]);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(idMatch[1]);
        entry.reject(
          new Error(
            `flint-daemon response for '${entry.command}' exceeded maximum line size (${limit} bytes)`,
          ),
        );
        return;
      }
    }

    // Ignore host/event notifications if we can tell the oversized frame was an event,
    // but emit a lag signal so the renderer knows an event frame was dropped.
    if (prefix && /"method"\s*:\s*"host\/event"/.test(prefix)) {
      this.options.onHostEvent({
        event: 'flint://event-stream-lagged',
        payload: { droppedCount: 1, reason: 'oversized_event_frame', limitBytes: limit },
      });
      return;
    }

    // Fail fast when there is only one in-flight request (unambiguous correlation).
    if (this.pending.size === 1) {
      const [onlyId, entry] = this.pending.entries().next().value as [string, PendingRequest];
      clearTimeout(entry.timer);
      this.pending.delete(onlyId);
      entry.reject(
        new Error(
          `flint-daemon response for '${entry.command}' exceeded maximum line size (${limit} bytes)`,
        ),
      );
      return;
    }

    // When multiple concurrent requests are in flight and the oversized frame
    // could not be correlated to a specific request id, do NOT blast unrelated
    // pending requests; emit a stream-lag signal and let only the truly missing
    // request time out cleanly.
    this.options.onHostEvent({
      event: 'flint://event-stream-lagged',
      payload: {
        droppedCount: 1,
        reason: 'uncorrelated_oversized_frame',
        limitBytes: limit,
        inFlightRequests: this.pending.size,
      },
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
