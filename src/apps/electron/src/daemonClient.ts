import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import readline from 'node:readline';
import {
  isDaemonNotificationFrame,
  isDaemonResponseFrame,
  type DaemonRequestFrame,
  type HostEventEnvelope,
} from './protocol.ts';

export interface FlintDaemonClientOptions {
  /** Absolute path to the `flint-daemon` binary. */
  binaryPath?: string;
  /** Additional CLI arguments passed to `flint-daemon`. */
  args?: string[];
  /** Optional extra environment variables merged into the daemon child process. */
  env?: NodeJS.ProcessEnv;
  /** Per-request timeout in milliseconds (default 120s). */
  requestTimeoutMs?: number;
  /** Callback invoked for every `host/event` pushed by Rust `HostEventSink`. */
  onHostEvent: (envelope: HostEventEnvelope) => void;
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
 *
 * Using stdio eliminates local port collisions and OS firewall prompts while
 * ensuring the daemon terminates cleanly when the Electron parent exits.
 */
export class FlintDaemonClient {
  private process: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingRequest>();
  private readonly options: FlintDaemonClientOptions;
  private readonly timeoutMs: number;

  constructor(options: FlintDaemonClientOptions) {
    this.options = options;
    this.timeoutMs = options.requestTimeoutMs ?? 120_000;
  }

  isRunning(): boolean {
    return this.process !== null && !this.process.killed && this.process.exitCode === null;
  }

  start(): void {
    if (this.isRunning()) {
      return;
    }

    const binaryPath = this.options.binaryPath ?? process.env.FLINT_DAEMON_BIN;
    if (!binaryPath) {
      this.options.onLog?.(
        'warn',
        'FLINT_DAEMON_BIN is not configured; Electron shell started in UI-only preview mode.',
      );
      return;
    }

    const args = this.options.args ?? ['--stdio'];
    const child = spawn(binaryPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        ...this.options.env,
        FLINT_HOST_SHELL: 'electron',
      },
    });
    this.process = child;

    const stdoutLines = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    stdoutLines.on('line', line => this.handleStdoutLine(line));

    const stderrLines = readline.createInterface({
      input: child.stderr,
      crlfDelay: Infinity,
    });
    stderrLines.on('line', line => {
      if (line.trim().length > 0) {
        this.options.onLog?.('info', `[flint-daemon] ${line}`);
      }
    });

    child.on('error', error => {
      this.options.onLog?.('error', `flint-daemon process error: ${error.message}`);
      this.rejectAllPending(new Error(`flint-daemon process error: ${error.message}`));
    });

    child.on('exit', (code, signal) => {
      this.options.onLog?.(
        'warn',
        `flint-daemon exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      );
      if (this.process === child) {
        this.process = null;
      }
      this.rejectAllPending(
        new Error(`flint-daemon exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`),
      );
    });
  }

  async invoke<T = unknown>(command: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.isRunning() || !this.process) {
      throw new Error(
        `flint-daemon is not running while invoking '${command}'. Set FLINT_DAEMON_BIN to attach the Rust backend.`,
      );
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

      const line = `${JSON.stringify(frame)}\n`;
      this.process!.stdin.write(line, 'utf8', err => {
        if (err) {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(new Error(`Failed to write command '${command}' to flint-daemon: ${err.message}`));
          }
        }
      });
    });
  }

  stop(): void {
    this.rejectAllPending(new Error('flint-daemon is shutting down'));
    if (this.process && !this.process.killed) {
      try {
        this.process.stdin.end();
      } catch {
        // Ignore broken pipe on shutdown.
      }
      this.process.kill();
    }
    this.process = null;
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.options.onLog?.('warn', `Ignored non-JSON stdout line from flint-daemon: ${trimmed.slice(0, 200)}`);
      return;
    }

    if (isDaemonNotificationFrame(parsed)) {
      this.options.onHostEvent(parsed.params);
      return;
    }

    if (isDaemonResponseFrame(parsed)) {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(parsed.id);

      if (parsed.error) {
        const message = parsed.error.data !== undefined
          ? `${parsed.error.message}: ${typeof parsed.error.data === 'string' ? parsed.error.data : JSON.stringify(parsed.error.data)}`
          : parsed.error.message;
        entry.reject(new Error(message));
      } else {
        entry.resolve(parsed.result);
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
