/**
 * Active-session presentation projection.
 * FlowChatStore owns selection; ModernFlowChatStore only projects that selection.
 * Maintains original concept: Session → DialogTurn → ModelRound → FlowItem
 */

import { flowChatStore } from '../store/FlowChatStore';
import { useModernFlowChatStore } from '../store/modernFlowChatStore';
import type { Session } from '../types/flow-chat';

function isSessionAlreadySynced(
  sessionId: string,
  session: Session,
  modernStore: ReturnType<typeof useModernFlowChatStore.getState>
): boolean {
  if (
    modernStore.activeSession?.sessionId !== sessionId ||
    modernStore.activeSession !== session
  ) {
    return false;
  }

  if (modernStore.virtualItems.length === 0 && session.historyState === 'ready' && hasRenderableContent(session)) {
    return false;
  }

  return true;
}

function hasRenderableContent(session: Session): boolean {
  return session.dialogTurns.some(turn =>
    Boolean(turn.userMessage) ||
    (turn.status === 'image_analyzing' && turn.modelRounds.length === 0) ||
    turn.modelRounds.some(round => round.items.length > 0)
  );
}

/**
 * Sync session data to new Store
 */
export function syncSessionToModernStore(sessionId: string): void {
  // An async opener may finish after selection changed or the session was
  // removed. Presentation sync must never become another selection writer.
  if (flowChatStore.getState().activeSessionId !== sessionId) return;
  syncActiveSessionToModernStore();
}

const scopedProjectionOwners = new Map<string, number>();

function hasSameShellSessionSummary(a: Session | null, b: Session): boolean {
  if (!a) return false;
  if (a === b) return true;
  return (
    a.sessionId === b.sessionId
    && a.workspaceId === b.workspaceId
    && a.workspacePath === b.workspacePath
    && a.projectWorkspaceId === b.projectWorkspaceId
    && a.projectWorkspacePath === b.projectWorkspacePath
    && a.remoteConnectionId === b.remoteConnectionId
    && a.remoteSshHost === b.remoteSshHost
    && a.title === b.title
    && a.status === b.status
    && a.mode === b.mode
    && a.historyState === b.historyState
    && a.config === b.config
  );
}

/**
 * Mark `sessionId` as projected by a scoped `ModernFlowChatStore` (for example
 * `KeepAliveFlowChatHost`'s active hot slot) so the default singleton store does
 * not duplicate `virtualItems` projection or retain a second copy on every
 * streaming update.
 */
export function claimScopedActiveSessionProjection(sessionId: string): () => void {
  scopedProjectionOwners.set(sessionId, (scopedProjectionOwners.get(sessionId) ?? 0) + 1);
  if (flowChatStore.getState().activeSessionId === sessionId) {
    syncActiveSessionToModernStore();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (scopedProjectionOwners.get(sessionId) ?? 0) - 1;
    if (next <= 0) {
      scopedProjectionOwners.delete(sessionId);
    } else {
      scopedProjectionOwners.set(sessionId, next);
    }
    if (syncConsumers.size > 0 && flowChatStore.getState().activeSessionId === sessionId) {
      syncActiveSessionToModernStore();
    }
  };
}

function syncActiveSessionToModernStore(): void {
  const state = flowChatStore.getState();
  const session = state.activeSessionId ? state.sessions.get(state.activeSessionId) : undefined;
  const modernStore = useModernFlowChatStore.getState();
  if (!session) {
    // Empty is an authoritative projection too, including the first sync after
    // remount and a dangling selection. Do not depend on subscriber-local history.
    if (modernStore.activeSession || modernStore.virtualItems.length || modernStore.visibleTurnInfo) {
      modernStore.clear();
    }
    return;
  }

  if ((scopedProjectionOwners.get(session.sessionId) ?? 0) > 0) {
    if (modernStore.virtualItems.length === 0 && hasSameShellSessionSummary(modernStore.activeSession, session)) {
      return;
    }
    modernStore.setActiveSessionReference?.(session);
    return;
  }

  if (!isSessionAlreadySynced(session.sessionId, session, modernStore)) {
    modernStore.setActiveSession(session);
  }
}

const syncConsumers = new Set<symbol>();
let unsubscribeSource: (() => void) | undefined;

/** Share one source subscription across the shell and standalone chat hosts. */
export function startAutoSync(): () => void {
  const consumer = Symbol();
  syncConsumers.add(consumer);
  unsubscribeSource ??= flowChatStore.subscribe(syncActiveSessionToModernStore);
  syncActiveSessionToModernStore();

  return () => {
    syncConsumers.delete(consumer);
    if (syncConsumers.size === 0) {
      unsubscribeSource?.();
      unsubscribeSource = undefined;
    }
  };
}
