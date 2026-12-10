import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import {
  daemonSdk,
  normalizeSessionLifecycleState,
  type SessionListPage,
  type CreateSessionRequest,
  type DaemonEventStream,
  type SessionLifecycleState,
  type SessionMetadata,
} from '@/daemon-sdk';
import { isInternalSession } from '../sessionVisibility';
import { domainEventBus } from '@/domains/events/domainEventBus';
import {
  defaultSessionId,
  matchesSessionWorkspace,
  parseSessionStateChangedPayload,
  readLocalPinnedSet,
  rebuildSessionBuckets,
  writeLocalPinnedSet,
} from './sessionCatalogHelpers';

export { matchesSessionWorkspace };

export interface SessionActivityBadge {
  workspaceId?: string;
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
  setSessionActivity: (sessionId: string, state: SessionLifecycleState, unreadDelta?: number, workspaceId?: string) => void;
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

// A scoped page is an activity snapshot, not a stream event. Keep events that
// arrived while this particular request was in flight (including terminal idle).
function mergePageActivity(
  page: SessionListPage, sessions: Record<string, SessionMetadata>, workspaceId: string | undefined,
  before: SessionCatalogStoreState['activityBySessionId'], current: SessionCatalogStoreState['activityBySessionId'],
  live: readonly SessionMetadata[] = [],
) {
  const next = { ...current };
  const states = new Map(live.map(s => [s.sessionId, s.state]));
  for (const row of page.activities ?? []) {
    const state = row.pendingApprovals > 0 ? 'waiting_approval' : row.pendingQuestions > 0 ? 'waiting_question'
      : normalizeSessionLifecycleState(row.execution);
    if (state) states.set(row.sessionId, state);
  }
  for (const row of page.sessions) {
    const id = row.sessionId;
    if (!sessions[id] || isInternalSession(sessions[id])) continue;
    const state = states.get(id);
    if (state && current[id] === before[id]) {
      next[id] = { workspaceId: row.workspaceId ?? workspaceId, state, unreadCount: current[id]?.unreadCount ?? 0 };
    }
    if (next[id]) sessions[id] = { ...sessions[id], state: next[id].state };
  }
  return next;
}

export const useSessionCatalogStore = create<SessionCatalogStoreState>()(
  subscribeWithSelector((set, get) => ({
    ...INITIAL_CATALOG_STATE,

    async loadSessions(options?: LoadSessionsOptions) {
      const requestId = ++loadSeq;
      const before = get().activityBySessionId;
      const workspaceId = options?.workspaceId ?? get().filterWorkspaceId ?? undefined;
      const workspacePath = options?.workspacePath ?? get().filterWorkspacePath ?? undefined;
      set({
        loading: true,
        error: null,
        ...(options?.workspacePath !== undefined ? { filterWorkspacePath: options.workspacePath } : {}),
        ...(options?.workspaceId !== undefined ? { filterWorkspaceId: options.workspaceId } : {}),
      });
      try {
        const [liveList, persistedPage] = await Promise.all([
          daemonSdk.sessions.list({ workspacePath, workspaceId: options?.workspaceId ?? get().filterWorkspaceId ?? undefined }, options?.signal).catch(() => [] as SessionMetadata[]),
          daemonSdk.sessions.listPersistedPage({ workspacePath, workspaceId: options?.workspaceId ?? get().filterWorkspaceId ?? undefined, limit: 60 }, options?.signal),
        ]);
        if (options?.signal?.aborted || requestId !== loadSeq) return;
        const nextMap: Record<string, SessionMetadata> = {};
        for (const item of persistedPage.sessions) {
          if (matchesSessionWorkspace(item, workspacePath ?? null, workspaceId ?? null)) nextMap[item.sessionId] = item;
        }
        const activityBySessionId = mergePageActivity(persistedPage, nextMap, workspaceId, before, get().activityBySessionId, liveList);
        const buckets = rebuildSessionBuckets(nextMap, readLocalPinnedSet());
        set(state => ({
          ...buckets,
          activityBySessionId,
          nextCursor: persistedPage.nextCursor ?? null,
          hasMore: persistedPage.hasMore,
          activeSessionId:
            state.activeSessionId && buckets.sessionsById[state.activeSessionId] && !isInternalSession(buckets.sessionsById[state.activeSessionId]!)
              ? state.activeSessionId
              : defaultSessionId(buckets),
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
      const seq = loadSeq;
      const page = await daemonSdk.sessions.listPersistedPage(
        {
          workspacePath: options?.workspacePath ?? state.filterWorkspacePath ?? undefined,
          workspaceId: state.filterWorkspaceId ?? undefined,
          cursor: state.nextCursor ?? undefined,
          limit: options?.limit ?? 40,
        },
        options?.signal,
      );
      if (options?.signal?.aborted || seq !== loadSeq) return;

      const merged: Record<string, SessionMetadata> = { ...get().sessionsById };
      if (page.catalogReset) { await get().loadSessions({ workspacePath: options?.workspacePath, signal: options?.signal }); return; }
      for (const item of page.sessions) {
        if (!matchesSessionWorkspace(item, state.filterWorkspacePath, state.filterWorkspaceId)) continue;
        merged[item.sessionId] = item;
      }
      const activityBySessionId = mergePageActivity(page, merged, state.filterWorkspaceId ?? undefined,
        state.activityBySessionId, get().activityBySessionId);
      const buckets = rebuildSessionBuckets(merged, readLocalPinnedSet());
      set({
        activityBySessionId,
        ...buckets,
        nextCursor: page.nextCursor ?? null,
        hasMore: Boolean(page.hasMore),
      });
    },

    async loadArchived(workspacePath?: string, signal?: AbortSignal) {
      const seq = loadSeq;
      const list = await daemonSdk.sessions.listArchived(
        { workspacePath: workspacePath ?? get().filterWorkspacePath ?? undefined, workspaceId: get().filterWorkspaceId ?? undefined },
        signal,
      );
      if (signal?.aborted || seq !== loadSeq) return;
      const merged: Record<string, SessionMetadata> = { ...get().sessionsById };
      for (const item of list) {
        if (!matchesSessionWorkspace(item, workspacePath ?? get().filterWorkspacePath, get().filterWorkspaceId)) continue;
        merged[item.sessionId] = { ...item, archived: true };
      }
      set(rebuildSessionBuckets(merged, readLocalPinnedSet()));
    },

    async createSession(request: CreateSessionRequest) {
      const before = get();
      const result = await daemonSdk.sessions.create(request);
      const now = Date.now();
      const created: SessionMetadata = { sessionId: result.sessionId, title: result.sessionName, mode: result.agentType,
        workspacePath: result.workspacePath ?? request.workspacePath, workspaceId: result.workspaceId ?? request.workspaceId,
        modelId: result.modelId, turnCount: 0, createdAt: now, updatedAt: now, state: 'idle' };
      if (isInternalSession(created) || !matchesSessionWorkspace(created, request.workspacePath ?? null, request.workspaceId ?? null)) {
        throw new Error('创建回执缺少有效的会话或与请求工作区不符。');
      }
      const after = get();
      if (before.filterWorkspaceId !== after.filterWorkspaceId || before.filterWorkspacePath !== after.filterWorkspacePath ||
          !matchesSessionWorkspace(created, after.filterWorkspacePath, after.filterWorkspaceId)) return created;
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
      if (sessionId && isInternalSession(target ?? { sessionId })) return;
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
            ? defaultSessionId(buckets)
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
            ? defaultSessionId(buckets)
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
      const savedTitle = await daemonSdk.sessions.updateTitle(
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
            [sessionId]: { ...target, title: savedTitle, updatedAt: Date.now() },
          },
        };
      });
    },

    setWorkspaceFilter(workspacePath: string | null, workspaceId: string | null = null) {
      if (get().filterWorkspacePath !== workspacePath || get().filterWorkspaceId !== workspaceId) loadSeq++;
      set(state => {
        const current = state.activeSessionId ? state.sessionsById[state.activeSessionId] : null;
        if (current && !isInternalSession(current) && matchesSessionWorkspace(current, workspacePath, workspaceId)) {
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

    setSessionActivity(sessionId: string, nextState: SessionLifecycleState, unreadDelta = 0, workspaceId?: string) {
      set(state => {
        const current = state.activityBySessionId[sessionId];
        const isFocused = state.activeSessionId === sessionId;
        const nextUnread = isFocused
          ? 0
          : Math.max(0, (current?.unreadCount ?? 0) + unreadDelta);
        return {
          activityBySessionId: {
            ...state.activityBySessionId,
            [sessionId]: { state: nextState, unreadCount: nextUnread,
              workspaceId: workspaceId ?? state.sessionsById[sessionId]?.workspaceId ?? current?.workspaceId },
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
    store.setSessionActivity(parsed.sessionId, parsed.state, 0, parsed.workspaceId);
    const existing = store.sessionsById[parsed.sessionId];
    if (existing && existing.state !== parsed.state) {
      store.upsertSession({ ...existing, state: parsed.state, updatedAt: Date.now() });
    }
  });
  let historyRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const refreshCatalog = () => {
    if (historyRefreshTimer !== null) return;
    historyRefreshTimer = setTimeout(() => {
      historyRefreshTimer = null;
      const s = useSessionCatalogStore.getState();
      if (!s.filterWorkspaceId && !s.filterWorkspacePath) return;
      void s.loadSessions({ workspacePath: s.filterWorkspacePath ?? undefined, workspaceId: s.filterWorkspaceId ?? undefined }).catch(() => undefined);
    }, 120);
  };
  const invalidateActivity = (sessionId?: string) => {
    // A missed terminal event must not keep a background assistant "running"
    // after reconnect. Only re-read the current catalog, not every transcript.
    loadSeq++;
    useSessionCatalogStore.setState(state => {
      const activityBySessionId = { ...state.activityBySessionId };
      const sessionsById = { ...state.sessionsById };
      for (const id of sessionId ? [sessionId] : Object.keys(activityBySessionId)) delete activityBySessionId[id];
      for (const id of sessionId ? [sessionId] : Object.keys(sessionsById)) {
        const row = sessionsById[id];
        if (row?.state && row.state !== 'archived') sessionsById[id] = { ...row, state: undefined };
      }
      return { activityBySessionId, sessionsById, loading: false };
    });
  };
  let previous = events.getConnectionState();
  const offConnection = events.onStateChange(state => {
    if (state !== 'ready' && previous === 'ready') invalidateActivity();
    if (state === 'ready' && previous !== state) refreshCatalog();
    previous = state;
  });
  const offLagged = events.onLagged(({ sessionId }) => { invalidateActivity(sessionId); refreshCatalog(); });
  const unsubHistoryChanged = events.listen('agentic://session-history-changed', refreshCatalog);
  return () => {
    if (historyRefreshTimer !== null) clearTimeout(historyRefreshTimer);
    historyRefreshTimer = null;
    offConnection(); offLagged(); unsubHistoryChanged(); unsubStateChanged(); unsubWorkspace();
  };
}
