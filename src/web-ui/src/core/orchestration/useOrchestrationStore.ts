/**
 * useOrchestrationStore — the single Zustand store for M8 persistent live
 * items, background workers, and the never-blocking prompt queue.
 *
 * The right-side Items inspector, the sidebar Task Board, the composer queue
 * strip, and the bottom worker bar all read this one store, so every surface
 * stays synchronized. Updates arrive three ways:
 *  1. optimistic local mutation (create/comment/answer/close/enqueue),
 *  2. explicit `refresh*()` pulls (browser preview / tests),
 *  3. backend `flint://*` push events via `connectEvents()`.
 */

import { useSyncExternalStore } from 'react';
import { createStore, useStore, type StateCreator, type StoreApi } from 'zustand';
import { getActiveSurfaceId, getActiveSurfaceScope, isSurfaceChangedError, onSurfaceActivated, type DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import type { ImageContextData } from '@/infrastructure/api/service-api/ImageContextTypes';
import { createLogger } from '@/shared/utils/logger';
import type { DelegationRecord, WorkerRunRecord, WorkerRunStatus } from '@/core/super-agent/types';
import { orchestrationApi } from './orchestrationApi';
import {
  enqueuePendingComment,
  reconcilePendingCommentsWithEvents,
  setPendingCommentEventSink,
} from './flint-item-pending-comments';
import type {
  BackgroundWorkerRow,
  BackgroundWorkerRowStatus,
  FlintBackgroundJob,
  FlintBackgroundJobDetail,
  FlintBackgroundWorker,
  FlintItem,
  FlintItemCommentImage,
  FlintItemEvent,
  FlintItemEventsPage,
  FlintItemFilter,
  FlintItemStatus,
  PromptDeliveryMode,
  QueuedPromptMessage,
} from './types';
import { isFlintItemOpen, flintItemNeedsYou } from './types';

const log = createLogger('useOrchestrationStore');

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

export interface OrchestrationStoreState {
  items: FlintItem[];
  /** Chronological event log per item id. */
  eventsByItem: Record<string, FlintItemEvent[]>;
  /** Resume cursor per item id: present when the host still has earlier events. */
  hasEarlierEventsByItem: Record<string, string>;
  workers: FlintBackgroundWorker[];
  /** Detached host-managed background jobs (session-scoped, never blocking chat). */
  bgJobs: FlintBackgroundJob[];
  bgJobsLoaded: boolean;
  /** Pending + in-flight prompts keyed by session id. */
  queueBySession: Record<string, QueuedPromptMessage[]>;
  /** Owner's default delivery mode while a turn is running. */
  deliveryModeBySession: Record<string, PromptDeliveryMode>;
  itemsFilter: FlintItemFilter;
  selectedItemId: string | null;
  itemsLoaded: boolean;
  workersLoaded: boolean;
  /** Set when the last items/workers pull failed; cleared by a successful pull. */
  itemsLoadError: string | null;
  workersLoadError: string | null;
  /** Local read cursor per item; the newest event the human has actually seen. */
  seenEventIds: Record<string, string>;

  loadItems: () => Promise<void>;
  loadWorkers: () => Promise<void>;
  loadBgJobs: (sessionId?: string) => Promise<void>;
  loadQueue: (sessionId: string) => Promise<void>;
  selectItem: (itemId: string | null) => void;
  setItemsFilter: (filter: FlintItemFilter) => void;
  markSeen: (itemId: string, eventId: string) => void;

  createItem: (input: { title: string; description?: string; doneMeans?: string; workspacePath?: string | null }) => Promise<FlintItem>;
  updateItemStatus: (itemId: string, status: FlintItemStatus, waitingNote?: string | null) => Promise<void>;
  commentItem: (itemId: string, body: string, author?: FlintItemEvent['author'], options?: {
    questionId?: string;
    images?: FlintItemCommentImage[];
  }) => Promise<void>;
  answerItemQuestion: (itemId: string, questionId: string, optionLabel: string) => Promise<void>;
  closeItem: (itemId: string, outcome: 'done' | 'cancelled') => Promise<void>;
  /** Full (re)load of one item's newest events page; resets the earlier cursor. */
  loadItemEvents: (itemId: string) => Promise<void>;
  /** Fetch the earlier page when the host still has older events. */
  loadEarlierItemEvents: (itemId: string) => Promise<void>;
  /** Direct paged read for callers building their own resume loops. */
  itemEvents: (itemId: string, request?: { before?: string; limit?: number }) => Promise<FlintItemEventsPage>;

  enqueueOrSteer: (sessionId: string, content: string, imageContexts?: ImageContextData[], composerDraft?: QueuedPromptMessage['composerDraft']) => Promise<void>;
  setQueueMessageMode: (sessionId: string, messageId: string, mode: PromptDeliveryMode) => Promise<void>;
  /** Stop the active turn and dispatch this queued message next. */
  preemptQueueMessage: (sessionId: string, messageId: string) => Promise<void>;
  cancelQueueMessage: (sessionId: string, messageId: string) => Promise<boolean>;
  setDeliveryMode: (sessionId: string, mode: PromptDeliveryMode) => void;

  steerWorker: (workerId: string, content: string) => Promise<boolean>;
  stopWorker: (workerId: string) => Promise<boolean>;
  dispatchWorker: (input: { title: string; itemId?: string | null; worktreePath?: string | null; branch?: string | null; engine?: string | null }) => Promise<void>;

  cancelBgJob: (jobId: string) => Promise<FlintBackgroundJob | null>;
  dismissBgJob: (jobId: string) => Promise<FlintBackgroundJob | null>;
  readBgJobLog: (jobId: string, tailLines?: number) => Promise<FlintBackgroundJobDetail | null>;

  applyItemUpsert: (item: FlintItem) => void;
  applyWorkerUpsert: (worker: FlintBackgroundWorker) => void;
  applyBgJobUpsert: (job: FlintBackgroundJob) => void;
  applyQueueSnapshot: (sessionId: string, messages: QueuedPromptMessage[]) => void;
  connectEvents: () => () => void;
}

function sortItems(items: FlintItem[]): FlintItem[] {
  return [...items].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) || right.number - left.number);
}

