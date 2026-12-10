import {
  normalizeSessionLifecycleState,
  type SessionLifecycleState,
  type SessionMetadata,
} from '@/daemon-sdk';

import { isEmptyNewSession, isInternalSession } from '../sessionVisibility';

export function parseSessionStateChangedPayload(
  payload: Record<string, unknown> | undefined,
): { sessionId: string; state: SessionLifecycleState; workspaceId?: string } | null {
  if (!payload) return null;
  const sessionId =
    typeof payload.sessionId === 'string'
      ? payload.sessionId
      : typeof payload.session_id === 'string'
        ? payload.session_id
        : '';
  const state = normalizeSessionLifecycleState(payload.newState ?? payload.state);
  const workspace = payload.workspaceId ?? payload.workspace_id;
  return sessionId && state ? { sessionId, state, workspaceId: typeof workspace === 'string' ? workspace : undefined } : null;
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
    if (isInternalSession(entry)) continue;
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

/** Prefer a real conversation on startup; keep the newest blank when it is all there is. */
export function defaultSessionId(buckets: ReturnType<typeof rebuildSessionBuckets>): string | null {
  return buckets.pinnedIds[0] ?? buckets.unpinnedIds.find(id => !isEmptyNewSession(buckets.sessionsById[id]!))
    ?? buckets.unpinnedIds[0] ?? null;
}

export function matchesSessionWorkspace(
  session: SessionMetadata,
  workspacePath: string | null,
  workspaceId: string | null,
): boolean {
  if (!workspacePath && !workspaceId) return true;
  const ids = Boolean(workspaceId && session.workspaceId);
  const paths = Boolean(workspacePath && session.workspacePath);
  const key = (path: string) => /^[a-z]:[\\/]/i.test(path)
    ? path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    : path.replace(/\/+$/, '');
  return (ids || paths) && (!ids || session.workspaceId === workspaceId) &&
    (!paths || key(session.workspacePath!) === key(workspacePath!));
}
