/**
 * Orchestration IPC client. The standalone browser preview uses a local store;
 * native command errors must reach the caller instead of producing fake success.
 *
 * Commands mirror M8B Rust IPC:
 *  - Items:    flint_item_list / get / create / update / comment / link / close
 *  - Queue:    flint_turn_enqueue_or_steer / queue_list / queue_cancel
 *  - Workers:  flint_worker_list / dispatch / steer / stop
 * Events:     flint://item-updated, flint://worker-updated, flint://turn-queue-updated
 */

import { api } from '@/infrastructure/api/service-api/ApiClient';
import type { ImageContextData } from '@/infrastructure/api/service-api/ImageContextTypes';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { getActiveSurfaceId, getActiveSurfaceScope, isLocalSurface } from '@/infrastructure/peer-device/deviceSurface';
import { createLogger } from '@/shared/utils/logger';
import type {
  FlintBackgroundJob,
  FlintBackgroundJobDetail,
  FlintBackgroundWorker,
  FlintItem,
  FlintItemCommentImage,
  FlintItemEvent,
  FlintItemEventsPage,
  FlintItemLink,
  PromptDeliveryMode,
  QueuedPromptMessage,
} from './types';

const log = createLogger('orchestrationApi');

const STORAGE_PREFIX = 'flint.orchestration.v1.';
const EVENT_ITEM = 'flint://item-updated';
const EVENT_WORKER = 'flint://worker-updated';
const EVENT_BG_JOB = 'flint://bg-job-updated';
const EVENT_QUEUE = 'flint://turn-queue-updated';

export const FLINT_ORCHESTRATION_EVENTS = {
  itemUpdated: EVENT_ITEM,
  workerUpdated: EVENT_WORKER,
  bgJobUpdated: EVENT_BG_JOB,
  turnQueueUpdated: EVENT_QUEUE,
} as const;

interface LocalOrchestrationSnapshot {
  items: FlintItem[];
  itemEvents: FlintItemEvent[];
  workers: FlintBackgroundWorker[];
  queue: QueuedPromptMessage[];
}

function storage(): Storage | undefined {
  try {
    if (typeof window === 'undefined') return undefined;
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function storageKey(collection: keyof LocalOrchestrationSnapshot): string {
  // Surface-scoped so two devices never collide on the same session id.
  let surface = 'local';
  try {
    surface = getActiveSurfaceId() || 'local';
  } catch {
    surface = 'local';
  }
  return `${STORAGE_PREFIX}${surface}.${collection}`;
}

function readCollection<T>(collection: keyof LocalOrchestrationSnapshot): T[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(storageKey(collection));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch (error) {
    log.warn('Failed to read local orchestration collection', { collection, error });
    return [];
  }
}

function writeCollection<T>(collection: keyof LocalOrchestrationSnapshot, rows: T[]): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(storageKey(collection), JSON.stringify(rows));
  } catch (error) {
    log.warn('Failed to persist local orchestration collection', { collection, error });
  }
}

function localSnapshot(): LocalOrchestrationSnapshot {
  return {
    items: readCollection<FlintItem>('items'),
    itemEvents: readCollection<FlintItemEvent>('itemEvents'),
    workers: readCollection<FlintBackgroundWorker>('workers'),
    queue: readCollection<QueuedPromptMessage>('queue'),
  };
}

