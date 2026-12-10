import { createPreviews, type PreviewOwner } from '@/daemon-sdk/domains/parity-extras/previews';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { peerDevices } from '../remote-workspaces/peerSurface';

export const previews = createPreviews();
export function bindLocalOwner(workspaceId: string, active:()=>boolean = () => true): PreviewOwner {
  const ws = useWorkspaceStore.getState().workspacesById[workspaceId];
  const peer = peerDevices.getSnapshot();
  if (!ws || ws.kind === 'remote' || peer.controlIntent === 'peer' || peer.active.control.kind !== 'local') throw Error('仅支持本机工作区');
  const owner: PreviewOwner = {workspaceId, workspacePath:ws.rootPath, control:'local',execution:'local',
    assertCurrent() {
      const state = useWorkspaceStore.getState(), now = peerDevices.getSnapshot();
      if (!active() || state.activeWorkspaceId !== workspaceId || state.workspacesById[workspaceId]?.rootPath !== ws.rootPath ||
          state.workspacesById[workspaceId]?.kind !== ws.kind || now.active.epoch !== peer.active.epoch ||
          now.controlIntent === 'peer' || now.active.control.kind !== 'local') throw Error('工作区或设备已切换');
    }};
  owner.assertCurrent(); return owner;
}
