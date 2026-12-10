import { PeerError, record, requiredId, type CatalogCommand, type PeerWire } from './peerWire';

export interface OpenedPeerWorkspace {
  id: string;
  name: string;
  rootPath: string;
  connectionId: string | null;
  sshHost?: string;
}
export type PeerHistoryAddress =
  | { workspaceId: string }
  | { rootPath: string; connectionId: string | null; sshHost?: string };

export interface CatalogSession {
  readonly sessionId: string;
  readonly title: string;
  readonly updatedAt: number | null;
}
export interface CatalogPage {
  readonly sessions: readonly CatalogSession[];
  readonly nextCursor: string | null;
  readonly total: number | null;
  readonly revision: string | null;
  readonly reset: boolean;
}

function workspace(raw: unknown): OpenedPeerWorkspace {
  const row = record(raw);
  if (!row) throw new PeerError('protocol');
  const id = requiredId(row.id);
  const rootPath = row.rootPath;
  if (typeof rootPath !== 'string' || !rootPath.trim()) throw new PeerError('scope');
  // Legacy SSH hosts may omit workspaceKind or put connection identity in metadata.
  // Conflicting or incomplete SSH identities are not local workspaces.
  const sources = [row, record(row.metadata), record(row.identity), record(row.remote)];
  const values = (keys: readonly string[]) => {
    const result = new Set<string>();
    for (const src of sources) for (const key of keys) {
      if (src?.[key] != null && src[key] !== '') result.add(requiredId(src[key]));
    }
    if (result.size > 1) throw new PeerError('identity');
    return result.values().next().value;
  };
  const connectionId = values(['connectionId', 'connection_id', 'remoteConnectionId', 'remote_connection_id']) ?? null;
  const sshHost = values(['sshHost', 'ssh_host', 'remoteSshHost', 'remote_ssh_host']);
  const remote = row.workspaceKind === 'remote' || row.workspace_kind === 'remote' || row.kind === 'remote' ||
    row.workspaceType === 'remoteProject' || row.remote === true || row.isRemote === true ||
    record(row.remote) !== null || (!!sshHost && sshHost !== 'localhost');
  if (remote && !connectionId) throw new PeerError('scope');
  return { id, name: typeof row.name === 'string' && row.name.trim() ? row.name : id,
    rootPath, connectionId, ...(connectionId && sshHost ? { sshHost } : {}) };
}

function sessionPage(raw: unknown, cursor?: string): CatalogPage {
  const row = record(raw);
  if (!row || !Array.isArray(row.sessions) || typeof row.hasMore !== 'boolean') throw new PeerError('protocol');
  const next = row.hasMore ? row.nextCursor : null;
  if (row.hasMore && (typeof next !== 'string' || !next.trim() || next === cursor && row.catalogReset !== true)) {
    throw new PeerError('protocol');
  }
  const sessions: CatalogSession[] = [];
  for (const item of row.sessions) {
    const data = record(item);
    if (!data) throw new PeerError('protocol');
    const sessionId = requiredId(data.sessionId ?? data.session_id);
    const parent = record(data.relationship)?.parentSessionId ?? data.parentSessionId;
    if (parent || data.sessionKind === 'subagent' || data.hidden === true || data.archived === true ||
        data.status === 'archived' || sessionId.startsWith('sub_')) continue;
    const title = data.sessionName ?? data.title;
    const updated = data.lastActiveAt ?? data.updatedAt ?? data.createdAt;
    sessions.push({ sessionId, title: typeof title === 'string' && title.trim() ? title : sessionId,
      updatedAt: typeof updated === 'number' && Number.isFinite(updated) ? updated : null });
  }
  return { sessions, nextCursor: typeof next === 'string' ? next : null,
    total: typeof row.totalTopLevelCount === 'number' ? row.totalTopLevelCount : null,
    revision: typeof row.catalogRevision === 'string' ? row.catalogRevision : null, reset: row.catalogReset === true };
}

/** Deliberately no arbitrary command, metadata write or implicit localhost default. */
export function createCatalogReads(wire: PeerWire) {
  function read(targetDeviceId: string | null, command: CatalogCommand, args: Record<string, unknown>, signal?: AbortSignal) {
    return targetDeviceId === null
      ? wire.call(command, args, { signal, idempotent: true })
      : wire.host(requiredId(targetDeviceId), command, args, signal);
  }
  return {
    async opened(targetDeviceId: string | null, signal?: AbortSignal) {
      const raw = await read(targetDeviceId, 'get_opened_workspaces', { request: {} }, signal);
      if (!Array.isArray(raw)) throw new PeerError('protocol');
      const rows = raw.map(workspace);
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new PeerError('identity');
      return rows;
    },
    async page(targetDeviceId: string | null, address: PeerHistoryAddress, cursor?: string, signal?: AbortSignal) {
      let scope: Record<string, string>;
      if ('workspaceId' in address) scope = { workspace_id: requiredId(address.workspaceId) };
      else {
        if (typeof address.rootPath !== 'string' || !address.rootPath.trim()) throw new PeerError('scope');
        scope = { workspace_path: address.rootPath };
        if (address.connectionId !== null) scope.remote_connection_id = requiredId(address.connectionId);
        if (address.sshHost) {
          if (!address.connectionId) throw new PeerError('scope');
          scope.remote_ssh_host = requiredId(address.sshHost);
        }
      }
      const request = { ...scope, limit: 20, ...(cursor !== undefined ? { cursor: requiredId(cursor) } : {}) };
      return sessionPage(await read(targetDeviceId, 'list_persisted_sessions_page', { request }, signal), cursor);
    },
  };
}
