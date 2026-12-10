import { QrCode, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { peerDevices } from '@/domains/remote-workspaces/peerSurface';
import type { PeerDevices } from '@/domains/remote-workspaces/peerTypes';
import { Button, cn } from '@/ui/primitives';
import { MotionProvider } from '@/ui/motion';
import { QrPairingModal } from './QrPairingModal';
import { deviceAccess, peerProblem, type RemoteDevicesSessionActions } from './RemoteDevicesAccess';
import { RemoteDevicesCard } from './RemoteDevicesCard';
import { RemoteDevicesPermission } from './RemoteDevicesPermission';

export interface RemoteDevicesPanelProps {
  devices?: PeerDevices;
  sessionActions?: RemoteDevicesSessionActions;
  className?: string;
}

const accounts = {
  unknown: '正在确认账号状态', 'signed-in': '已登录', 'signed-out': '未登录，请登录后管理其他设备。',
  expired: '账号授权已过期，请重新登录。',
} as const;

export function RemoteDevicesPanel({ devices = peerDevices, sessionActions, className }: RemoteDevicesPanelProps) {
  const snapshot = useSyncExternalStore(devices.subscribe, devices.getSnapshot, devices.getSnapshot);
  useEffect(() => devices.start(), [devices]);

  const [pairing, setPairing] = useState(false);
  const [expanded, setExpanded] = useState<{ id: string; epoch: number; source: PeerDevices } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const ticket = useRef<symbol | null>(null);
  useEffect(() => {
    setExpanded(null); setPairing(false); setPending(false); setError(''); setNotice('');
    return () => { ticket.current = null; };
  }, [devices]);

  const showCatalog = expanded?.source === devices && expanded.epoch === snapshot.active.epoch &&
    deviceAccess(snapshot, expanded.id).canBrowse;
  // Losing access or changing activation retires the lease. Returning online
  // (even to the same device ID) must not implicitly request its catalog again.
  useEffect(() => { if (expanded && !showCatalog) setExpanded(null); }, [expanded, showCatalog]);

  async function run(action: () => Promise<void>, fallback: string) {
    if (ticket.current) return;
    const current = Symbol();
    ticket.current = current;
    setPending(true); setError(''); setNotice('');
    try { await action(); }
    catch (cause) { if (ticket.current === current) setError(peerProblem(cause, fallback)); }
    finally {
      if (ticket.current === current) { ticket.current = null; setPending(false); }
    }
  }

  const ready = snapshot.status === 'ready';
  const loading = snapshot.status === 'loading' || snapshot.status === 'idle';
  const cards = useMemo(() => [...snapshot.devices].sort((a, b) =>
    Number(b.local) - Number(a.local) || a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId)),
  [snapshot.devices]);
  return <section data-slot="remote-devices-panel" aria-label="远程设备" className={cn('space-y-4', className)}>
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-base font-semibold">我的设备</h2>
        <p className="text-sm text-text-muted">{accounts[snapshot.account]}</p></div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void run(() => devices.refresh(), '无法刷新设备列表。')}
          disabled={pending || loading}><RefreshCw aria-hidden size={16} />刷新设备</Button>
        <Button onClick={() => setPairing(true)}><QrCode aria-hidden size={16} />扫码配对</Button>
      </div>
    </header>
    <RemoteDevicesPermission devices={devices} snapshot={snapshot} disabled={pending} />
    {snapshot.controlIntent === 'peer' && <Button onClick={() => devices.selectLocal()}>返回本机</Button>}
    {loading && <p role="status">正在读取设备状态…</p>}
    {(error || snapshot.error || snapshot.status === 'error') &&
      <p role="alert" className="text-sm text-danger">{error || snapshot.error || '无法读取设备列表，请刷新重试。'}</p>}
    {notice && <p role="status" className="text-sm text-text-muted">{notice}</p>}
    {ready && !snapshot.devices.length && <p className="text-sm text-text-muted">设备列表为空。</p>}
    <MotionProvider><ul aria-label="设备列表" className="space-y-3">
      {cards.map(device => <li key={device.deviceId}>
        <RemoteDevicesCard devices={devices} device={device} snapshot={snapshot}
          expanded={showCatalog && expanded.id === device.deviceId} onExpand={open => setExpanded(open
            ? { id: device.deviceId, epoch: snapshot.active.epoch, source: devices } : null)}
          sessionActions={sessionActions} onNotice={setNotice} />
      </li>)}
    </ul></MotionProvider>
    <QrPairingModal open={pairing} onOpenChange={setPairing} />
  </section>;
}
