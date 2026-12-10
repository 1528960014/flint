import { daemonEventStream, type DaemonEventStream } from './eventStream';
import { getDesktopHostBridge } from './hostBridge';
import {
  DaemonSdkError,
  RPC_TIMEOUT_MS,
  type DaemonConnectionState,
  type DaemonErrorKind,
  type DesktopHostBridge,
  type RpcCallOptions,
} from './types/common';

const MAX_RECONNECT_QUEUE_SIZE = 32;
const RECONNECT_QUEUE_WAIT_MS = 10_000;

interface QueuedReadWaiter {
  command: string;
  resolve: () => void;
  reject: (err: DaemonSdkError) => void;
  cleanup: () => void;
}

export interface DaemonRpcClientOptions {
  getBridge?: () => DesktopHostBridge | null;
  eventStream?: DaemonEventStream;
  maxQueueSize?: number;
  queueWaitMs?: number;
}

export function isQuietConfigNotFoundError(command: string, message: string): boolean {
  if (message.includes('Config path not found:')) {
    return true;
  }
  return command === 'get_config' && /config path.*not found/i.test(message);
}

export function normalizeDaemonError(
  command: string,
  error: unknown,
  quietHint = false,
): DaemonSdkError {
  if (error instanceof DaemonSdkError) {
    return error;
  }

  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const message = typeof record?.message === 'string' ? record.message : String(error);
  const code =
    typeof record?.code === 'number' || typeof record?.code === 'string' ? record.code : undefined;
  const data = record && 'data' in record ? record.data : undefined;

  let kind: DaemonErrorKind = 'RPC_ERROR';
  if (code === -32601 || /method not found|unknown command/i.test(message)) {
    kind = 'METHOD_NOT_FOUND';
  } else if (/oversized|64\s*mib|frame (?:too large|exceeds)|exceeded maximum line size|message too large/i.test(message)) {
    kind = 'OVERSIZED_FRAME';
  } else if (/disconnected|not running|broken pipe|eof|closed|unavailable/i.test(message)) {
    kind = 'DISCONNECTED';
  } else if (/timed?\s*out/i.test(message)) {
    kind = 'TIMEOUT';
  } else if (/validation|invalid param/i.test(message) || code === -32602) {
    kind = 'VALIDATION_ERROR';
  }

  const quiet = quietHint || isQuietConfigNotFoundError(command, message);
  return new DaemonSdkError({
    kind,
    command,
    message,
    code,
    data,
    quiet,
    cause: error,
  });
}

export class DaemonRpcClient {
  private readonly getBridge: () => DesktopHostBridge | null;
  private readonly eventStream: DaemonEventStream;
  private readonly maxQueueSize: number;
  private readonly queueWaitMs: number;
  private readonly reconnectQueue: QueuedReadWaiter[] = [];
  private readonly unsubscribeState: () => void;

  constructor(options: DaemonRpcClientOptions = {}) {
    this.getBridge = options.getBridge ?? getDesktopHostBridge;
    this.eventStream = options.eventStream ?? daemonEventStream;
    this.maxQueueSize = options.maxQueueSize ?? MAX_RECONNECT_QUEUE_SIZE;
    this.queueWaitMs = options.queueWaitMs ?? RECONNECT_QUEUE_WAIT_MS;

    this.unsubscribeState = this.eventStream.onStateChange(nextState => {
      this.handleConnectionStateChange(nextState);
    });
  }

  dispose(): void {
    this.unsubscribeState();
    this.flushQueueWithError('Daemon RPC client disposed');
  }

  getQueuedReadCount(): number {
    return this.reconnectQueue.length;
  }

