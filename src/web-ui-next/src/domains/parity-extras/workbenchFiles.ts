import { useMemo, useSyncExternalStore } from 'react';
import type { WorkspaceInfo } from '@/daemon-sdk/types/workspace';
import { bindWorkbenchFiles } from '../contracts/fileExecution';
import { peerDevices } from '../remote-workspaces/peerDevices';
import { selectActiveWorkspace, useWorkspaceStore } from '../stores/workspaceStore';
import { bindLocalOwner } from './localOwner';

function surfaceKey() {
  const { active, controlIntent } = peerDevices.getSnapshot();
  return JSON.stringify([active.epoch, active.control.kind, controlIntent]);
}

export function bindControllerFiles(ws: WorkspaceInfo) {
  const files = bindWorkbenchFiles(ws, () => selectActiveWorkspace(useWorkspaceStore.getState()));
  const local = bindLocalOwner(ws.id);
  return {
    key: JSON.stringify([files.key, surfaceKey()]),
    assertCurrent() { files.assertCurrent(); local.assertCurrent(); },
  };
}

/** Observing an already-owned lease never attaches to a peer. */
export function useWorkbenchFiles(ws: WorkspaceInfo | null | undefined, id?: string | null, path?: string | null) {
  const surface = useSyncExternalStore(peerDevices.subscribe, surfaceKey, surfaceKey);
  return useMemo(() => {
    try {
      if (!ws || ws.id !== id || ws.rootPath !== path || surfaceKey() !== surface) throw Error('文件所属工作区未就绪');
      return { owner: bindControllerFiles(ws) };
    } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  }, [ws, id, path, surface]);
}
