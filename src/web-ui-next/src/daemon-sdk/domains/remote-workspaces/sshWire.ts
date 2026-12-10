import type { DaemonRpcClient } from '../../rpcClient';
import type { RpcTimeoutTier } from '../../types/common';

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('SSH 参数或宿主回执无效。');
}
export function record(raw: unknown): Record<string, unknown> {
  check(raw !== null && typeof raw === 'object' && !Array.isArray(raw));
  return raw as Record<string, unknown>;
}
export function array(raw: unknown): unknown[] { check(Array.isArray(raw)); return raw; }
export function bool(raw: unknown): boolean { check(typeof raw === 'boolean'); return raw; }
export function unit(raw: unknown): void { check(raw === null); }
export function uint(raw: unknown, max = Number.MAX_SAFE_INTEGER): number {
  check(typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= max);
  return raw;
}
export function port(raw: unknown): number { const n = uint(raw, 65535); check(n > 0); return n; }
/** Metadata is single-line. File contents and transient request secrets do not pass through here. */
export function string(raw: unknown): string {
  check(typeof raw === 'string' && !/[\p{Cc}]|-----BEGIN [^-]*KEY-----|:\/\/[^/\s]*@/iu.test(raw));
  return raw;
}
export function id(raw: unknown): string {
  const value = string(raw);
  check(value.length > 0 && value.trim() === value);
  return value;
}
export function optional<T>(raw: unknown, decode: (raw: unknown) => T): T | undefined {
  return raw == null ? undefined : decode(raw);
}
export function remotePath(raw: unknown): string {
  const value = string(raw);
  check(value.startsWith('/') && !value.includes('//') && !value.split('/').some(s => s === '.' || s === '..'));
  return value;
}
export function current(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('SSH 请求已失效。');
}

// Only unscoped catalog reads may wait for a recovering daemon. Never replay credentials,
// a selected connection ID, a transfer or a mutation after a transport change.
const catalogs = new Set(['ssh_list_saved_connections', 'ssh_list_config_hosts', 'ssh_get_config', 'ssh_list_wsl_distributions']);
export class TransferCancelled extends Error {
  constructor() { super('宿主已取消传输。'); }
}

export function createSshWire(rpc: Pick<DaemonRpcClient, 'invoke'>) {
  return async (command: string, args?: Record<string, unknown>, signal?: AbortSignal,
    timeout: RpcTimeoutTier | 'transfer' = 'standard'): Promise<unknown> => {
    current(signal);
    try {
      const result = await rpc.invoke<unknown>(command, args, {
        quiet: true, signal, idempotent: catalogs.has(command),
        ...(timeout === 'transfer' ? { timeoutMs: 0 } : { timeoutTier: timeout }),
      });
      current(signal);
      return result;
    } catch (error) {
      current(signal);
      // Trust only the transfer command's own terminal Interrupted result. A cancel RPC
      // acknowledgement, an aborted wait or "cancelled" in a path/stderr is not one.
      const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
      // Registration may observe an early stop before the daemon enters the command-prefixed copy loop.
      if (timeout === 'transfer' && (message === 'Transfer cancelled' || message === command + ': Transfer cancelled')) {
        throw new TransferCancelled();
      }
      // No propagation of stderr, raw RPC params/data/cause, even for quiet errors.
      throw new Error('SSH 宿主请求未获确认。');
    }
  };
}
export type SshWire = ReturnType<typeof createSshWire>;