function sortEvents(events: FlintItemEvent[]): FlintItemEvent[] {
  return [...events].sort((left, right) => left.seq - right.seq);
}

function mergeEvents(existing: FlintItemEvent[], incoming: FlintItemEvent[]): FlintItemEvent[] {
  const events = new Map(existing.map(event => [event.id, event]));
  for (const event of incoming) events.set(event.id, event);
  return sortEvents([...events.values()]);
}

function normalizeQueuedPromptMessage(message: QueuedPromptMessage): QueuedPromptMessage {
  const rawDraft = message.composerDraft as unknown;
  if (rawDraft === undefined) return message;
  if (!rawDraft || typeof rawDraft !== 'object' || Array.isArray(rawDraft)) {
    return { ...message, composerDraft: undefined };
  }
  const draft = rawDraft as Record<string, unknown>;
  const value = typeof draft.value === 'string' ? draft.value : message.content;
  const contexts = Array.isArray(draft.contexts) ? draft.contexts : [];
  const pendingLargePastes = draft.pendingLargePastes
    && typeof draft.pendingLargePastes === 'object'
    && !Array.isArray(draft.pendingLargePastes)
    ? draft.pendingLargePastes as Record<string, string>
    : {};
  if (
    draft.value === value
    && Array.isArray(draft.contexts)
    && draft.pendingLargePastes === pendingLargePastes
  ) {
    return message;
  }
  return {
    ...message,
    composerDraft: {
      value,
      contexts,
      pendingLargePastes,
    },
  };
}

/** Keep the host's order: steer inserts at the front, queue appends at the back. */
function activeQueue(messages: QueuedPromptMessage[]): QueuedPromptMessage[] {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((message): message is QueuedPromptMessage =>
      Boolean(message) && (message.status === 'pending' || message.status === 'injected'))
    .map(normalizeQueuedPromptMessage);
}

