import type { Session } from '@/flow_chat/types/flow-chat';
import type { SessionMetadata } from '@/shared/types/session-history';
import type { SessionMetadataPage } from '@/infrastructure/api/service-api/SessionAPI';

// Mirrors the IDs allocated by SubagentLinkInfo and dedicated daemon workers.
// Never classify by [Image], guessed agent name, or a generic parentSessionId.
export function isInternalRuntimeSessionId(id: string): boolean {
  if (/^flint-subagent-[0-9a-f]{32}$/.test(id)
    || /^flint-worker-wrk_[0-9a-fA-F]{32}$/.test(id)
    || id.startsWith('flint-bg-worker-') && id.length > 'flint-bg-worker-'.length) return true;
  const legacy = /^sub_([^/\\]+)_([0-9a-f]{8})$/.exec(id);
  return !!legacy && legacy[1] === legacy[1].toLowerCase();
}

type HistoryRecord = Partial<Omit<SessionMetadata, 'sessionKind'>> & {
  sessionId: string; sessionKind?: string; hidden?: boolean; isSubagent?: boolean; title?: string;
};

function isLocalTarget(target: { kind: string } | null | undefined): boolean {
  return !target || target.kind === 'local';
}

function isDefaultLabel(title: string | undefined): boolean {
  // Legacy hosts stored only localized text, without the default title descriptor.
  return !title?.trim() || ['New Session', 'New session', '新会话', '新會話'].includes(title.trim());
}

export function isInternalHistoryRecord(row: HistoryRecord): boolean {
  const custom = row.customMetadata;
  return row.hidden === true || row.isSubagent === true || custom?.hidden === true
    || custom?.isSubagent === true || row.sessionKind === 'subagent'
    || row.sessionKind === 'ephemeral_child' || row.relationship?.kind === 'subagent'
    || custom?.kind === 'subagent' || isInternalRuntimeSessionId(row.sessionId);
}

/** Older hosts and background seeds may not yet apply the daemon catalog policy.
 * An unloaded transcript is not proof of emptiness; require a persisted zero.
 * Direct metadata reads (default-session pointers and child inspectors) bypass this gate.
 */
export function isPublishedHistoryRecord(row: HistoryRecord): boolean {
  if (isInternalHistoryRecord(row)) return false;
  const custom = row.customMetadata;
  const name = row.sessionName ?? row.title;
  return !(row.turnCount === 0 && !row.messageCount && !row.toolCallCount
    && !row.tags?.length && (row.todos == null || (Array.isArray(row.todos) && !row.todos.length))
    && row.reviewActionState == null
    && isLocalTarget(row.executionTarget)
    && !row.lastTurn && row.lastFinishedAt == null && custom?.lastFinishedAt == null
    && !row.lastSubmittedAgentType && !row.lastUserDialogAgentType && !row.needsUserAttention
    && !row.unreadCompletion && (row.status === 'active' || row.status == null) && !row.relationship
    && !custom?.parentSessionId && !custom?.forkOrigin && !custom?.externalBranchOf
    && (!custom?.importedFrom || custom.importedFrom === 'openbitfun')
    && custom?.titleUserEdited !== true && typeof name === 'string' && (isDefaultLabel(name)
      || (custom?.titleKey === 'flow-chat:session.new' && custom.titleParams?.defaultTitleText === name)));
}

/** Keep the host cursor so a page of nothing but old ghosts still advances.
 * If an old host echoed a query but counted hidden rows, the existing legacy
 * reader traverses the remaining pages rather than trusting that query total.
 */
export function publishedSessionPage(page: SessionMetadataPage): SessionMetadataPage {
  const sessions = page.sessions.filter(isPublishedHistoryRecord);
  if (sessions.length === page.sessions.length) return page;
  const ids = new Set(sessions.map(row => row.sessionId));
  const roots = sessions.filter(row => !ids.has(row.relationship?.parentSessionId ?? row.customMetadata?.parentSessionId ?? '')).length;
  return {
    ...page, sessions, catalogQuery: undefined,
    loadedTopLevelCount: roots,
    totalTopLevelCount: Math.max(roots, page.totalTopLevelCount - page.loadedTopLevelCount + roots),
    activities: page.activities?.filter(activity => ids.has(activity.sessionId)),
  };
}

export function isInternalNavigationSession(session: Session): boolean {
  return session.isTransient === true || session.sessionKind === 'subagent'
    || isInternalRuntimeSessionId(session.sessionId);
}

/** Only live, untouched placeholders. For history we use the raw host receipts
 * above, never dialogTurns.length on its own (tail eviction / lazy hydration).
 */
export function isBlankLiveSession(session: Session): boolean {
  return !session.isHistorical && (session.historyState === 'new' || !!session.draft)
    && (!session.sessionKind || session.sessionKind === 'normal')
    && session.status === 'idle' && !session.error && !session.lastSubmittedMode && !session.lastUserDialogMode
    && !session.dialogTurns.length && !session.persistedTurnCount && !session.totalTurnCount
    && !session.lastFinishedAt && !session.hasUnreadCompletion && !session.needsUserAttention
    && !session.todos?.length
    && session.draft?.phase !== 'creating' && session.draft?.phase !== 'submitting'
    && !(session.draft && session.titleSource === 'text' && session.titleStatus === 'generated')
    && session.draft?.modelRouting === undefined && session.draft?.permissionMode === undefined
    && isLocalTarget(session.config?.executionTargetRequest) && isLocalTarget(session.config?.executionTarget)
    && isLocalTarget(session.config?.dispatchTargetRequest) && isLocalTarget(session.config?.dispatchTarget) && !session.config?.dispatchJobId
    && !session.parentSessionId && !session.btwThreads?.length && isDefaultLabel(session.title);
}
