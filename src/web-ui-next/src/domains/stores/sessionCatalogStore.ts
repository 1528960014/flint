import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import {
  daemonSdk,
  type CreateSessionRequest,
  type DaemonEventStream,
  type SessionLifecycleState,
  type SessionMetadata,
} from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import {
  matchesSessionWorkspace,
  parseSessionStateChangedPayload,
  readLocalPinnedSet,
  rebuildSessionBuckets,
  writeLocalPinnedSet,
} from './sessionCatalogHelpers';

export { matchesSessionWorkspace };

export interface SessionActivityBadge {
  state: SessionLifecycleState;
  unreadCount: number;
}

export interface LoadSessionsOptions {
  workspacePath?: string;
  workspaceId?: string;
  signal?: AbortSignal;
}

export interface SessionCatalogStoreState {
  sessionsById: Record<string, SessionMetadata>;
  pinnedIds: string[];
  unpinnedIds: string[];
  archivedIds: string[];
  activeSessionId: string | null;
  filterWorkspacePath: string | null;
  filterWorkspaceId: string | null;
  nextCursor: string | null;
  hasMore: boolean;
  activityBySessionId: Record<string, SessionActivityBadge>;
  loading: boolean;
  error: string | null;
  loadSessions: (options?: LoadSessionsOptions) => Promise<void>;
  loadMorePersisted: (options?: { workspacePath?: string; limit?: number; signal?: AbortSignal }) => Promise<void>;
  loadArchived: (workspacePath?: string, signal?: AbortSignal) => Promise<void>;
  createSession: (request: CreateSessionRequest) => Promise<SessionMetadata>;
  selectSession: (sessionId: string | null) => void;
  togglePinSession: (sessionId: string) => void;
  archiveSession: (sessionId: string) => Promise<void>;
  unarchiveSession: (sessionId: string) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  setWorkspaceFilter: (workspacePath: string | null, workspaceId?: string | null) => void;
  setSessionActivity: (sessionId: string, state: SessionLifecycleState, unreadDelta?: number) => void;
  upsertSession: (session: SessionMetadata) => void;
  reset: () => void;
}

let loadSeq = 0;

const INITIAL_CATALOG_STATE = {
  sessionsById: {} as Record<string, SessionMetadata>,
  pinnedIds: [] as string[],
  unpinnedIds: [] as string[],
  archivedIds: [] as string[],
  activeSessionId: null as string | null,
  filterWorkspacePath: null as string | null,
  filterWorkspaceId: null as string | null,
  nextCursor: null as string | null,
  hasMore: false,
  activityBySessionId: {} as Record<string, SessionActivityBadge>,
  loading: false,
  error: null as string | null,
};

function resolveScopeForSession(
  state: SessionCatalogStoreState,
  sessionId: string,
): { workspacePath?: string; workspaceId?: string } {
  const target = state.sessionsById[sessionId];
  return {
    workspacePath: target?.workspacePath ?? state.filterWorkspacePath ?? undefined,
    workspaceId: target?.workspaceId ?? state.filterWorkspaceId ?? undefined,
  };
}

