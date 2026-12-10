import { Cpu, Monitor, Smartphone, SquareTerminal, Watch } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import type { PeerDevice, PeerDevices, PeerDevicesSnapshot, PeerHealth } from '@/domains/remote-workspaces/peerTypes';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, AlertDialogTrigger, Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
} from '@/ui/primitives';
import { deviceAccess, peerProblem, type RemoteDevicesSessionActions } from './RemoteDevicesAccess';
import { RemoteDevicesCatalog } from './RemoteDevicesCatalog';
import { ConnectionBadge } from './ConnectionBadge';

export interface RemoteDevicesCardProps {
  devices: PeerDevices;
  device: PeerDevice;
  snapshot: PeerDevicesSnapshot;
  expanded: boolean;
  onExpand(open: boolean): void;
  sessionActions?: RemoteDevicesSessionActions;
  onNotice(message: string): void;
}

const healthLabels: Record<PeerHealth, string> = {
  connecting: '正在连接', starting: '宿主启动中', ready: '控制连接已就绪',
  reconnecting: '连接中断，正在重连', refused: '目标设备已拒绝控制', unavailable: '控制连接不可用',
};
const deviceKinds = new Map([
  ['desktop', { label: '桌面设备', Icon: Monitor }], ['cli', { label: '命令行设备', Icon: SquareTerminal }],
  ['mobile', { label: '手机', Icon: Smartphone }], ['watch', { label: '手表', Icon: Watch }],
]);

export function RemoteDevicesCard({ devices, device, snapshot, expanded, onExpand, sessionActions, onNotice }: RemoteDevicesCardProps) {
  const heading = useId();
  const catalogId = useId();
  const { deviceId, name, local, online, kind, compatible } = device;
  const { Icon, label } = deviceKinds.get(kind?.toLowerCase() ?? '') ?? { Icon: Cpu, label: kind || '未知设备类型' };
  const access = deviceAccess(snapshot, deviceId);
  const { health, selected, canBrowse } = access;
  const current = local ? snapshot.controlIntent === 'local' && snapshot.active.control.kind === 'local' : selected;
  const hasConnection = selected || health === 'ready' || health === 'connecting' || health === 'starting' || health === 'reconnecting';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef(false);

  async function connectOrDisconnect(connect: boolean) {
    const latest = deviceAccess(devices.getSnapshot(), deviceId);
    if (flight.current || (connect ? !latest.canConnect : !latest.canDisconnect)) return;
    flight.current = true; setBusy(true); setError('');
    try {
      if (connect) await devices.connect(deviceId);
      else await devices.disconnect(deviceId);
    } catch (cause) { setError(peerProblem(cause, connect ? '未能连接到目标设备。' : '未能确认已断开控制。')); }
    finally { flight.current = false; setBusy(false); }
  }

  async function revoke() {
    if (!deviceAccess(devices.getSnapshot(), deviceId).canRevoke) throw { kind: 'scope' };
    onExpand(false); setError('');
    const receipt = await devices.revokeDevice(deviceId);
    if (receipt !== 'directory-removed') throw { kind: 'unconfirmed' };
    onNotice(`已从设备目录移除「${name}」。尚未验证 Relay 端撤销。`);
  }

  return <Card variant="outlined" render={<article aria-labelledby={heading} />} data-slot="remote-device-card">
    <CardHeader className="flex items-start gap-3 space-y-0">
      <span data-slot="remote-device-icon" aria-hidden="true"
        className="grid size-10 shrink-0 place-items-center rounded-lg bg-canvas text-text-muted">
        <Icon size={20} strokeWidth={1.75} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <CardTitle id={heading} className="break-all">{name || deviceId}</CardTitle>
          {local && <Badge>本机</Badge>}
          {current && <Badge tone="accent">当前控制面</Badge>}
        </div>
        <CardDescription className="break-all text-xs">{label} · {deviceId}</CardDescription>
      </div>
      <div className="flex max-w-[45%] flex-wrap justify-end gap-1">
        <ConnectionBadge tone={online ? 'info' : 'neutral'} label={online ? '在线' : '离线'} />
        {!local && <ConnectionBadge announce={selected}
          tone={health === 'refused' ? 'danger' : health === 'ready' ? 'success' : 'neutral'}
          label={health ? healthLabels[health] : '未建立控制连接'} />}
      </div>
    </CardHeader>
    <CardContent className="space-y-3">
      {access.controllerOnly && <p className="text-sm text-text-muted">此设备仅可作为控制端，不能浏览其工作区。</p>}
      {compatible === false && <p className="text-sm text-text-muted">设备版本不兼容，无法连接。</p>}
      <div className="flex flex-wrap items-center gap-2">
        {!local && !access.controllerOnly && <Button size="sm" disabled={busy || !access.canConnect}
          onClick={() => void connectOrDisconnect(true)}>{health === 'refused' || health === 'unavailable' ? '重试连接' : '控制此设备'}</Button>}
        {!local && hasConnection && <Button size="sm" disabled={busy || !access.canDisconnect}
          onClick={() => void connectOrDisconnect(false)}>断开控制</Button>}
        <Button size="sm" aria-expanded={canBrowse && expanded} aria-controls={catalogId} disabled={!canBrowse}
          onClick={() => onExpand(!expanded)}>{expanded && canBrowse ? '收起工作区目录' : '查看工作区目录'}</Button>
        {!local && <AlertDialog formatError={cause => peerProblem(cause, '未能确认设备已移除。')}>
          <AlertDialogTrigger render={<Button size="sm" variant="danger" />} disabled={busy || !access.canRevoke}>撤销设备…</AlertDialogTrigger>
          <AlertDialogContent className="grid gap-3 p-4">
            <AlertDialogTitle>撤销「{name || deviceId}」？</AlertDialogTitle>
            <AlertDialogDescription>将停止在本机使用此设备，并请求从设备目录移除它。这不等于已在 Relay 端撤销所有访问。</AlertDialogDescription>
            <div className="flex flex-wrap justify-end gap-2">
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction disabled={!access.canRevoke} onConfirm={revoke}>确认撤销</AlertDialogAction>
            </div>
          </AlertDialogContent>
        </AlertDialog>}
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {canBrowse && expanded && <div id={catalogId}>
        <RemoteDevicesCatalog key={snapshot.active.epoch} devices={devices} device={device} scope={access.scope} sessionActions={sessionActions} />
      </div>}
    </CardContent>
  </Card>;
}
