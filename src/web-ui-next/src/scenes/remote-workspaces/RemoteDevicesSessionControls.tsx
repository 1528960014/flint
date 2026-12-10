import { useEffect, useRef, useState } from 'react';
import type { PeerCatalogWorkspace, PeerDevices, PeerHistoryRow, PeerSessionState } from '@/domains/remote-workspaces/peerTypes';
import { Badge, Button } from '@/ui/primitives';
import { matchesPeerReadReceipt } from '@/domains/remote-workspaces/peerReadReceipt';
import { bindWorkspaceScope } from '@/domains/remote-workspaces/workspaceScope';
import { deviceAccess, peerProblem, type RemoteDevicesSessionActions } from './RemoteDevicesAccess';

export interface RemoteDevicesSessionControlsProps {
  devices: PeerDevices;
  deviceId: string;
  epoch: number;
  workspace: PeerCatalogWorkspace;
  session: PeerHistoryRow;
  actions?: RemoteDevicesSessionActions;
}

const stateLabels: Record<PeerSessionState, string> = {
  pending: '等待实时回执', live: '实时会话已就绪', unavailable: '实时会话不可用', reconnecting: '会话连接中断',
};

/** Mounted only for an explicitly selected row on an attached peer. */
export function RemoteDevicesSessionControls({
  devices, deviceId, epoch, workspace, session, actions,
}: RemoteDevicesSessionControlsProps) {
  const [state, setState] = useState<PeerSessionState>('pending');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const live = useRef(false);
  const command = useRef<{ flight: AbortController; kind: 'open' | 'markRead' } | null>(null);
  const markRead = actions?.markRead;
  const active = deviceAccess(devices.getSnapshot(), deviceId).scope;
  const canMarkRead = active?.epoch === epoch && markRead?.supports?.(active) === true;
  const sessionId = session.sessionId;

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    const scope = deviceAccess(devices.getSnapshot(), deviceId).scope;
    const invalidate = () => { live.current = false; command.current?.flight.abort(); };
    const update = (next: PeerSessionState) => {
      if (disposed || scope?.signal.aborted || deviceAccess(devices.getSnapshot(), deviceId).scope?.epoch !== epoch) return;
      live.current = next === 'live';
      if (!live.current) { command.current?.flight.abort(); setNotice(''); }
      setState(next);
    };
    if (scope && scope.epoch === epoch && workspace.surface.control.kind === 'peer' &&
        workspace.surface.control.deviceId === deviceId) {
      scope.signal.addEventListener('abort', invalidate, { once: true });
      try { stop = devices.watchSession(sessionId, update); }
      catch { invalidate(); setState('unavailable'); }
    } else { invalidate(); setState('unavailable'); }
    return () => {
      disposed = true;
      invalidate();
      scope?.signal.removeEventListener('abort', invalidate);
      stop?.();
    };
  }, [devices, deviceId, epoch, sessionId, workspace]);

  // A capability can be withdrawn while the selected peer stays attached.
  useEffect(() => {
    setNotice('');
    return () => { if (command.current?.kind === 'markRead') command.current.flight.abort(); };
  }, [markRead]);

  const run = async (kind: keyof RemoteDevicesSessionActions) => {
    const scope = deviceAccess(devices.getSnapshot(), deviceId).scope;
    if ((kind === 'markRead' ? !canMarkRead : !actions?.open) || !scope || !live.current || command.current || scope.epoch !== epoch ||
        workspace.surface.control.kind !== 'peer' || workspace.surface.control.deviceId !== deviceId) return;
    const flight = new AbortController();
    command.current = { flight, kind };
    setBusy(true); setNotice(''); setError('');
    try {
      const workspaceScope = bindWorkspaceScope(scope, workspace);
      const target = { deviceId, workspace, session, scope: workspaceScope, signal: flight.signal };
      if (kind === 'open') { await actions?.open?.(target); return; }
      if (!markRead?.supports?.(workspaceScope)) return;
      const receipt = await markRead(target);
      const current = deviceAccess(devices.getSnapshot(), deviceId).scope;
      if (flight.signal.aborted || !live.current || current?.signal !== scope.signal ||
          current.epoch !== epoch || !markRead.supports(workspaceScope)) return;
      if (matchesPeerReadReceipt(receipt, target)) setNotice('已标记为已读。');
      else setError(peerProblem({ kind: 'unconfirmed' }, '目标设备未确认会话操作。'));
    } catch (cause) {
      if (!flight.signal.aborted && !scope.signal.aborted) setError(peerProblem(cause, '目标设备未确认会话操作。'));
    } finally {
      if (command.current?.flight === flight) { command.current = null; setBusy(false); }
    }
  };

  return <div data-slot="remote-session-controls" className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <span role="status"><Badge tone={state === 'live' ? 'success' : 'neutral'}>{stateLabels[state]}</Badge></span>
      <Button size="sm" disabled={state !== 'live' || busy || !actions?.open}
        onClick={() => void run('open')}>打开会话</Button>
      <Button size="sm" disabled={state !== 'live' || busy || !canMarkRead}
        onClick={() => void run('markRead')}>标为已读</Button>
    </div>
    {(!actions?.open || !canMarkRead) &&
      <p className="text-xs text-text-muted">仅可使用此宿主已接入的会话操作。</p>}
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {canMarkRead && notice && <p role="status" className="text-xs text-text-muted">{notice}</p>}
  </div>;
}
