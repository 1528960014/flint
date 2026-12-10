import type { PeerCatalogWorkspace, SurfaceScope } from './peerTypes';

/** A live control attachment can select an SSH workspace on the peer. Bind
 * that execution location to the attachment's generation, not the peer's or
 * controller's default local execution location. No IO or implicit activation. */
export function bindWorkspaceScope(active: SurfaceScope, workspace: PeerCatalogWorkspace): SurfaceScope {
  active.assertCurrent();
  const { control, execution } = workspace.surface;
  if (!workspace.workspaceId.trim() || !workspace.rootPath.trim() || active.signal.aborted ||
      control.kind !== active.control.kind ||
      (control.kind === 'peer' && (active.control.kind !== 'peer' || control.deviceId !== active.control.deviceId)) ||
      (execution.kind === 'ssh' && !execution.connectionId.trim())) {
    throw new Error('所选工作区不属于当前控制面');
  }
  return { ...active, execution };
}
