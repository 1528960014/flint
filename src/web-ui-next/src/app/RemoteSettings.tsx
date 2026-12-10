import { RemoteWorkspacesScene } from '@/scenes/remote-workspaces/RemoteWorkspacesScene';
import * as xterm from '@/scenes/terminal/adapters/xtermLazy';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import type { RemoteWorkspaceIntent } from '@/domains/remote-workspaces/workbench';

async function openVerified(intent: RemoteWorkspaceIntent) {
  intent.signal.throwIfAborted(); intent.assertCurrent();
  const workspace = { id: intent.workspaceId, rootPath: intent.rootPath, name: intent.name,
    kind: 'remote' as const, metadata: { connectionId: intent.connectionId } };
  await useWorkspaceStore.getState().activateRegisteredRemote(workspace, intent.assertCurrent);
}

export default function RemoteSettings({devices = false}: {devices?: boolean}) {
  const workspace = useWorkspaceStore(s => s.activeWorkspaceId);
  return <RemoteWorkspacesScene key={workspace} defaultTab={devices ? 'devices' : 'ssh'} xterm={xterm} onWorkspaceOpened={openVerified} />;
}
