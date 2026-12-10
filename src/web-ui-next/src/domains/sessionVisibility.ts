import type { SessionLifecycleState, SessionMetadata } from '@/daemon-sdk';

type SessionIdentity = Pick<SessionMetadata, 'sessionId' | 'navigationHidden' | 'parentSessionId' | 'relationshipKind'>;

/** Projection only. Never delete a hidden child or infer ownership from its title. */
export function isInternalSession(session: SessionIdentity): boolean {
  return typeof session.sessionId !== 'string' || !session.sessionId.trim() || session.sessionId.startsWith('sub_') || session.navigationHidden === true ||
    (!!session.parentSessionId && !session.relationshipKind);
}

export function isEmptyNewSession(session: SessionMetadata): boolean {
  const counts = [session.turnCount, session.messageCount].filter(n => n !== undefined);
  return session.title?.trim().toLowerCase() === 'new session' &&
    counts.length > 0 && counts.every(n => n === 0);
}

export function isListedSession(
  session: SessionMetadata, activeId: string | null,
  draft?: { text: string; attachmentPaths: readonly string[] }, activity?: SessionLifecycleState,
): boolean {
  if (isInternalSession(session)) return false;
  const state = activity ?? session.state;
  return !isEmptyNewSession(session) || session.sessionId === activeId || !!session.pinned ||
    !!session.archived || !!(state && state !== 'idle') || !!draft?.text.trim() || !!draft?.attachmentPaths.length;
}
