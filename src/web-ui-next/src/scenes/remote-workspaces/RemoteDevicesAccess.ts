import type { PeerMarkReadAction, PeerSessionActionTarget } from '@/domains/remote-workspaces/peerReadReceipt';
import type { PeerDevicesSnapshot } from '@/domains/remote-workspaces/peerTypes';

export type RemoteDevicesSessionTarget = PeerSessionActionTarget;

type SessionAction = (target: RemoteDevicesSessionTarget) => void | Promise<void>;
export interface RemoteDevicesSessionActions {
  /** Supply only operations supported by the negotiated host. No local defaults. */
  readonly open?: SessionAction;
  readonly markRead?: PeerMarkReadAction;
}

export function deviceAccess(snapshot: PeerDevicesSnapshot, id: string) {
  const device = snapshot.devices.find(item => item.deviceId === id);
  const health = snapshot.connections.find(item => item.deviceId === id)?.health;
  const controllerOnly = ['mobile', 'watch'].includes(device?.kind?.toLowerCase() ?? '');
  const peer = !!id.trim() && !!device && !device.local && snapshot.account === 'signed-in';
  const reachable = peer && snapshot.status === 'ready' && device.online &&
    device.compatible !== false && !controllerOnly;
  const selected = snapshot.active.control.kind === 'peer' && snapshot.active.control.deviceId === id;
  return {
    health, controllerOnly, selected,
    canRevoke: peer && snapshot.status === 'ready',
    canConnect: reachable && health !== 'connecting' && health !== 'starting' && health !== 'reconnecting' &&
      !(selected && health === 'ready'),
    canDisconnect: peer && (selected || health === 'connecting' || health === 'starting' ||
      health === 'reconnecting' || health === 'ready'),
    canBrowse: (device?.local === true && snapshot.status === 'ready') ||
      (reachable && health !== 'refused' && health !== 'unavailable' && health !== 'reconnecting'),
    scope: reachable && selected && health === 'ready' && !snapshot.active.signal.aborted ? snapshot.active : null,
  };
}

/** The SDK classifies failures. Do not render raw relay errors or pairing data. */
export function peerProblem(error: unknown, fallback: string): string {
  const kind = typeof error === 'object' && error !== null && 'kind' in error ? error.kind : null;
  switch (kind) {
    case 'auth': return '账号授权已失效，请重新登录。';
    case 'offline': return '设备连接已断开。';
    case 'refused': return '目标设备已拒绝此请求。';
    case 'unsupported': return '目标宿主不支持此操作。';
    case 'protocol': return '目标宿主返回了无效的回执。';
    case 'identity': case 'scope': case 'aborted': return '设备或工作区身份已变更，请重新选择。';
    case 'busy': return '设备操作正在进行，请稍后重试。';
    case 'unconfirmed': return '尚未收到宿主确认，请刷新状态。';
    default: return fallback;
  }
}