  async invoke<T = unknown>(
    command: string,
    args?: Record<string, unknown>,
    options: RpcCallOptions = {},
  ): Promise<T> {
    const {
      timeoutTier = 'standard',
      timeoutMs = RPC_TIMEOUT_MS[timeoutTier],
      signal,
      idempotent = false,
      quiet = false,
    } = options;

    if (signal?.aborted) {
      throw new DaemonSdkError({
        kind: 'ABORTED',
        command,
        message: `RPC '${command}' was aborted before dispatch`,
        quiet: true,
      });
    }

    const bridge = this.getBridge();
    if (!bridge) {
      throw new DaemonSdkError({
        kind: 'DISCONNECTED',
        command,
        message: 'Electron desktop host bridge (__FLINT_DESKTOP_HOST__) is unavailable',
        quiet,
      });
    }

    const state = this.eventStream.getConnectionState();
    // A ping probes actual liveness; requiring a cached ready event makes Retry a no-op.
    if (state !== 'ready' && command !== 'daemon_ping' && !options.hostLocal) {
      if (idempotent && (state === 'starting' || state === 'recovering')) {
        await this.waitForReady(command, signal);
      } else {
        throw new DaemonSdkError({
          kind: 'DISCONNECTED',
          command,
          message: `Daemon is currently '${state}'; cannot execute ${idempotent ? 'read' : 'non-idempotent'} command '${command}'`,
          quiet,
        });
      }
    }

    return this.dispatchWithGuards<T>(bridge, command, args, timeoutMs, signal, quiet);
  }

  private waitForReady(command: string, signal?: AbortSignal): Promise<void> {
    if (this.reconnectQueue.length >= this.maxQueueSize) {
      return Promise.reject(
        new DaemonSdkError({
          kind: 'DISCONNECTED',
          command,
          message: `Reconnect read queue full (${this.maxQueueSize}); rejected '${command}'`,
        }),
      );
    }

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        removeWaiter();
        reject(
          new DaemonSdkError({
            kind: 'TIMEOUT',
            command,
            message: `Timed out waiting ${this.queueWaitMs}ms for daemon reconnect before '${command}'`,
          }),
        );
      }, this.queueWaitMs);

      const onAbort = (): void => {
        removeWaiter();
        reject(
          new DaemonSdkError({
            kind: 'ABORTED',
            command,
            message: `Queued RPC '${command}' aborted while waiting for daemon reconnect`,
            quiet: true,
          }),
        );
      };

      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      const waiter: QueuedReadWaiter = {
        command,
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: err => {
          cleanup();
          reject(err);
        },
        cleanup,
      };

      const removeWaiter = (): void => {
        cleanup();
        const idx = this.reconnectQueue.indexOf(waiter);
        if (idx >= 0) {
          this.reconnectQueue.splice(idx, 1);
        }
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      this.reconnectQueue.push(waiter);
    });
  }

  private handleConnectionStateChange(nextState: DaemonConnectionState): void {
    if (nextState === 'ready') {
      const queued = this.reconnectQueue.splice(0, this.reconnectQueue.length);
      for (const waiter of queued) {
        waiter.resolve();
      }
      return;
    }

    if (nextState === 'disconnected' || nextState === 'stopped') {
      this.flushQueueWithError(`Daemon transitioned to '${nextState}'`);
    }
  }

  private flushQueueWithError(reason: string): void {
    const queued = this.reconnectQueue.splice(0, this.reconnectQueue.length);
    for (const waiter of queued) {
      waiter.reject(
        new DaemonSdkError({
          kind: 'DISCONNECTED',
          command: waiter.command,
          message: `${reason} while '${waiter.command}' was queued`,
        }),
      );
    }
  }

  private dispatchWithGuards<T>(
    bridge: DesktopHostBridge,
    command: string,
    args: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    quiet: boolean,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const finish = (cb: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
        }
        signal?.removeEventListener('abort', onAbort);
        cb();
      };

      const onAbort = (): void => {
        finish(() => {
          reject(
            new DaemonSdkError({
              kind: 'ABORTED',
              command,
              message: `RPC '${command}' was aborted`,
              quiet: true,
            }),
          );
        });
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              finish(() => {
                reject(
                  new DaemonSdkError({
                    kind: 'TIMEOUT',
                    command,
                    message: `RPC '${command}' timed out after ${timeoutMs}ms`,
                    quiet,
                  }),
                );
              });
            }, timeoutMs)
          : null;

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      // A stale contextBridge proxy can throw synchronously during window teardown.
      try {
        bridge.transport.invoke<T>(command, args).then(
          value => finish(() => resolve(value)),
          error => finish(() => reject(normalizeDaemonError(command, error, quiet))),
        );
      } catch (error) {
        finish(() => reject(normalizeDaemonError(command, error, quiet)));
      }
    });
  }
}

export const daemonRpc = new DaemonRpcClient();
