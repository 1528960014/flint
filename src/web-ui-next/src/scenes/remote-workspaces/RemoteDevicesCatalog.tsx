import { useEffect, useState } from 'react';
import type { DeviceCatalog, PeerCatalogWorkspace, PeerDevice, PeerDevices, SurfaceScope } from '@/domains/remote-workspaces/peerTypes';
import { Badge, Button } from '@/ui/primitives';
import { deviceAccess, peerProblem, type RemoteDevicesSessionActions } from './RemoteDevicesAccess';
import { RemoteDevicesHistory } from './RemoteDevicesHistory';

export interface RemoteDevicesCatalogProps {
  devices: PeerDevices;
  device: PeerDevice;
  scope: SurfaceScope | null;
  sessionActions?: RemoteDevicesSessionActions;
}

interface Directory {
  lease: DeviceCatalog;
  workspaces: readonly PeerCatalogWorkspace[];
}

/** One explicitly expanded card, one read-only lease. Expanding never attaches a controller. */
export function RemoteDevicesCatalog({ devices, device, scope, sessionActions }: RemoteDevicesCatalogProps) {
  const { deviceId, local } = device;
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let disposed = false;
    let lease: DeviceCatalog | undefined;
    setDirectory(null); setSelected(null); setError('');
    async function read() {
      try {
        if (!deviceAccess(devices.getSnapshot(), deviceId).canBrowse) throw { kind: 'scope' };
        lease = devices.openCatalog(local ? { kind: 'local' } : { kind: 'peer', deviceId });
        const workspaces = await lease.listWorkspaces();
        if (disposed) return;
        if (workspaces.some(({ surface: { control } }) =>
          local ? control.kind !== 'local' : control.kind !== 'peer' || control.deviceId !== deviceId)) {
          throw { kind: 'identity' };
        }
        setDirectory({ lease, workspaces });
      } catch (cause) {
        if (!disposed) setError(peerProblem(cause, '未能读取此设备的工作区目录。'));
      }
    }
    void read();
    return () => { disposed = true; lease?.dispose(); };
  }, [attempt, devices, deviceId, local]);

  const workspace = directory?.workspaces.find(row => row.workspaceId === selected);
  return <section data-slot="remote-devices-catalog" aria-label={`${device.name}的工作区目录`}
    className="space-y-2 border-t border-border pt-3">
    <h4 className="text-sm font-medium">已打开的工作区</h4>
    {error ? <div className="space-y-2">
      <p role="alert" className="text-sm text-danger">{error}</p>
      <Button size="sm" onClick={() => setAttempt(n => n + 1)}>重试读取目录</Button>
    </div> : !directory ? <p role="status">正在读取此设备的目录…</p>
      : directory.workspaces.length === 0 ? <p className="text-sm text-text-muted">此设备没有已打开的工作区。</p>
      : <ul className="space-y-2">{directory.workspaces.map(row => <li key={row.workspaceId}>
        <Button size="sm" variant="ghost" aria-expanded={selected === row.workspaceId}
          onClick={() => setSelected(selected === row.workspaceId ? null : row.workspaceId)}
          className="h-auto max-w-full flex-wrap justify-start whitespace-normal py-1">
          <span className="break-all">{row.name || row.workspaceId}</span>
          <Badge>{row.surface.execution.kind === 'ssh' ? `SSH · ${row.surface.execution.sshHost || row.surface.execution.connectionId}`
            : '设备内执行'}</Badge>
        </Button>
        <p className="break-all text-xs text-text-muted">{row.rootPath}</p>
      </li>)}</ul>}
    {directory && workspace && <RemoteDevicesHistory key={workspace.workspaceId}
      catalog={directory.lease} workspace={workspace} devices={devices} deviceId={deviceId}
      scope={scope} actions={sessionActions} />}
  </section>;
}
