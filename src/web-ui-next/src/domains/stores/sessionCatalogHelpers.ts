import {
  normalizeSessionLifecycleState,
  type SessionLifecycleState,
  type SessionMetadata,
} from '@/daemon-sdk';

export function parseSessionStateChangedPayload(
  payload: Record<string, unknown> | undefined,
): { sessionId: string; state: SessionLifecycleState } | null {
  if (!payload) return null;
  const sessionId =
    typeof payload.sessionId === 'string'
      ? payload.sessionId
      : typeof payload.session_id === 'string'
        ? payload.session_id
        : '';
  const state = normalizeSessionLifecycleState(payload.newState ?? payload.state);
  return sessionId && state ? { sessionId, state } : null;
}

const PINNED_SESSIONS_STORAGE_KEY = 'flint.ui-next.pinnedSessionIds';

export function readLocalPinnedSet(): Set<string> {
  try {
    const raw =
      typeof window !== 'undefined' ? window.localStorage?.getItem(PINNED_SESSIONS_STORAGE_KEY) : null;
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is string => typeof item === 'string'))
      : new Set();
  } catch {
    return new Set();
  }
}

export function writeLocalPinnedSet(pinnedIds: readonly string[]): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify(pinnedIds));
    }
  } catch {
    // Ignore storage errors.
  }
}

const sortByUpdatedDesc = (a: SessionMetadata, b: SessionMetadata) =>
  (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

export function rebuildSessionBuckets(
  sessionsById: Record<string, SessionMetadata>,
  localPins: Set<string>,
) {
  const normalized: Record<string, SessionMetadata> = {};
  const pinned: SessionMetadata[] = [];
  const unpinned: SessionMetadata[] = [];
  const archived: SessionMetadata[] = [];

  for (const session of Object.values(sessionsById)) {
    const isPinned = Boolean(session.pinned || localPins.has(session.sessionId));
    const entry: SessionMetadata = { ...session, pinned: isPinned };
    normalized[entry.sessionId] = entry;
    if (entry.archived || entry.state === 'archived') archived.push(entry);
    else if (isPinned) pinned.push(entry);
    else unpinned.push(entry);
  }

  pinned.sort(sortByUpdatedDesc);
  unpinned.sort(sortByUpdatedDesc);
  archived.sort(sortByUpdatedDesc);

  return {
    sessionsById: normalized,
    pinnedIds: pinned.map(item => item.sessionId),
    unpinnedIds: unpinned.map(item => item.sessionId),
    archivedIds: archived.map(item => item.sessionId),
  };
}

export function matchesSessionWorkspace(
  session: SessionMetadata,
  workspacePath: string | null,
  workspaceId: string | null,
): boolean {
  if (!workspacePath && !workspaceId) return true;
  if (workspaceId && session.workspaceId) {
    return session.workspaceId === workspaceId;
  }
  if (workspacePath && session.workspacePath) {
    return session.workspacePath.toLowerCase() === workspacePath.toLowerCase();
  }
  return true;
}