function upsertById<T extends { id: string }>(rows: T[], row: T): T[] {
  const index = rows.findIndex(candidate => candidate.id === row.id);
  if (index === -1) return [...rows, row];
  const next = [...rows];
  next[index] = row;
  return next;
}

function reconcileLiveWorker(current: FlintBackgroundWorker | undefined, incoming: FlintBackgroundWorker): FlintBackgroundWorker {
  if (current && ((!isActiveWorkerStatus(current.status) && isActiveWorkerStatus(incoming.status))
    || Date.parse(current.updatedAt) > Date.parse(incoming.updatedAt))) {
    return current;
  }
  return incoming;
}

function omitKey(record: Record<string, string>, key: string): Record<string, string> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

const SEEN_MARKS_PREFIX = 'flint.items.seen.v1.';

function seenMarksKey(surfaceId: DeviceSurfaceId): string {
  return `${SEEN_MARKS_PREFIX}${surfaceId}`;
}

function readSeenMarks(surfaceId: DeviceSurfaceId): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(seenMarksKey(surfaceId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const marks: Record<string, string> = {};
    for (const [itemId, eventId] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof eventId === 'string' && eventId) marks[itemId] = eventId;
    }
    return marks;
  } catch {
    // A corrupt read cursor only costs one unseen dot; never drop item data.
    return {};
  }
}

function writeSeenMarks(surfaceId: DeviceSurfaceId, marks: Record<string, string>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(seenMarksKey(surfaceId), JSON.stringify(marks));
  } catch (error) {
    log.warn('Failed to persist item read cursors', error);
  }
}

