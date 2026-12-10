import { daemonRpc, type DaemonRpcClient } from '../../rpcClient';

export interface ConnectionServices { ptyReady: boolean; forwardingReady: boolean }
const unavailable = (): ConnectionServices => ({ ptyReady: false, forwardingReady: false });

/** Optional extension of ssh_get_server_info for a host that can attest to its
 * live services. Today's legacy server info (hostname/os/home) has NO such
 * evidence. An allocated port/forwardId or the mere existence of an RPC never counts. */
export async function readConnectionServices(connectionId: string, signal: AbortSignal,
  rpc: Pick<DaemonRpcClient, 'invoke'> = daemonRpc): Promise<ConnectionServices> {
  if (!connectionId.trim() || signal.aborted) return unavailable();
  try {
    const info = await rpc.invoke<{ connectionId?: unknown; services?: {
      interactivePty?: unknown; portForwarding?: unknown;
    } } | null>('ssh_get_server_info', { connectionId }, { signal, quiet: true, idempotent: true, timeoutTier: 'fast' });
    if (signal.aborted || info?.connectionId !== connectionId) return unavailable();
    return { ptyReady: info.services?.interactivePty === 'ready', forwardingReady: info.services?.portForwarding === 'live' };
  } catch { return unavailable(); }
}