export const useSessionCatalogStore = create<SessionCatalogStoreState>()(
  subscribeWithSelector((set, get) => ({
    ...INITIAL_CATALOG_STATE,

    async loadSessions(options?: LoadSessionsOptions) {
      const requestId = ++loadSeq;
      const workspacePath = options?.workspacePath ?? get().filterWorkspacePath ?? undefined;
      set({
        loading: true,
        error: null,
        ...(options?.workspacePath !== undefined ? { filterWorkspacePath: options.workspacePath } : {}),
        ...(options?.workspaceId !== undefined ? { filterWorkspaceId: options.workspaceId } : {}),
      });
      try {
        const [liveList, persistedPage] = await Promise.all([
          daemonSdk.sessions.list(workspacePath, options?.signal).catch(() => [] as SessionMetadata[]),
          workspacePath
            ? daemonSdk.sessions
                .listPersistedPage({ workspacePath, limit: 60 }, options?.signal)
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        if (options?.signal?.aborted || requestId !== loadSeq) return;
        const nextMap: Record<string, SessionMetadata> = {};
        for (const item of persistedPage?.sessions ?? []) nextMap[item.sessionId] = item;
        for (const item of liveList) nextMap[item.sessionId] = item;
        const buckets = rebuildSessionBuckets(nextMap, readLocalPinnedSet());
        set(state => ({
          ...buckets,
          nextCursor: persistedPage?.nextCursor ?? state.nextCursor,
          hasMore: persistedPage ? Boolean(persistedPage.hasMore) : state.hasMore,
          activeSessionId:
            state.activeSessionId && buckets.sessionsById[state.activeSessionId]
              ? state.activeSessionId
              : (buckets.pinnedIds[0] ?? buckets.unpinnedIds[0] ?? null),
          loading: false,
          error: null,
        }));
      } catch (error) {
        if (options?.signal?.aborted || requestId !== loadSeq) return;
        set({ loading: false, error: error instanceof Error ? error.message : String(error) });
      }
    },

    async loadMorePersisted(options) {
      const state = get();
      const page = await daemonSdk.sessions.listPersistedPage(
        {
          workspacePath: options?.workspacePath ?? state.filterWorkspacePath ?? undefined,
          cursor: state.nextCursor ?? undefined,
          limit: options?.limit ?? 40,
        },
        options?.signal,
      );
      if (options?.signal?.aborted) return;

      const merged: Record<string, SessionMetadata> = { ...get().sessionsById };
      for (const item of page.sessions) {
        merged[item.sessionId] = item;
      }
      const buckets = rebuildSessionBuckets(merged, readLocalPinnedSet());
      set({
        ...buckets,
        nextCursor: page.nextCursor ?? null,
        hasMore: Boolean(page.hasMore),
      });
    },

    async loadArchived(workspacePath?: string, signal?: AbortSignal) {
      const list = await daemonSdk.sessions.listArchived(
        workspacePath ?? get().filterWorkspacePath ?? undefined,
        signal,
      );
      if (signal?.aborted) return;
      const merged: Record<string, SessionMetadata> = { ...get().sessionsById };
      for (const item of list) {
        merged[item.sessionId] = { ...item, archived: true };
      }
      set(rebuildSessionBuckets(merged, readLocalPinnedSet()));
    },

    async createSession(request: CreateSessionRequest) {
      const created = await daemonSdk.sessions.create(request);
      set(state => {
        const merged = { ...state.sessionsById, [created.sessionId]: created };
        const buckets = rebuildSessionBuckets(merged, new Set(state.pinnedIds));
        return {
          ...buckets,
          activeSessionId: created.sessionId,
          error: null,
        };
      });
      domainEventBus.emit('session:created', {
        sessionId: created.sessionId,
        workspaceId: created.workspaceId,
      });
      domainEventBus.emit('session:selected', {
        sessionId: created.sessionId,
        workspaceId: created.workspaceId,
      });
      return created;
    },

    selectSession(sessionId: string | null) {
      const target = sessionId ? get().sessionsById[sessionId] : undefined;
      set(state => {
        const nextActivity = { ...state.activityBySessionId };
        if (sessionId && nextActivity[sessionId]) {
          nextActivity[sessionId] = { ...nextActivity[sessionId], unreadCount: 0 };
        }
        return {
          activeSessionId: sessionId,
          activityBySessionId: nextActivity,
        };
      });
      if (sessionId) {
        domainEventBus.emit('session:selected', {
          sessionId,
          workspaceId: target?.workspaceId ?? get().filterWorkspaceId ?? undefined,
        });
      }
    },

    togglePinSession(sessionId: string) {
      const state = get();
      const target = state.sessionsById[sessionId];
      if (!target) return;

      const nextPinned = !target.pinned;
      const localPins = new Set(state.pinnedIds);
      if (nextPinned) localPins.add(sessionId);
      else localPins.delete(sessionId);

      const merged = {
        ...state.sessionsById,
        [sessionId]: { ...target, pinned: nextPinned },
      };
      const buckets = rebuildSessionBuckets(merged, localPins);
      writeLocalPinnedSet(buckets.pinnedIds);
      set(buckets);
    },

    async archiveSession(sessionId: string) {
      await daemonSdk.sessions.archive(sessionId, resolveScopeForSession(get(), sessionId));
      set(state => {
        const target = state.sessionsById[sessionId];
        if (!target) return state;
        const localPins = new Set(state.pinnedIds);
        localPins.delete(sessionId);
        const merged = {
          ...state.sessionsById,
          [sessionId]: { ...target, archived: true, pinned: false },
        };
        const buckets = rebuildSessionBuckets(merged, localPins);
        writeLocalPinnedSet(buckets.pinnedIds);
        const nextActive =
          state.activeSessionId === sessionId
            ? (buckets.pinnedIds[0] ?? buckets.unpinnedIds[0] ?? null)
            : state.activeSessionId;
        return { ...buckets, activeSessionId: nextActive };
      });
    },

    async unarchiveSession(sessionId: string) {
      await daemonSdk.sessions.unarchive(sessionId, resolveScopeForSession(get(), sessionId));
      set(state => {
        const target = state.sessionsById[sessionId];
        if (!target) return state;
        const merged = {
          ...state.sessionsById,
          [sessionId]: { ...target, archived: false, state: 'idle' as const },
        };
        return rebuildSessionBuckets(merged, new Set(state.pinnedIds));
      });
    },

    async deleteSession(sessionId: string) {
      await daemonSdk.sessions.delete(sessionId, resolveScopeForSession(get(), sessionId));
      set(state => {
        const nextMap = { ...state.sessionsById };
        delete nextMap[sessionId];
        const localPins = new Set(state.pinnedIds);
        localPins.delete(sessionId);
        const buckets = rebuildSessionBuckets(nextMap, localPins);
        writeLocalPinnedSet(buckets.pinnedIds);
        const nextActivity = { ...state.activityBySessionId };
        delete nextActivity[sessionId];
        const nextActive =
          state.activeSessionId === sessionId
            ? (buckets.pinnedIds[0] ?? buckets.unpinnedIds[0] ?? null)
            : state.activeSessionId;
        return {
          ...buckets,
          activeSessionId: nextActive,
          activityBySessionId: nextActivity,
        };
      });
      domainEventBus.emit('session:deleted', { sessionId });
    },

    async renameSession(sessionId: string, title: string) {
      const trimmed = title.trim();
      if (!trimmed) return;
      await daemonSdk.sessions.updateTitle(
        sessionId,
        trimmed,
        resolveScopeForSession(get(), sessionId),
      );
      set(state => {
        const target = state.sessionsById[sessionId];
        if (!target) return state;
        return {
          sessionsById: {
            ...state.sessionsById,
            [sessionId]: { ...target, title: trimmed, updatedAt: Date.now() },
          },
        };
      });
    },

    setWorkspaceFilter(workspacePath: string | null, workspaceId: string | null = null) {
      set(state => {
        const current = state.activeSessionId ? state.sessionsById[state.activeSessionId] : null;
        if (current && matchesSessionWorkspace(current, workspacePath, workspaceId)) {
          return { filterWorkspacePath: workspacePath, filterWorkspaceId: workspaceId };
        }
        const candidates = [...state.pinnedIds, ...state.unpinnedIds];
        const nextActive =
          candidates.find(id => {
            const s = state.sessionsById[id];
            return Boolean(s && matchesSessionWorkspace(s, workspacePath, workspaceId));
          }) ?? null;
        return {
          filterWorkspacePath: workspacePath,
          filterWorkspaceId: workspaceId,
          activeSessionId: nextActive,
        };
      });
    },

    setSessionActivity(sessionId: string, nextState: SessionLifecycleState, unreadDelta = 0) {
      set(state => {
        const current = state.activityBySessionId[sessionId];
        const isFocused = state.activeSessionId === sessionId;
        const nextUnread = isFocused
          ? 0
          : Math.max(0, (current?.unreadCount ?? 0) + unreadDelta);
        return {
          activityBySessionId: {
            ...state.activityBySessionId,
            [sessionId]: { state: nextState, unreadCount: nextUnread },
          },
        };
      });
    },

    upsertSession(session: SessionMetadata) {
      set(state => {
        const merged = { ...state.sessionsById, [session.sessionId]: session };
        return rebuildSessionBuckets(merged, new Set(state.pinnedIds));
      });
    },

    reset() {
      loadSeq += 1;
      set({ ...INITIAL_CATALOG_STATE });
    },
  })),
);

export function attachSessionCatalogEventBridge(
  events: DaemonEventStream = daemonSdk.events,
): () => void {
  const unsubWorkspace = domainEventBus.on('workspace:activated', payload => {
    useSessionCatalogStore.getState().setWorkspaceFilter(payload.rootPath, payload.workspaceId);
  });
  const unsubStateChanged = events.listen<Record<string, unknown>>('agentic://session-state-changed', payload => {
    const parsed = parseSessionStateChangedPayload(payload);
    if (!parsed) return;
    const store = useSessionCatalogStore.getState();
    store.setSessionActivity(parsed.sessionId, parsed.state);
    const existing = store.sessionsById[parsed.sessionId];
    if (existing && existing.state !== parsed.state) {
      store.upsertSession({ ...existing, state: parsed.state, updatedAt: Date.now() });
    }
  });
  let historyRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const unsubHistoryChanged = events.listen<Record<string, unknown>>('agentic://session-history-changed', () => {
    if (historyRefreshTimer !== null) return;
    historyRefreshTimer = setTimeout(() => {
      historyRefreshTimer = null;
      const s = useSessionCatalogStore.getState();
      void s.loadSessions({ workspacePath: s.filterWorkspacePath ?? undefined, workspaceId: s.filterWorkspaceId ?? undefined }).catch(() => undefined);
    }, 120);
  });
  return () => {
    if (historyRefreshTimer !== null) clearTimeout(historyRefreshTimer);
    historyRefreshTimer = null;
    unsubHistoryChanged(); unsubStateChanged(); unsubWorkspace();
  };
}
