import { expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { useWorkspaceStore } from '../workspaceStore';

it('an editor first loaded during a workspace RPC cannot open the departing owner', async () => {
  const ws = useWorkspaceStore.getState();
  ws.upsertWorkspaceLocal({ id: 'old', name: 'Old', rootPath: '/old' });
  ws.upsertWorkspaceLocal({ id: 'new', name: 'New', rootPath: '/new' });
  useWorkspaceStore.setState({ activeWorkspaceId: 'old' });
  let reply!: () => void;
  const rpc = vi.spyOn(daemonSdk.workspace, 'setActive').mockImplementation(() => new Promise(resolve => { reply = resolve; }));
  const read = vi.spyOn(daemonSdk.workspace, 'readFileContent');
  try {
    const change = ws.switchWorkspace('new');
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledOnce());
    const { useEngineeringSceneStore } = await import('../engineeringSceneStore');
    const editor = useEngineeringSceneStore.getState;
    expect(editor().editorSuspended).toBe(true);
    await editor().openFile('/old/file', '/old', undefined, 'old');
    expect(read).not.toHaveBeenCalled();
    reply();
    await change;
    expect(editor().editorSuspended).toBe(false);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe('new');
  } finally {
    vi.restoreAllMocks();
  }
});
