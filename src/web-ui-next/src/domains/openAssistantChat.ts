import { daemonSdk, type SessionMetadata } from '@/daemon-sdk';
import { isInternalSession } from '@/domains/sessionVisibility';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { assistantName, usableWorkspace, type AssistantWorkspace } from './assistantSummary';

type ChatIdentity = Pick<SessionMetadata,
  'sessionId' | 'workspaceId' | 'workspacePath' | 'navigationHidden' | 'parentSessionId' | 'archived' | 'state'>;

function isAssistantChat(session: ChatIdentity, workspace: AssistantWorkspace): boolean {
  if (isInternalSession(session)
    || session.archived || session.state === 'archived' || session.parentSessionId) {
    return false;
  }
  // A path is sufficient for legacy local assistant records, but must never
  // override a conflicting ID. Don't case-fold paths on case-sensitive hosts.
  if (session.workspacePath && session.workspacePath !== workspace.rootPath) return false;
  return session.workspaceId
    ? session.workspaceId === workspace.id
    : session.workspacePath === workspace.rootPath;
}

async function findChat(workspace: AssistantWorkspace): Promise<SessionMetadata | undefined> {
  // list_sessions returns SessionResponse without workspaceId/workspacePath;
  // only the persisted page carries ownership and daemon navigation order.
  const scope = { workspaceId: workspace.id, workspacePath: workspace.rootPath };
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await daemonSdk.sessions.listPersistedPage({ ...scope, cursor, limit: 40 });
    const chat = page.sessions.find(session => isAssistantChat(session, workspace));
    if (chat || !page.hasMore) return chat;
    if (!page.nextCursor || seen.has(page.nextCursor)) {
      throw new Error('助理对话列表不完整，请刷新后重试。');
    }
    cursor = page.nextCursor;
    seen.add(cursor);
  }
}

let opening = false;

export async function openAssistantChat(workspace: AssistantWorkspace): Promise<void> {
  if (!usableWorkspace(workspace)) {
    throw new Error('助理工作区不可用，无法打开对话。');
  }
  if (opening) throw new Error('正在打开助理对话，请稍后重试。');
  opening = true;
  try {
    const originId = useWorkspaceStore.getState().activeWorkspaceId;
    const scene = useAppShellStore.getState().activeScene;
    const assertCurrent = (expectedId: string | null) => {
      const state = useWorkspaceStore.getState();
      const known = state.workspacesById[workspace.id];
      if (state.activeWorkspaceId !== expectedId || useAppShellStore.getState().activeScene !== scene
        || (known && (!usableWorkspace(known) || known.rootPath !== workspace.rootPath))) {
        throw new Error('工作区或页面已切换，未打开助理对话。');
      }
    };
    assertCurrent(originId);
    let chat = await findChat(workspace);
    assertCurrent(originId);
    const workspaces = useWorkspaceStore.getState();
    // The store opens a closed workspace by ID and owns the draft guard.
    // Opening by path can activate an unrelated project with the same root.
    if (!workspaces.workspacesById[workspace.id]) {
      workspaces.upsertWorkspaceLocal({ ...workspace, kind: 'assistant' });
    }
    await workspaces.switchWorkspace(workspace.id);
    assertCurrent(workspace.id);

    if (!chat) {
      // create_session binds by workspace ID/path, not by assistant profile ID.
      // The catalog store's createSession selects before we could check the ACK.
      const created = await daemonSdk.sessions.create({
        workspaceId: workspace.id,
        workspacePath: workspace.rootPath,
        title: `与${assistantName(workspace)}的对话`,
      });
      if (!created || !isAssistantChat(created, workspace)) {
        throw new Error('创建结果缺少有效会话或与助理工作区不符，未打开对话。');
      }
      const now = Date.now();
      chat = {
        sessionId: created.sessionId, title: created.sessionName, mode: created.agentType,
        modelId: created.modelId, workspaceId: workspace.id, workspacePath: workspace.rootPath,
        createdAt: now, updatedAt: now, state: 'idle',
      };
      assertCurrent(workspace.id);
    }

    // Activation emits workspace:activated synchronously but bootstrap
    // does not await loadSessions. A scoped, awaited load takes the store's
    // loadSeq ahead of that pending snapshot, so it cannot undo our selection.
    const catalog = useSessionCatalogStore.getState();
    if (catalog.loading) {
      await catalog.loadSessions({ workspaceId: workspace.id, workspacePath: workspace.rootPath });
      assertCurrent(workspace.id);
      if (useSessionCatalogStore.getState().loading) {
        throw new Error('对话目录正在刷新，请稍后重试。');
      }
    }
    catalog.setWorkspaceFilter(workspace.rootPath, workspace.id);
    catalog.upsertSession(chat);
    catalog.selectSession(chat.sessionId);
    useAppShellStore.getState().setActiveScene('chat');
  } finally {
    opening = false;
  }
}
