import { readBackPeerMarkRead, type PeerReadAddress } from '@/daemon-sdk/domains/remote-workspaces/peerReadReceipt';
import { checkSignal, createPeerWire, PeerError, record, requiredId } from '@/daemon-sdk/domains/remote-workspaces/peerWire';
import type { DaemonRpcClient } from '@/daemon-sdk/rpcClient';
import type { PeerCatalogWorkspace, PeerHistoryRow, SurfaceScope } from './peerTypes';

export interface PeerSessionActionTarget {
  readonly deviceId: string;
  readonly workspace: PeerCatalogWorkspace;
  readonly session: PeerHistoryRow;
  /** Workspace execution location bound to the current control attachment. */
  readonly scope: SurfaceScope;
  readonly signal: AbortSignal;
}

/** Local injection evidence for ONE verified peer activation, not new ping/wire
 * fields. workspaceIds alone, a host type/version, or a successful generic
 * save cannot prove an existing-row, field-masked, turn-aware merge. */
export interface PeerReadReceiptNegotiation {
  readonly deviceId: string;
  readonly controllerDeviceId: string;
  readonly scope: SurfaceScope;
  readonly workspaceIds: boolean;
  readonly fieldMaskedSave: boolean;
}

export interface PeerReadReceipt extends PeerReadAddress {
  readonly kind: 'peer-readback';
  readonly epoch: number;
  /** Local click lifetime; a cached receipt is not evidence for another click. */
  readonly signal: AbortSignal;
}

export interface PeerMarkReadAction {
  (target: PeerSessionActionTarget): Promise<PeerReadReceipt>;
  supports(scope: SurfaceScope): boolean;
}

/** Only this invocation's confirmed readback can produce a success notice. */
export function matchesPeerReadReceipt(raw: unknown, target: PeerSessionActionTarget): boolean {
  const receipt = record(raw);
  target.scope.assertCurrent();
  return !target.signal.aborted && !target.scope.signal.aborted && receipt?.kind === 'peer-readback' &&
    receipt.deviceId === target.deviceId && receipt.workspaceId === target.workspace.workspaceId &&
    receipt.sessionId === target.session.sessionId && receipt.epoch === target.scope.epoch && receipt.signal === target.signal;
}

/** Lane ⑤ injects the result as sessionActions.markRead, or leaves it undefined.
 * No global/default writer and no probe write to guess the host's capabilities. */
export function createPeerMarkReadAction(
  evidence: PeerReadReceiptNegotiation | null | undefined, rpc: Pick<DaemonRpcClient, 'invoke'>,
): PeerMarkReadAction | undefined {
  if (evidence?.fieldMaskedSave !== true || evidence.workspaceIds !== true) return undefined;
  const { scope: activation, deviceId, controllerDeviceId } = evidence;
  if (requiredId(controllerDeviceId) === requiredId(deviceId) || activation.control.kind !== 'peer' ||
      activation.control.deviceId !== deviceId || activation.surfaceId !== `peer:${deviceId}`) return undefined;
  function checkScope(scope: SurfaceScope) {
    checkSignal(activation.signal); checkSignal(scope.signal);
    activation.assertCurrent(); scope.assertCurrent();
    if (scope.control.kind !== 'peer' || scope.control.deviceId !== deviceId ||
        scope.surfaceId !== activation.surfaceId) throw new PeerError('identity');
    if (scope.epoch !== activation.epoch || scope.signal !== activation.signal) throw new PeerError('aborted');
  }
  function supports(scope: SurfaceScope) {
    try { checkScope(scope); return true; } catch { return false; }
  }
  if (!supports(activation)) return undefined;
  const wire = createPeerWire(rpc);
  async function markRead(target: PeerSessionActionTarget): Promise<PeerReadReceipt> {
    const { workspace, session, scope, signal } = target;
    const fence = () => { checkSignal(signal); checkScope(scope); };
    fence();
    const { control, execution } = workspace.surface;
    if (target.deviceId !== deviceId || control.kind !== 'peer' || control.deviceId !== deviceId) {
      throw new PeerError('identity');
    }
    if (!workspace.rootPath.trim() || execution.kind !== scope.execution.kind ||
        (execution.kind === 'ssh' && (scope.execution.kind !== 'ssh' ||
          requiredId(execution.connectionId) !== scope.execution.connectionId || execution.sshHost !== scope.execution.sshHost))) {
      throw new PeerError('scope');
    }
    const address = { deviceId, workspaceId: requiredId(workspace.workspaceId), sessionId: requiredId(session.sessionId),
      rootPath: workspace.rootPath, connectionId: execution.kind === 'ssh' ? execution.connectionId : null,
      sshHost: execution.kind === 'ssh' ? execution.sshHost : undefined };
    const confirmed = await readBackPeerMarkRead(wire, address, AbortSignal.any([signal, scope.signal]), fence);
    fence();
    return { ...confirmed, kind: 'peer-readback', epoch: scope.epoch, signal };
  }
  return Object.assign(markRead, { supports });
}
