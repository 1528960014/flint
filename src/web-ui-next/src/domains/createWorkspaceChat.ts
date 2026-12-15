import { useAppShellStore } from './stores/appShellStore';
import { useSessionCatalogStore } from './stores/sessionCatalogStore';
import { selectActiveWorkspace, useWorkspaceStore } from './stores/workspaceStore';

/** Shared by the rail, shortcut and palette. Navigate only after a scoped create ACK. */
export async function createWorkspaceChat(): Promise<void> {
  const shell = useAppShellStore.getState();
  const ws = selectActiveWorkspace(useWorkspaceStore.getState());
  if (!ws) {
    shell.pushToast({ tone: 'warning', title: '请先选择工作区', description: '新会话需要绑定到已打开的工作区。' });
    return;
  }
  try {
    const session = await useSessionCatalogStore.getState().createSession({
      workspaceId: ws.id,
      workspacePath: ws.rootPath,
      ...(ws.harnessType ? { mode: ws.harnessType } : {}),
    });
    const current = selectActiveWorkspace(useWorkspaceStore.getState());
    if (current?.id === ws.id && current.rootPath === ws.rootPath &&
        useSessionCatalogStore.getState().activeSessionId === session.sessionId &&
        useAppShellStore.getState().activeScene === shell.activeScene) shell.setActiveScene('chat');
  } catch (error) {
    shell.pushToast({ tone: 'danger', title: '未能新建会话', description: error instanceof Error ? error.message : String(error) });
  }
}