function createItemRequestId(): string {
  const cryptoApi = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoApi && 'randomUUID' in cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return `item-answer-${cryptoApi.randomUUID()}`;
  }
  return `item-answer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const answerInFlight = new Map<string, Promise<void>>();

const bgJobListeners = new Set<(surfaceId: DeviceSurfaceId) => void>();

function createOrchestrationStore(surfaceId: DeviceSurfaceId) {
  const itemEventsLoadSeq = new Map<string, number>();
  const store = createStore<OrchestrationStoreState>(initialState(surfaceId, itemEventsLoadSeq));
  let previousBgJobs = store.getState().bgJobs;
  store.subscribe(state => {
    if (state.bgJobs === previousBgJobs) return;
    previousBgJobs = state.bgJobs;
    for (const listener of bgJobListeners) listener(surfaceId);
  });
  return store;
}

const initialState = (surfaceId: DeviceSurfaceId, itemEventsLoadSeq: Map<string, number>): StateCreator<OrchestrationStoreState> => (set, get) => ({
  items: [],
  eventsByItem: {},
  hasEarlierEventsByItem: {},
  workers: [],
  bgJobs: [],
  bgJobsLoaded: false,
  queueBySession: {},
  deliveryModeBySession: {},
  itemsFilter: 'open',
  selectedItemId: null,
  itemsLoaded: false,
  workersLoaded: false,
  itemsLoadError: null,
  workersLoadError: null,
  seenEventIds: readSeenMarks(surfaceId),

  loadItems: async () => {
    try {
      const items = await orchestrationApi.itemList();
      set(state => ({
        items: sortItems(items),
        itemsLoaded: true,
        itemsLoadError: null,
        eventsByItem: state.eventsByItem,
      }));
    } catch (error) {
      log.warn('Failed to load items', error);
      set({ itemsLoadError: errorMessage(error) });
    }
  },

  loadWorkers: async () => {
    const scope = getActiveSurfaceScope();
    if (scope.surfaceId !== surfaceId) return;
    const previous = get().workers;
    try {
      const workers = await orchestrationApi.workerList();
      if (!scope.isCurrent()) return;
      set(state => {
        if (state.workers === previous && !previous.length) {
          return { workers, workersLoaded: true, workersLoadError: null };
        }
        const current = new Map(state.workers.map(worker => [worker.id, worker]));
        const loaded = workers.map(worker => {
          const reconciled = reconcileLiveWorker(current.get(worker.id), worker);
          current.delete(worker.id);
          return reconciled;
        });
        const previousRows = new Set(previous);
        // Keep pushes that arrived after this snapshot request started.
        for (const worker of current.values()) {
          if (!previousRows.has(worker)) loaded.push(worker);
        }
        return { workers: loaded, workersLoaded: true, workersLoadError: null };
      });
    } catch (error) {
      if (!scope.isCurrent() || isSurfaceChangedError(error)) return;
      log.warn('Failed to load background workers', error);
      set({ workersLoadError: errorMessage(error) });
    }
  },

  loadQueue: async (sessionId) => {
    const messages = await orchestrationApi.turnQueueList(sessionId);
    set(state => ({
      queueBySession: { ...state.queueBySession, [sessionId]: activeQueue(messages) },
    }));
  },

  selectItem: (itemId) => {
    set({ selectedItemId: itemId });
  },

  setItemsFilter: (filter) => {
    set({ itemsFilter: filter });
  },

  markSeen: (itemId, eventId) => {
    const nextEventId = eventId.trim();
    if (!nextEventId || get().seenEventIds[itemId] === nextEventId) return;
    const seenEventIds = { ...get().seenEventIds, [itemId]: nextEventId };
    set({ seenEventIds });
    writeSeenMarks(surfaceId, seenEventIds);
  },

  createItem: async (input) => {
    const scope = getActiveSurfaceScope();
    const item = await orchestrationApi.itemCreate(input);
    set(state => ({ items: sortItems(upsertById(state.items, item)) }));
    scope.assertCurrent('read new Flint item activity');
    await get().loadItemEvents(item.id);
    return item;
  },

  updateItemStatus: async (itemId, status, waitingNote) => {
    const previous = get().items.find(item => item.id === itemId);
    // Optimistic: the inspector must react on the click, not on the IPC round trip.
    if (previous) {
      set(state => ({
        items: sortItems(upsertById(state.items, {
          ...previous,
          status,
          waitingNote: waitingNote !== undefined ? waitingNote : previous.waitingNote,
          version: previous.version + 1,
          updatedAt: new Date().toISOString(),
        })),
      }));
    }
    const updated = await orchestrationApi.itemUpdate({ itemId, status, waitingNote });
    if (updated) get().applyItemUpsert(updated);
  },

  commentItem: async (itemId, body, _author = 'owner', options) => {
    // Optimistic FIFO: the comment renders immediately in the detail pane and
    // reconciles when the committed event arrives. Refusals return text home.
    enqueuePendingComment({
      itemId,
      body,
      ...(options?.questionId !== undefined ? { questionId: options.questionId } : {}),
      ...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
    });
  },

  answerItemQuestion: (itemId, questionId, optionLabel) => {
    const flightKey = `${surfaceId}\u0000${itemId}\u0000${questionId}\u0000${optionLabel}`;
    const inFlight = answerInFlight.get(flightKey);
    if (inFlight) return inFlight;

    const answer = (async () => {
      const scope = getActiveSurfaceScope();
      const event = await orchestrationApi.itemComment({
        itemId,
        questionId,
        body: optionLabel,
        requestId: createItemRequestId(),
      });
      if (!event) return;
      scope.assertCurrent('read answered Flint item');
      const [item] = await Promise.all([orchestrationApi.itemGet(itemId), get().loadItemEvents(itemId)]);
      if (item) get().applyItemUpsert(item);
    })().finally(() => answerInFlight.delete(flightKey));
    answerInFlight.set(flightKey, answer);
    return answer;
  },

  closeItem: async (itemId, outcome) => {
    const scope = getActiveSurfaceScope();
    const closed = await orchestrationApi.itemClose({ itemId, outcome });
    scope.assertCurrent('read closed Flint item activity');
    if (closed) get().applyItemUpsert(closed);
    await get().loadItemEvents(itemId);
  },

  loadItemEvents: async (itemId) => {
    const loadSeq = (itemEventsLoadSeq.get(itemId) ?? 0) + 1;
    itemEventsLoadSeq.set(itemId, loadSeq);
    const page = await orchestrationApi.itemEvents(itemId);
    if (loadSeq !== itemEventsLoadSeq.get(itemId)) return;
    set(state => {
      const existing = state.eventsByItem[itemId] ?? [];
      const earlier = state.hasEarlierEventsByItem[itemId];
      const nextCursor = existing.length > 0 && existing[0].seq <= (page.events[0]?.seq ?? Infinity)
        ? earlier
        : page.nextCursor;
      return {
        eventsByItem: { ...state.eventsByItem, [itemId]: mergeEvents(existing, page.events) },
        hasEarlierEventsByItem: nextCursor
          ? { ...state.hasEarlierEventsByItem, [itemId]: nextCursor }
          : omitKey(state.hasEarlierEventsByItem, itemId),
      };
    });
    reconcilePendingCommentsWithEvents(itemId, page.events, surfaceId);
  },

  loadEarlierItemEvents: async (itemId) => {
    const cursor = get().hasEarlierEventsByItem[itemId];
    if (cursor === undefined) return;
    const page = await orchestrationApi.itemEvents({ itemId, before: cursor, limit: 50 });
    if (get().hasEarlierEventsByItem[itemId] !== cursor) return;
    const merged = mergeEvents(get().eventsByItem[itemId] ?? [], page.events);
    set(state => ({
      eventsByItem: { ...state.eventsByItem, [itemId]: merged },
      hasEarlierEventsByItem: page.nextCursor
        ? { ...state.hasEarlierEventsByItem, [itemId]: page.nextCursor }
        : omitKey(state.hasEarlierEventsByItem, itemId),
    }));
    reconcilePendingCommentsWithEvents(itemId, page.events, surfaceId);
  },

  itemEvents: (itemId, request) => orchestrationApi.itemEvents({ itemId, ...request }),

  enqueueOrSteer: async (sessionId, content, imageContexts, composerDraft) => {
    const mode = get().deliveryModeBySession[sessionId] ?? 'queue';
    const message = await orchestrationApi.turnEnqueueOrSteer({ sessionId, content, mode, imageContexts, composerDraft });
    set(state => ({
      queueBySession: {
        ...state.queueBySession,
        [sessionId]: activeQueue(upsertById(state.queueBySession[sessionId] ?? [], message)),
      },
    }));
  },

  setQueueMessageMode: async (sessionId, messageId, mode) => {
    const updated = await orchestrationApi.turnQueueSetMode({ messageId, mode });
    if (!updated) return;
    set(state => ({
      queueBySession: {
        ...state.queueBySession,
        [sessionId]: activeQueue((state.queueBySession[sessionId] ?? []).map(message =>
          message.id === messageId ? updated : message)),
      },
    }));
  },

  preemptQueueMessage: async (sessionId, messageId) => {
    const updated = await orchestrationApi.turnQueueSetMode({ messageId, mode: 'steer', interruptActive: true });
    if (!updated) return;
    set(state => ({
      queueBySession: {
        ...state.queueBySession,
        [sessionId]: activeQueue((state.queueBySession[sessionId] ?? []).map(message =>
          message.id === messageId ? updated : message)),
      },
    }));
  },

  cancelQueueMessage: async (sessionId, messageId) => {
    const cancelled = await orchestrationApi.turnQueueCancel(messageId);
    if (!cancelled) return false;
    set(state => ({
      queueBySession: {
        ...state.queueBySession,
        [sessionId]: (state.queueBySession[sessionId] ?? []).filter(message => message.id !== messageId),
      },
    }));
    return true;
  },

  setDeliveryMode: (sessionId, mode) => {
    set(state => ({ deliveryModeBySession: { ...state.deliveryModeBySession, [sessionId]: mode } }));
  },

  steerWorker: async (workerId, content) => {
    const scope = getActiveSurfaceScope();
    if (scope.surfaceId !== surfaceId) return false;
    const accepted = await orchestrationApi.workerSteer({ workerId, content });
    if (!accepted || !scope.isCurrent()) return false;
    await get().loadWorkers();
    return scope.isCurrent();
  },

  stopWorker: async (workerId) => {
    const scope = getActiveSurfaceScope();
    if (scope.surfaceId !== surfaceId) return false;
    const accepted = await orchestrationApi.workerStop(workerId);
    if (!accepted || !scope.isCurrent()) return false;
    await get().loadWorkers();
    return scope.isCurrent();
  },

  dispatchWorker: async (input) => {
    const scope = getActiveSurfaceScope();
    if (scope.surfaceId !== surfaceId) return;
    const worker = await orchestrationApi.workerDispatch(input);
    if (scope.isCurrent()) get().applyWorkerUpsert(worker);
  },

  applyItemUpsert: (item) => {
    set(state => ({ items: sortItems(upsertById(state.items, item)) }));
  },

  applyWorkerUpsert: (worker) => {
    set(state => {
      const current = state.workers.find(candidate => candidate.id === worker.id);
      const next = reconcileLiveWorker(current, worker);
      return next === current ? state : { workers: upsertById(state.workers, next) };
    });
  },

  loadBgJobs: async (sessionId) => {
    const scope = getActiveSurfaceScope();
    if (scope.surfaceId !== surfaceId) return;
    try {
      const loaded = await orchestrationApi.bgJobList(sessionId ? { sessionId } : {});
      if (!scope.isCurrent()) return;
      set(state => {
        if (!sessionId) {
          return { bgJobs: loaded, bgJobsLoaded: true };
        }
        const otherSessions = state.bgJobs.filter(job => job.sessionId !== sessionId);
        return { bgJobs: [...otherSessions, ...loaded], bgJobsLoaded: true };
      });
    } catch (error) {
      log.warn('Failed to load background jobs', error);
    }
  },

  cancelBgJob: async (jobId) => {
    const scope = getActiveSurfaceScope();
    if (scope.surfaceId !== surfaceId) return null;
    const updated = await orchestrationApi.bgJobCancel(jobId);
    if (updated && scope.isCurrent()) get().applyBgJobUpsert(updated);
    return updated;
  },

  dismissBgJob: async (jobId) => {
    const scope = getActiveSurfaceScope();
    if (scope.surfaceId !== surfaceId) return null;
    const updated = await orchestrationApi.bgJobDismiss(jobId);
    if (updated && scope.isCurrent()) {
      get().applyBgJobUpsert(updated);
    } else if (scope.isCurrent()) {
      set(state => ({ bgJobs: state.bgJobs.filter(job => job.id !== jobId) }));
    }
    return updated;
  },

  readBgJobLog: async (jobId, tailLines = 80) => {
    return orchestrationApi.bgJobRead(jobId, tailLines);
  },

  applyBgJobUpsert: (job) => {
    set(state => {
      if (job.dismissed) {
        return { bgJobs: state.bgJobs.filter(candidate => candidate.id !== job.id) };
      }
      const merged = upsertById(state.bgJobs, job);
      merged.sort((left, right) => {
        const leftRunning = left.status === 'running' ? 1 : 0;
        const rightRunning = right.status === 'running' ? 1 : 0;
        if (leftRunning !== rightRunning) return rightRunning - leftRunning;
        return right.startedAt.localeCompare(left.startedAt);
      });
      return { bgJobs: merged };
    });
  },

  applyQueueSnapshot: (sessionId, messages) => {
    set(state => ({
      queueBySession: { ...state.queueBySession, [sessionId]: activeQueue(messages) },
    }));
  },

  connectEvents: () => {
    const unlisteners: Array<() => void> = [];
    unlisteners.push(orchestrationApi.listenItemUpdated(item => {
      const state = useOrchestrationStore.getState();
      state.applyItemUpsert(item);
      state.loadItemEvents(item.id).catch(error => log.warn('Failed to refresh item events after upsert', error));
    }));
    unlisteners.push(orchestrationApi.listenWorkerUpdated(worker => useOrchestrationStore.getState().applyWorkerUpsert(worker)));
    unlisteners.push(orchestrationApi.listenBgJobUpdated(job => useOrchestrationStore.getState().applyBgJobUpsert(job)));
    unlisteners.push(orchestrationApi.listenTurnQueueUpdated(messages => {
      const bySession = new Map<string, QueuedPromptMessage[]>();
      for (const message of messages) {
        const session = bySession.get(message.sessionId);
        if (session) session.push(message);
        else bySession.set(message.sessionId, [message]);
      }
      const state = useOrchestrationStore.getState();
      for (const [sessionId, snapshot] of bySession) state.applyQueueSnapshot(sessionId, snapshot);
    }));
    // Product listeners only see the rendered surface, so a background surface
    // missed every push while another device was shown. Refetch what that
    // surface had already loaded before it is painted again; the item detail
    // pane reloads its own event page on remount.
    unlisteners.push(onSurfaceActivated(() => {
      const state = useOrchestrationStore.getState();
      const refreshes: Array<Promise<void>> = [];
      if (state.itemsLoaded) refreshes.push(state.loadItems());
      if (state.workersLoaded) refreshes.push(state.loadWorkers());
      if (state.bgJobsLoaded) refreshes.push(state.loadBgJobs());
      for (const sessionId of Object.keys(state.queueBySession)) refreshes.push(state.loadQueue(sessionId));
      for (const refresh of refreshes) {
        refresh.catch(error => log.warn('Failed to refresh orchestration state after surface activation', error));
      }
    }));
    return () => unlisteners.forEach(unlisten => unlisten());
  },
});

const stores = new Map<DeviceSurfaceId, StoreApi<OrchestrationStoreState>>();

function storeFor(surfaceId: DeviceSurfaceId) {
  let store = stores.get(surfaceId);
  if (!store) {
    store = createOrchestrationStore(surfaceId);
    stores.set(surfaceId, store);
  }
  return store;
}

export const useOrchestrationStore = Object.assign(
  <T,>(select: (state: OrchestrationStoreState) => T): T => {
    const surfaceId = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceId, getActiveSurfaceId);
    return useStore(storeFor(surfaceId), select);
  },
  {
    getState: () => storeFor(getActiveSurfaceId()).getState(),
    setState: (state: Partial<OrchestrationStoreState>) => storeFor(getActiveSurfaceId()).setState(state),
  },
);

export function getRunningBgJobSessionIds(surfaceId: DeviceSurfaceId = getActiveSurfaceId()): Set<string> {
  const ids = new Set<string>();
  for (const job of storeFor(surfaceId).getState().bgJobs) {
    if (job.status === 'running' && !job.dismissed && job.sessionId) {
      ids.add(job.sessionId);
    }
  }
  return ids;
}

export function subscribeBgJobs(listener: (surfaceId: DeviceSurfaceId) => void): () => void {
  bgJobListeners.add(listener);
  return () => {
    bgJobListeners.delete(listener);
  };
}

// Committed optimistic comments fold straight into the live log, so the
// activity timeline renders the confirmed event immediately instead of
// waiting for the next `flint_item_events` pull (and never shows it twice).
setPendingCommentEventSink((surfaceId, itemId, event) => {
  const store = storeFor(surfaceId);
  const state = store.getState();
  const existing = state.eventsByItem[itemId] ?? [];
  if (existing.some(candidate => candidate.id === event.id)) return;
  store.setState({
    eventsByItem: { ...state.eventsByItem, [itemId]: sortEvents([...existing, event]) },
  });
});

// ---------------------------------------------------------------------------
// Derived selectors (stable, cheap; consumed by inspector, kanban, worker bar)
// ---------------------------------------------------------------------------

export function selectOpenItems(items: FlintItem[]): FlintItem[] {
  return items.filter(item => isFlintItemOpen(item.status));
}

export function selectNeedsYouItems(items: FlintItem[]): FlintItem[] {
  return items.filter(flintItemNeedsYou);
}

const WORKER_RUN_STATUS: Record<WorkerRunStatus, BackgroundWorkerRowStatus> = {
  queued: 'queued',
  starting: 'starting',
  running: 'working',
  waiting: 'waiting',
  ready_for_approval: 'ready_for_approval',
  completed: 'completed',
  merged: 'merged',
  failed: 'failed',
  interrupted: 'interrupted',
  stopped: 'stopped',
};

export function isActiveWorkerStatus(status: BackgroundWorkerRowStatus): boolean {
  return status === 'starting' || status === 'working' || status === 'waiting';
}

export function selectActiveWorkers<T extends { status: BackgroundWorkerRowStatus }>(workers: readonly T[]): T[] {
  return workers.filter(worker => isActiveWorkerStatus(worker.status));
}

function projectWorkerStatus(status: BackgroundWorkerRowStatus, updatedAt: string, live?: FlintBackgroundWorker) {
  // A ledger that has left execution wins over a stale manager entry. While
  // the ledger is still active, use the live status until its refresh catches up.
  if (!live || !isActiveWorkerStatus(status)) return status;
  return !isActiveWorkerStatus(live.status) || Date.parse(live.updatedAt) >= Date.parse(updatedAt)
    ? live.status : status;
}

export function projectBackgroundWorkers(
  liveWorkers: readonly FlintBackgroundWorker[],
  workers: readonly WorkerRunRecord[] = [],
  delegations: readonly DelegationRecord[] = [],
): BackgroundWorkerRow[] {
  const rows = new Map<string, BackgroundWorkerRow>();
  const liveById = new Map<string, FlintBackgroundWorker>();
  for (const live of liveWorkers) {
    liveById.set(live.id, live);
    const isDelegation = live.id.startsWith('dlg_');
    rows.set(live.id, {
      ...live,
      canSteer: !isDelegation && (live.status === 'working' || live.status === 'waiting'),
      canStop: !isDelegation && isActiveWorkerStatus(live.status),
    });
  }
  for (const worker of workers) {
    const live = liveById.get(worker.id);
    const status = projectWorkerStatus(WORKER_RUN_STATUS[worker.status], worker.updatedAt, live);
    rows.set(worker.id, {
      ...live,
      id: worker.id,
      title: worker.title,
      status,
      itemId: worker.itemId ?? live?.itemId,
      worktreePath: worker.worktreePath ?? live?.worktreePath,
      branch: worker.branch ?? live?.branch,
      engine: worker.engine || live?.engine,
      lastReport: worker.handoff?.summary ?? live?.lastReport,
      startedAt: worker.startedAt,
      updatedAt: worker.updatedAt,
      canSteer: Boolean(live && (status === 'working' || status === 'waiting') && isActiveWorkerStatus(live.status)),
      canStop: status === 'queued' || isActiveWorkerStatus(status),
    });
  }
  for (const delegation of delegations) {
    const id = delegation.delegationId;
    const live = liveById.get(id);
    const status = projectWorkerStatus(delegation.status === 'running' ? 'working' : delegation.status, delegation.updatedAt, live);
    rows.set(id, {
      ...live,
      id,
      title: delegation.title,
      status,
      sessionId: delegation.sessionId ?? live?.sessionId,
      workspaceId: delegation.targetWorkspaceId ?? live?.workspaceId,
      engine: delegation.engine ?? live?.engine,
      lastReport: delegation.lastReport ?? live?.lastReport ?? delegation.summary,
      startedAt: delegation.createdAt,
      updatedAt: delegation.updatedAt,
      canSteer: false,
      canStop: false,
    });
  }
  return [...rows.values()];
}
