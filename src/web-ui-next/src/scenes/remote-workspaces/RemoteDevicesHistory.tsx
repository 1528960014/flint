import { useEffect, useState } from 'react';
import type {
  DeviceCatalog, PeerCatalogWorkspace, PeerDevices, PeerHistoryPage, PeerHistoryRow, SurfaceScope,
} from '@/domains/remote-workspaces/peerTypes';
import { Button } from '@/ui/primitives';
import { peerProblem, type RemoteDevicesSessionActions } from './RemoteDevicesAccess';
import { RemoteDevicesSessionControls } from './RemoteDevicesSessionControls';

export interface RemoteDevicesHistoryProps {
  catalog: DeviceCatalog;
  workspace: PeerCatalogWorkspace;
  devices: PeerDevices;
  deviceId: string;
  scope: SurfaceScope | null;
  actions?: RemoteDevicesSessionActions;
}

function mergePage(previous: PeerHistoryPage | null, incoming: PeerHistoryPage): PeerHistoryPage {
  const rows = new Map<string, PeerHistoryRow>();
  if (!incoming.reset) for (const row of previous?.sessions ?? []) rows.set(row.sessionId, row);
  for (const row of incoming.sessions) rows.set(row.sessionId, row);
  return { ...incoming, sessions: [...rows.values()] };
}

/** Mounted for one workspace on one device lease; no polling or eager next-page fetch. */
export function RemoteDevicesHistory({ catalog, workspace, devices, deviceId, scope, actions }: RemoteDevicesHistoryProps) {
  const { workspaceId } = workspace;
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [page, setPage] = useState<PeerHistoryPage | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    async function read() {
      try {
        const next = await catalog.listHistory(workspaceId, request.cursor);
        if (!current) return;
        if (next.reset) setSelected(null);
        setPage(previous => mergePage(previous, next));
      } catch (cause) {
        if (current) { setSelected(null); setError(peerProblem(cause, '未能读取此工作区的会话历史。')); }
      } finally { if (current) setPending(false); }
    }
    void read();
    return () => { current = false; };
  }, [catalog, workspaceId, request]);

  function load(cursor?: string) {
    if (pending) return;
    setPending(true); setError(''); setRequest({ cursor });
  }
  return <section data-slot="remote-devices-history" aria-label={`${workspace.name}的会话历史`}
    className="space-y-2 border-t border-border pt-2">
    <h4 className="break-all text-sm font-medium">{workspace.name} · 会话历史</h4>
    {error && <div className="space-y-2">
      <p role="alert" className="text-sm text-danger">{error}</p>
      <Button size="sm" onClick={() => load(request.cursor)}>重试读取历史</Button>
    </div>}
    {pending && <p role="status">正在读取会话历史…</p>}
    {!error && page && <>
      <p className="text-xs text-text-muted">
        已显示 {page.sessions.length}{page.total === null ? ' 条会话' : ` / ${page.total} 条会话`}
      </p>
      {!page.sessions.length && page.nextCursor === null && <p className="text-sm text-text-muted">此工作区没有会话历史。</p>}
      {!!page.sessions.length && !scope && <p className="text-xs text-text-muted">
        {workspace.surface.control.kind === 'peer' ? '当前为只读历史。请先控制此设备，再使用实时会话操作。' : '此处仅展示本机历史。'}
      </p>}
      <ul className="space-y-1">{page.sessions.map(row => <li key={row.sessionId} className="space-y-1">
        {scope ? <Button size="sm" variant="ghost" aria-expanded={selected === row.sessionId}
          className="h-auto max-w-full whitespace-normal break-all text-left"
          onClick={() => setSelected(selected === row.sessionId ? null : row.sessionId)}>{row.title || row.sessionId}</Button>
          : <span className="break-all text-sm">{row.title || row.sessionId}</span>}
        {scope && selected === row.sessionId && <RemoteDevicesSessionControls key={scope.epoch}
          devices={devices} deviceId={deviceId} epoch={scope.epoch} workspace={workspace} session={row} actions={actions} />}
      </li>)}</ul>
      {page.nextCursor !== null && <Button size="sm" disabled={pending}
        onClick={() => load(page.nextCursor ?? undefined)}>加载更多历史</Button>}
    </>}
  </section>;
}
