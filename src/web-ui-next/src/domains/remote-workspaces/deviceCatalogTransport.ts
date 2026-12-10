import type { PeerApi } from '@/daemon-sdk/domains/remote-workspaces/peer';
import type { OpenedPeerWorkspace } from '@/daemon-sdk/domains/remote-workspaces/peerCatalog';
import { PeerError, requiredId } from '@/daemon-sdk/domains/remote-workspaces/peerWire';
import type { ControlSurface, DeviceCatalog, PeerCatalogWorkspace } from './peerTypes';

/** A narrow lease for the explicitly expanded host. No general invoke, picker,
 * saved mutations or implicit localhost fallback. Pagination is per workspace
 * within this lease, not shared by rootPath/sessionId across hosts. */
export function deviceCatalogTransport(
  api: Pick<PeerApi, 'ping' | 'catalog'>, control: ControlSurface, controllerId: string,
  owner: AbortSignal, assertAvailable: () => void,
): DeviceCatalog {
  requiredId(controllerId);
  if (control.kind !== 'peer' && control.kind !== 'local') throw new PeerError('scope');
  const id = control.kind === 'peer' ? requiredId(control.deviceId) : null;
  if (id === controllerId) throw new PeerError('identity');
  const life = new AbortController();
  let entries = new Map<string, OpenedPeerWorkspace>();
  const cursors = new Map<string, { next: string | null; revision: string | null }>();
  const historyRequests = new Map<string, symbol>();
  let version = 0;
  let workspaceIds = id === null;
  const dispose = () => {
    life.abort(); owner.removeEventListener('abort', dispose);
    entries.clear(); cursors.clear(); historyRequests.clear();
  };
  if (owner.aborted) throw new PeerError('aborted');
  owner.addEventListener('abort', dispose, { once: true });
  function check() {
    if (life.signal.aborted) throw new PeerError('aborted');
    assertAvailable();
  }
  return {
    dispose,
    async listWorkspaces() {
      check();
      const ticket = ++version;
      entries.clear(); cursors.clear(); historyRequests.clear();
      if (id !== null) {
        const host = await api.ping(id, controllerId, life.signal);
        check(); if (ticket !== version) throw new PeerError('aborted');
        if (!host.uiReady) throw new PeerError('unsupported');
        workspaceIds = host.workspaceIds;
      }
      const rows = await api.catalog.opened(id, life.signal);
      check(); if (version !== ticket) throw new PeerError('aborted');
      entries = new Map(rows.map(r => [r.id, r]));
      return rows.map((row): PeerCatalogWorkspace => ({
        workspaceId: row.id, name: row.name, rootPath: row.rootPath,
        surface: { control, execution: row.connectionId ? { kind: 'ssh', connectionId: row.connectionId, sshHost: row.sshHost }
          : { kind: 'local' } },
      }));
    },
    async listHistory(workspaceId, cursor) {
      check();
      const row = entries.get(requiredId(workspaceId));
      if (!row) throw new PeerError('scope');
      const previous = cursors.get(workspaceId);
      if (cursor !== undefined && (!cursor || previous?.next !== cursor)) throw new PeerError('scope');
      const ticket = Symbol();
      historyRequests.set(workspaceId, ticket);
      const result = await api.catalog.page(id, workspaceIds ? { workspaceId } : {
        rootPath: row.rootPath, connectionId: row.connectionId, sshHost: row.sshHost,
      }, cursor, life.signal);
      check(); if (historyRequests.get(workspaceId) !== ticket) throw new PeerError('aborted');
      if (cursor && !result.reset && previous?.revision && result.revision !== previous.revision) throw new PeerError('protocol');
      cursors.set(workspaceId, { next: result.nextCursor, revision: result.revision });
      return { sessions: result.sessions, nextCursor: result.nextCursor, total: result.total, reset: result.reset };
    },
  };
}
