import { daemonSdk, type SessionMetadata } from '@/daemon-sdk';
import { isInternalSession } from './sessionVisibility';
import { useSessionCatalogStore } from './stores/sessionCatalogStore';
import { useWorkspaceStore } from './stores/workspaceStore';

export interface SessionSearchScope {
  workspaceId: string;
  workspacePath: string;
}

export function isCurrentSearchScope({ workspaceId, workspacePath }: SessionSearchScope) {
  const state = useWorkspaceStore.getState();
  return !!workspaceId.trim() && !!workspacePath.trim() && state.activeWorkspaceId === workspaceId &&
    state.workspacesById[workspaceId]?.rootPath === workspacePath;
}

// Older metadata may only have one scope field. Require positive evidence
// of ownership and never let one matching field mask a conflicting one.
export function sessionInSearchScope(
  session: SessionMetadata,
  scope: SessionSearchScope,
  workspaces = useWorkspaceStore.getState().workspacesById,
) {
  if (session.workspacePath && session.workspacePath !== scope.workspacePath) return false;
  if (session.workspaceId) return session.workspaceId === scope.workspaceId;
  // Path-only legacy rows cannot identify one of two workspaces at the same root.
  return session.workspacePath === scope.workspacePath &&
    !Object.values(workspaces).some(ws => ws.id !== scope.workspaceId && ws.rootPath === scope.workspacePath);
}

function assertCurrent(scope: SessionSearchScope, signal: AbortSignal) {
  if (signal.aborted || !isCurrentSearchScope(scope)) {
    throw new DOMException('Search no longer current', 'AbortError');
  }
}

export async function searchSessionContent(query: string, scope: SessionSearchScope, signal: AbortSignal) {
  assertCurrent(scope, signal);
  const result = await daemonSdk.sessions.searchContent(query, scope, signal);
  assertCurrent(scope, signal);
  const { sessionsById } = useSessionCatalogStore.getState();
  return {
    hits: result.hits.filter(hit => {
      const session = sessionsById[hit.sessionId];
      return !isInternalSession(session ?? hit) && !hit.archived && (!session || (!session.archived && session.state !== 'archived' && sessionInSearchScope(session, scope)));
    }),
    truncated: result.truncated,
  };
}

function assertSelectable(session: SessionMetadata | null, sessionId: string, scope: SessionSearchScope): asserts session is SessionMetadata {
  if (!session || isInternalSession(session) || session.sessionId !== sessionId || session.archived || session.state === 'archived' ||
      !sessionInSearchScope(session, scope)) {
    throw new Error('无法在当前工作区确认该会话');
  }
}

export async function selectContentSession(sessionId: string, scope: SessionSearchScope, signal: AbortSignal) {
  assertCurrent(scope, signal);
  const catalog = useSessionCatalogStore.getState();
  const cached = catalog.sessionsById[sessionId];
  const session = cached ?? await daemonSdk.sessions.loadMetadata(sessionId, signal, scope);
  assertCurrent(scope, signal);
  assertSelectable(session, sessionId, scope);
  if (!cached) {
    // A catalog refresh may have loaded (or archived) the row during the RPC.
    const current = useSessionCatalogStore.getState().sessionsById[sessionId];
    if (current) assertSelectable(current, sessionId, scope);
    else catalog.upsertSession(session);
  }
  assertCurrent(scope, signal);
  catalog.selectSession(sessionId);
}
