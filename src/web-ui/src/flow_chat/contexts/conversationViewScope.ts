import { createContext, useContext } from 'react';
import type { Session } from '../types/flow-chat';

/** A view selects a session; it never takes ownership of the runtime selection. */
export interface ConversationSessionRef {
  surfaceId: string;
  sessionId: string;
}

export interface ConversationViewScope extends ConversationSessionRef {
  viewId: string;
  presentation: 'standard' | 'compact';
}

export const ConversationViewScopeContext = createContext<ConversationViewScope | null>(null);
export const useConversationViewScope = () => useContext(ConversationViewScopeContext);
export const ConversationViewActiveContext = createContext<boolean>(true);
export const useConversationViewActive = () => useContext(ConversationViewActiveContext);
export const ConversationTextVisibilityContext = createContext(true);
/**
 * Shared render-equality comparator for scoped session projections
 * (`ConversationViewProvider` and `KeepAliveFlowChatHost`).
 *
 * `flowChatStore.switchSession` clones a `Session` object solely to bump
 * `lastActiveAt`. Comparing renderable fields skips redundant projection
 * rebuilds on pure timestamp clones while still catching updates to todos,
 * i18n title fields, partial history counters, goal state, token usage, etc.
 */
export function isSameProjectedSession(a: Session | null, b: Session | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.sessionId !== b.sessionId) return false;
  return (
    a.dialogTurns === b.dialogTurns
    && a.title === b.title
    && a.titleSource === b.titleSource
    && a.titleI18nKey === b.titleI18nKey
    && a.titleI18nParams === b.titleI18nParams
    && a.titleStatus === b.titleStatus
    && a.status === b.status
    && a.persistedStatus === b.persistedStatus
    && a.error === b.error
    && a.mode === b.mode
    && a.lastUserDialogMode === b.lastUserDialogMode
    && a.lastSubmittedMode === b.lastSubmittedMode
    && a.historyState === b.historyState
    && a.isHistorical === b.isHistorical
    && a.isPartial === b.isPartial
    && a.loadedTurnCount === b.loadedTurnCount
    && a.persistedTurnCount === b.persistedTurnCount
    && a.totalTurnCount === b.totalTurnCount
    && a.turnCatalog === b.turnCatalog
    && a.todos === b.todos
    && a.needsUserAttention === b.needsUserAttention
    && a.contextRestoreState === b.contextRestoreState
    && a.config === b.config
    && a.externalHistory === b.externalHistory
    && a.externalContinuationPermissionMode === b.externalContinuationPermissionMode
    && a.draft === b.draft
    && a.goalModeActive === b.goalModeActive
    && a.threadGoal === b.threadGoal
    && a.currentTokenUsage === b.currentTokenUsage
    && a.currentAcpContextUsage === b.currentAcpContextUsage
    && a.maxContextTokens === b.maxContextTokens
    && a.workspacePath === b.workspacePath
    && a.continuationPolicy === b.continuationPolicy
    && a.btwThreads === b.btwThreads
  );
}