async function withFallback<T>(command: string, args: unknown, fallback: () => T | Promise<T>): Promise<T> {
  if (!isDesktopRuntime() && isLocalSurface(getActiveSurfaceId())) return fallback();
  return api.invoke<T>(command, args);
}
function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}_${random}`;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

export interface CreateFlintItemRequest {
  title: string;
  description?: string;
  doneMeans?: string;
  workspacePath?: string | null;
  sessionId?: string | null;
}

export interface UpdateFlintItemRequest {
  itemId: string;
  title?: string;
  description?: string;
  doneMeans?: string;
  status?: FlintItem['status'];
  waitingNote?: string | null;
  expectedVersion?: number;
}

export interface ItemCommentRequest {
  itemId: string;
  body: string;
  author?: FlintItemEvent['author'];
  questionId?: string;
  /** Idempotency key; a duplicate write must return the already-committed event. */
  requestId?: string;
  images?: FlintItemCommentImage[];
}

export interface ItemLinkRequest {
  itemId: string;
  link: FlintItemLink;
}

export interface ItemCloseRequest {
  itemId: string;
  outcome: 'done' | 'cancelled';
  note?: string;
}

async function localItemList(): Promise<FlintItem[]> {
  return localSnapshot().items;
}

async function localItemGet(itemId: string): Promise<FlintItem | null> {
  return localSnapshot().items.find(item => item.id === itemId) ?? null;
}

async function localItemCreate(request: CreateFlintItemRequest): Promise<FlintItem> {
  const snapshot = localSnapshot();
  const nextNumber = snapshot.items.reduce((max, item) => Math.max(max, item.number), 0) + 1;
  const timestamp = nowIso();
  const item: FlintItem = {
    id: newId('item'),
    number: nextNumber,
    version: 1,
    title: request.title,
    description: request.description ?? '',
    doneMeans: request.doneMeans ?? '',
    status: 'planned',
    waitingNote: null,
    workspacePath: request.workspacePath ?? null,
    sessionId: request.sessionId ?? null,
    questions: [],
    links: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const createdEvent: FlintItemEvent = {
    id: newId('evt'),
    itemId: item.id,
    seq: 1,
    kind: 'created',
    author: 'owner',
    body: request.title,
    createdAt: timestamp,
  };
  writeCollection('items', [...snapshot.items, item]);
  writeCollection('itemEvents', [...snapshot.itemEvents, createdEvent]);
  return item;
}

async function localItemUpdate(request: UpdateFlintItemRequest): Promise<FlintItem | null> {
  const snapshot = localSnapshot();
  const item = snapshot.items.find(candidate => candidate.id === request.itemId);
  if (!item) return null;
  const timestamp = nowIso();
  const statusChanged = request.status !== undefined && request.status !== item.status;
  const nextItem: FlintItem = {
    ...item,
    title: request.title ?? item.title,
    description: request.description ?? item.description,
    doneMeans: request.doneMeans ?? item.doneMeans,
    status: request.status ?? item.status,
    waitingNote: request.waitingNote !== undefined ? request.waitingNote : item.waitingNote,
    version: item.version + 1,
    updatedAt: timestamp,
  };
  const events = statusChanged
    ? [...snapshot.itemEvents, {
      id: newId('evt'),
      itemId: item.id,
      seq: snapshot.itemEvents.filter(event => event.itemId === item.id).length + 1,
      kind: 'status_changed' as const,
      author: 'owner' as const,
      body: `${item.status} -> ${nextItem.status}`,
      createdAt: timestamp,
    }]
    : snapshot.itemEvents;
  writeCollection('items', snapshot.items.map(candidate => candidate.id === item.id ? nextItem : candidate));
  writeCollection('itemEvents', events);
  return nextItem;
}

async function localItemComment(request: ItemCommentRequest): Promise<FlintItemEvent | null> {
  const snapshot = localSnapshot();
  const item = snapshot.items.find(candidate => candidate.id === request.itemId);
  if (!item) return null;
  // Browser fallback dedupe: a retried comment with the same requestId returns
  // the already-committed event instead of writing it twice.
  if (request.requestId !== undefined) {
    const duplicate = snapshot.itemEvents.find(candidate =>
      candidate.itemId === item.id && candidate.metadata?.requestId === request.requestId);
    if (duplicate) return duplicate;
  }
  const author = request.author ?? 'owner';
  const question = author === 'owner' && item.status === 'needs_you'
    ? request.questionId === undefined ? item.questions[0] : item.questions.find(({ id }) => id === request.questionId)
    : undefined;
  if (request.questionId !== undefined && !question) {
    throw new Error('Item question is no longer open');
  }
  const timestamp = nowIso();
  const metadata: Record<string, unknown> = {
    ...(question ? { questionId: question.id } : {}),
    ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
    ...(request.images && request.images.length > 0 ? { images: request.images } : {}),
  };
  const event: FlintItemEvent = {
    id: newId('evt'),
    itemId: item.id,
    seq: snapshot.itemEvents.filter(candidate => candidate.itemId === item.id).length + 1,
    kind: 'comment',
    author,
    body: request.body,
    createdAt: timestamp,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
  // A question answer is one `answered` event, not an answered event plus a
  // duplicate comment: the timeline must not show the same choice twice.
  const written = question ? [{ ...event, kind: 'answered' as const }] : [event];
  writeCollection('itemEvents', [...snapshot.itemEvents, ...written]);
  writeCollection('items', snapshot.items.map(candidate => candidate.id === item.id
    ? {
        ...candidate, version: candidate.version + 1, updatedAt: timestamp,
        ...(question ? {
          status: 'in_progress' as const, waitingNote: null,
          questions: candidate.questions.filter(({ id }) => id !== question.id),
        } : {}),
      }
    : candidate));
  return written[0];
}

async function localItemLink(request: ItemLinkRequest): Promise<FlintItem | null> {
  const snapshot = localSnapshot();
  const item = snapshot.items.find(candidate => candidate.id === request.itemId);
  if (!item) return null;
  const timestamp = nowIso();
  const linked: FlintItem = {
    ...item,
    links: [...item.links.filter(link => !(link.kind === request.link.kind && link.target === request.link.target)), request.link],
    version: item.version + 1,
    updatedAt: timestamp,
  };
  const event: FlintItemEvent = {
    id: newId('evt'),
    itemId: item.id,
    seq: snapshot.itemEvents.filter(candidate => candidate.itemId === item.id).length + 1,
    kind: 'linked',
    author: 'owner',
    body: `${request.link.kind}:${request.link.target}`,
    createdAt: timestamp,
  };
  writeCollection('items', snapshot.items.map(candidate => candidate.id === item.id ? linked : candidate));
  writeCollection('itemEvents', [...snapshot.itemEvents, event]);
  return linked;
}

async function localItemClose(request: ItemCloseRequest): Promise<FlintItem | null> {
  const snapshot = localSnapshot();
  const item = snapshot.items.find(candidate => candidate.id === request.itemId);
  if (!item) return null;
  const timestamp = nowIso();
  const closed: FlintItem = {
    ...item,
    status: request.outcome,
    questions: [],
    waitingNote: null,
    version: item.version + 1,
    updatedAt: timestamp,
  };
  const events = [...snapshot.itemEvents, {
    id: newId('evt'),
    itemId: item.id,
    seq: snapshot.itemEvents.filter(candidate => candidate.itemId === item.id).length + 1,
    kind: 'status_changed' as const,
    author: 'owner' as const,
    body: `${item.status} -> ${closed.status}`,
    createdAt: timestamp,
  }];
  if (request.note) {
    events.push({
      id: newId('evt'),
      itemId: item.id,
      seq: events.filter(candidate => candidate.itemId === item.id).length + 1,
      kind: 'comment',
      author: 'owner',
      body: request.note,
      createdAt: timestamp,
    });
  }
  writeCollection('items', snapshot.items.map(candidate => candidate.id === item.id ? closed : candidate));
  writeCollection('itemEvents', events);
  return closed;
}

export interface ItemEventsRequest {
  itemId: string;
  /**
   * Newest page read when omitted; otherwise only events before this opaque
   * cursor (Orca's "load earlier" resume, `before`).
   */
  before?: string;
  /** Page size ceiling; the host may return fewer. */
  limit?: number;
}

/** New hosts return string backward cursors; older M10 hosts return numeric forward cursors. */
function parseItemEventsPage(response: unknown): FlintItemEventsPage {
  if (Array.isArray(response)) return { events: response };
  if (typeof response === 'object' && response !== null && 'events' in response) {
    const events = response.events;
    if (!Array.isArray(events)) {
      log.warn('Ignoring unrecognized flint_item_events payload shape');
      return { events: [] };
    }
    const nextCursor = 'nextCursor' in response && typeof response.nextCursor === 'string'
      ? response.nextCursor
      : undefined;
    return { events: events as FlintItemEvent[], nextCursor };
  }
  log.warn('Ignoring unrecognized flint_item_events payload shape');
  return { events: [] };
}

async function localItemEvents(request: ItemEventsRequest): Promise<FlintItemEventsPage> {
  const all = localSnapshot().itemEvents
    .filter(event => event.itemId === request.itemId)
    .sort((left, right) => left.seq - right.seq);
  const limit = Math.min(100, Math.max(1, request.limit ?? 50));
  const before = request.before === undefined ? Infinity : Number(request.before);
  const end = all.findIndex(event => event.seq >= before);
  const eligible = end < 0 ? all : all.slice(0, end);
  const events = eligible.slice(-limit);
  return { events, nextCursor: eligible.length > limit ? String(events[0].seq) : undefined };
}

export const orchestrationApi = {
  // Items -------------------------------------------------------------------
  itemList(request: { workspacePath?: string | null } = {}): Promise<FlintItem[]> {
    return withFallback('flint_item_list', { request }, () => localItemList());
  },

  itemGet(itemId: string): Promise<FlintItem | null> {
    return withFallback('flint_item_get', { request: { itemId } }, () => localItemGet(itemId));
  },

  itemCreate(request: CreateFlintItemRequest): Promise<FlintItem> {
    return withFallback('flint_item_create', { request }, () => localItemCreate(request));
  },

  itemUpdate(request: UpdateFlintItemRequest): Promise<FlintItem | null> {
    return withFallback('flint_item_update', { request }, () => localItemUpdate(request));
  },

  itemComment(request: ItemCommentRequest): Promise<FlintItemEvent | null> {
    const { images, ...fields } = request;
    return withFallback('flint_item_comment', {
      request: {
        ...fields,
        images: images?.map((image, index): ImageContextData => ({
          id: `${request.requestId ?? request.itemId}:${index}`,
          image_path: image.path,
          data_url: image.dataUrl,
          mime_type: image.mime === 'image/jpg' ? 'image/jpeg' : image.mime,
          metadata: { name: image.name },
        })),
      },
    }, () => localItemComment(request));
  },

  itemLink(request: ItemLinkRequest): Promise<FlintItem | null> {
    return withFallback('flint_item_link', { request }, () => localItemLink(request));
  },

  itemClose(request: ItemCloseRequest): Promise<FlintItem | null> {
    return withFallback('flint_item_close', { request }, () => localItemClose(request));
  },

  itemEvents(request: ItemEventsRequest | string): Promise<FlintItemEventsPage> {
    const normalized = typeof request === 'string' ? { itemId: request } : request;
    const scope = getActiveSurfaceScope();
    return withFallback('flint_item_events', { request: { ...normalized, newest: true } }, () => localItemEvents(normalized))
      .then(async (response: unknown) => {
        if (typeof response !== 'object' || response === null || !('nextCursor' in response)
          || typeof response.nextCursor !== 'number') return parseItemEventsPage(response);

        // Legacy M10 ignores `newest` and `before`. Walk its forward pages to
        // the requested boundary, retaining just the newest limit + 1 rows.
        const { itemId, before } = normalized;
        const limit = Math.min(100, Math.max(1, normalized.limit ?? 50));
        const boundary = before === undefined ? Infinity : Number(before);
        let cursor: unknown = response.nextCursor;
        let rows = parseItemEventsPage(response).events.filter(event => event.seq < boundary).slice(-limit - 1);
        while (typeof cursor === 'number' && cursor < boundary - 1) {
          scope.assertCurrent('read legacy Flint item activity');
          const page = await api.invoke<{ events: FlintItemEvent[]; nextCursor?: number | null }>(
            'flint_item_events', { request: { itemId, after: cursor, limit } },
          );
          rows = rows.concat(page.events.filter(event => event.seq < boundary)).slice(-limit - 1);
          if (page.nextCursor != null && page.nextCursor <= cursor) throw new Error('Flint item cursor did not advance');
          cursor = page.nextCursor;
        }
        const events = rows.slice(-limit);
        return { events, nextCursor: rows.length > limit ? String(events[0].seq) : undefined };
      });
  },

  // Steering / queue ----------------------------------------------------------
  turnEnqueueOrSteer(request: {
    sessionId: string;
    content: string;
    mode: PromptDeliveryMode;
    imageContexts?: ImageContextData[];
    composerDraft?: QueuedPromptMessage['composerDraft'];
    /** Marks item-machinery wakeups so queue bars can filter them from owner mail. */
    origin?: QueuedPromptMessage['origin'];
  }): Promise<QueuedPromptMessage> {
    return withFallback('flint_turn_enqueue_or_steer', { request }, async () => {
      const snapshot = localSnapshot();
      const message: QueuedPromptMessage = {
        id: newId('qmsg'),
        sessionId: request.sessionId,
        content: request.content,
        mode: request.mode,
        createdAt: nowIso(),
        status: 'pending',
        composerDraft: request.composerDraft,
        ...(request.origin ? { origin: request.origin } : {}),
      };
      writeCollection('queue', [...snapshot.queue, message]);
      return message;
    });
  },

  turnQueueList(sessionId: string): Promise<QueuedPromptMessage[]> {
    return withFallback('flint_turn_queue_list', { request: { sessionId } }, async () =>
      localSnapshot().queue
        .filter(message => message.sessionId === sessionId && message.status !== 'cancelled')
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt)));
  },

  turnQueueCancel(messageId: string): Promise<boolean> {
    return withFallback('flint_turn_queue_cancel', { request: { messageId } }, async () => {
      const snapshot = localSnapshot();
      const target = snapshot.queue.find(message => message.id === messageId);
      if (!target || target.status !== 'pending') return false;
      writeCollection('queue', snapshot.queue.map(message => message.id === messageId
        ? { ...message, status: 'cancelled' as const }
        : message));
      return true;
    });
  },

  turnQueueSetMode(request: { messageId: string; mode: PromptDeliveryMode; interruptActive?: boolean }): Promise<QueuedPromptMessage | null> {
    return withFallback('flint_turn_queue_set_mode', { request }, async () => {
      const snapshot = localSnapshot();
      const target = snapshot.queue.find(message => message.id === request.messageId);
      if (!target || target.status !== 'pending') return null;
      const updated: QueuedPromptMessage = { ...target, mode: request.mode };
      writeCollection('queue', snapshot.queue.map(message => message.id === request.messageId ? updated : message));
      return updated;
    });
  },

  // Workers -------------------------------------------------------------------
  workerList(): Promise<FlintBackgroundWorker[]> {
    return withFallback('flint_worker_list', {}, async () => localSnapshot().workers);
  },

  workerDispatch(request: {
    title: string;
    itemId?: string | null;
    worktreePath?: string | null;
    branch?: string | null;
    engine?: string | null;
  }): Promise<FlintBackgroundWorker> {
    return withFallback('flint_worker_dispatch', { request }, async () => {
      const snapshot = localSnapshot();
      const timestamp = nowIso();
      const worker: FlintBackgroundWorker = {
        id: newId('worker'),
        title: request.title,
        status: 'starting',
        itemId: request.itemId ?? null,
        worktreePath: request.worktreePath ?? null,
        branch: request.branch ?? null,
        engine: request.engine ?? null,
        lastReport: null,
        startedAt: timestamp,
        updatedAt: timestamp,
      };
      writeCollection('workers', [...snapshot.workers, worker]);
      return worker;
    });
  },

  workerSteer(request: { workerId: string; content: string }): Promise<boolean> {
    return withFallback('flint_worker_steer', { request }, async () => {
      const snapshot = localSnapshot();
      const target = snapshot.workers.find(worker => worker.id === request.workerId);
      if (!target) return false;
      const timestamp = nowIso();
      writeCollection('workers', snapshot.workers.map(worker => worker.id === request.workerId
        ? { ...worker, lastReport: request.content, status: 'working' as const, updatedAt: timestamp }
        : worker));
      return true;
    });
  },

  workerStop(workerId: string): Promise<boolean> {
    return withFallback('flint_worker_stop', { request: { workerId } }, async () => {
      const snapshot = localSnapshot();
      const target = snapshot.workers.find(worker => worker.id === workerId);
      if (!target) return false;
      const timestamp = nowIso();
      writeCollection('workers', snapshot.workers.map(worker => worker.id === workerId
        ? { ...worker, status: 'stopped' as const, updatedAt: timestamp }
        : worker));
      return true;
    });
  },

  // Detached Background Jobs --------------------------------------------------
  bgJobList(request?: { sessionId?: string; workspacePath?: string; includeDismissed?: boolean }): Promise<FlintBackgroundJob[]> {
    return withFallback('flint_bg_job_list', { request: request ?? {} }, async () => []);
  },

  bgJobRead(jobId: string, tailLines = 60): Promise<FlintBackgroundJobDetail | null> {
    return withFallback('flint_bg_job_read', { request: { jobId, tailLines } }, async () => null);
  },

  bgJobCancel(jobId: string): Promise<FlintBackgroundJob | null> {
    return withFallback('flint_bg_job_cancel', { request: { jobId } }, async () => null);
  },

  bgJobDismiss(jobId: string): Promise<FlintBackgroundJob | null> {
    return withFallback('flint_bg_job_dismiss', { request: { jobId } }, async () => null);
  },

  // Events --------------------------------------------------------------------
  /**
   * Subscribe to a backend push event. In browser preview / tests there is no
   * Tauri event bus, so the subscription resolves to a no-op unsubscriber and
   * callers can drive the store through `refresh*` polling instead.
   */
  listenItemUpdated(callback: (item: FlintItem) => void): () => void {
    return this.listen(EVENT_ITEM, callback);
  },

  listenWorkerUpdated(callback: (worker: FlintBackgroundWorker) => void): () => void {
    return this.listen(EVENT_WORKER, callback);
  },

  listenBgJobUpdated(callback: (job: FlintBackgroundJob) => void): () => void {
    return this.listen(EVENT_BG_JOB, callback);
  },

  listenTurnQueueUpdated(callback: (messages: QueuedPromptMessage[]) => void): () => void {
    return this.listen(EVENT_QUEUE, callback);
  },

  listen(event: string, callback: (data: never) => void): () => void {
    if (!isDesktopRuntime()) return () => {};
    try {
      return api.listen(event, callback as never);
    } catch (error) {
      log.warn('Failed to subscribe to orchestration event', { event, error });
      return () => {};
    }
  },
};
