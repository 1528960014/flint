import { daemonRpc, type DaemonRpcClient } from '../../rpcClient';

export interface RegisteredSshWorkspace {
  workspaceId: string;
  connectionId: string;
  rootPath: string;
  name: string;
}

/** Only explicit, consistent SSH ownership qualifies. A path alone is never an identity. */
function registration(raw: unknown): RegisteredSshWorkspace | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (row.remote === false || row.isRemote === false || (row.workspaceKind != null && row.workspaceKind !== 'remote')) return null;
  const ids = new Set<string>();
  for (const source of [row, row.remote, row.metadata]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of ['connectionId', 'connection_id', 'remoteConnectionId', 'remote_connection_id']) {
      const value = (source as Record<string, unknown>)[key];
      if (value == null) continue;
      if (typeof value !== 'string' || !value.trim() || value !== value.trim()) return null;
      ids.add(value);
    }
  }
  const connectionId = [...ids][0];
  if (ids.size !== 1 || !connectionId || typeof row.id !== 'string' || !row.id.trim() ||
      typeof row.rootPath !== 'string' || !row.rootPath.trim()) return null;
  return { workspaceId: row.id, connectionId, rootPath: row.rootPath,
    name: typeof row.name === 'string' && row.name ? row.name : row.rootPath };
}

/** The selected remote pointer (remote_open_workspace) and the persistent workbench
 * registry (open_remote_workspace) are distinct commands and may return distinct IDs. */
export function createRemoteWorkbenchRegistry(rpc: Pick<DaemonRpcClient, 'invoke'> = daemonRpc) {
  return {
    async recent(signal?: AbortSignal): Promise<RegisteredSshWorkspace[]> {
      const raw = await rpc.invoke<unknown>('get_recent_workspaces', undefined, { idempotent: true, signal, quiet: true });
      if (!Array.isArray(raw)) throw new Error('无法读取最近工作区');
      return raw.flatMap(row => registration(row) ?? []);
    },
    async register(target: { connectionId: string; rootPath: string; connectionName: string; sshHost?: string }) {
      if (!target.connectionId.trim() || !target.rootPath.trim()) throw new Error('缺少远端工作区身份');
      const raw = await rpc.invoke<unknown>('open_remote_workspace', { request: {
        connectionId: target.connectionId, remotePath: target.rootPath, connectionName: target.connectionName,
        ...(target.sshHost ? { sshHost: target.sshHost } : {}),
      } }, { idempotent: false, quiet: true });
      const entry = registration(raw);
      if (!entry || entry.connectionId !== target.connectionId || entry.rootPath !== target.rootPath) {
        throw new Error('宿主未确认此连接上的工作区');
      }
      return entry;
    },
  };
}
