// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LOCAL_SURFACE_ID, activateSurface } from '@/infrastructure/peer-device/deviceSurface';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { orchestrationApi } from './orchestrationApi';
import type { DelegationRecord, WorkerRunRecord } from '@/core/super-agent/types';
import type { FlintBackgroundWorker, FlintItem, QueuedPromptMessage } from './types';
import { flintItemEventImages } from './types';
import { useOrchestrationStore } from './useOrchestrationStore';
import {
  getPendingComments,
  reconcilePendingCommentsWithEvents,
  setQueueForTest,
} from './flint-item-pending-comments';
import {
  projectBackgroundWorkers,
  selectActiveWorkers,
  selectNeedsYouItems,
  selectOpenItems,
} from './useOrchestrationStore';

const STORAGE_PREFIX = 'flint.orchestration.v1.local.';

function readCollection(name: string): unknown[] {
  const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${name}`);
  return raw ? (JSON.parse(raw) as unknown[]) : [];
}

function writeCollection(name: string, rows: unknown[]): void {
  window.localStorage.setItem(`${STORAGE_PREFIX}${name}`, JSON.stringify(rows));
}

function item(overrides: Partial<FlintItem> = {}): FlintItem {
  return {
    id: overrides.id ?? 'item-1',
    number: 1,
    version: 1,
    title: 'Ship the flint',
    description: '',
    doneMeans: 'tests pass',
    status: 'planned',
    waitingNote: null,
    workspacePath: null,
    sessionId: null,
    questions: [],
    links: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function queued(overrides: Partial<QueuedPromptMessage>): QueuedPromptMessage {
  return {
    id: 'qmsg-1',
    sessionId: 'session-a',
    content: 'check the failing test',
    mode: 'queue',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'pending',
    ...overrides,
  };
}

function resetStore(): void {
  useOrchestrationStore.setState({
    items: [],
    eventsByItem: {},
    workers: [],
    queueBySession: {},
    deliveryModeBySession: {},
    itemsFilter: 'open',
    selectedItemId: null,
    seenEventIds: {},
    itemsLoaded: false,
    workersLoaded: false,
  });
}

describe('useOrchestrationStore', () => {
  beforeEach(() => {
    activateSurface(LOCAL_SURFACE_ID);
    window.localStorage.clear();
    resetStore();
  });

  it('creates an item through the local fallback and reloads it sorted', async () => {
    const store = useOrchestrationStore.getState();
    const created = await store.createItem({ title: 'Ship the flint', doneMeans: 'tests pass' });

    expect(created.status).toBe('planned');
    expect(created.number).toBe(1);
    expect(readCollection('items')).toHaveLength(1);

    useOrchestrationStore.setState({ items: [], itemsLoaded: false });
    await useOrchestrationStore.getState().loadItems();
    expect(useOrchestrationStore.getState().items).toHaveLength(1);
    expect(useOrchestrationStore.getState().itemsLoaded).toBe(true);
  });

  it('refetches a surface that was already loaded after another surface was rendered', async () => {
    const invoke = vi.spyOn(api, 'invoke').mockImplementation(async (command: string) => {
      if (command === 'flint_item_list') return [item({ id: 'peer-item', title: 'Peer item' })];
      if (command === 'flint_worker_list') return [];
      throw new Error(`Unexpected command: ${command}`);
    });
    const disconnect = useOrchestrationStore.getState().connectEvents();
    try {
      activateSurface('refresh-peer');
      useOrchestrationStore.setState({
        items: [item({ id: 'peer-item', title: 'Stale title' })],
        itemsLoaded: true,
        workersLoaded: true,
      });

      activateSurface(LOCAL_SURFACE_ID);
      activateSurface('refresh-peer');

      await vi.waitFor(() => {
        expect(useOrchestrationStore.getState().items[0]?.title).toBe('Peer item');
      });
      expect(invoke).toHaveBeenCalledWith('flint_item_list', { request: {} });
      expect(invoke).toHaveBeenCalledWith('flint_worker_list', {});
    } finally {
      disconnect();
      invoke.mockRestore();
      activateSurface(LOCAL_SURFACE_ID);
    }
  });

  it('optimistically applies status updates before the IPC round trip resolves', async () => {
    writeCollection('items', [item({ status: 'in_progress', version: 3 })]);
    useOrchestrationStore.setState({ items: [item({ status: 'in_progress', version: 3 })] });

    const update = useOrchestrationStore.getState().updateItemStatus('item-1', 'waiting', 'waiting on CI');
    // Optimistic state must be visible before the awaited promise resolves.
    const optimistic = useOrchestrationStore.getState().items[0];
    expect(optimistic.status).toBe('waiting');
    expect(optimistic.waitingNote).toBe('waiting on CI');
    expect(optimistic.version).toBe(4);

    await update;
    const settled = useOrchestrationStore.getState().items[0];
    expect(settled.status).toBe('waiting');
    expect(settled.version).toBe(4);
  });

  it('answers a question by posting the decision and moving the item back to in_progress', async () => {
    const questionItem = item({
      status: 'needs_you',
      questions: [
        { id: 'q-1', prompt: 'Which runner?', options: [{ label: 'Shell' }] },
        { id: 'q-2', prompt: 'Which database?', options: [{ label: 'SQLite', recommended: true }, { label: 'Postgres' }] },
      ],
    });
    writeCollection('items', [questionItem]);
    useOrchestrationStore.setState({ items: [questionItem] });

    await useOrchestrationStore.getState().answerItemQuestion('item-1', 'q-2', 'SQLite');

    expect(useOrchestrationStore.getState().eventsByItem['item-1']).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'answered', body: 'SQLite', metadata: expect.objectContaining({ questionId: 'q-2' }) }),
    ]));

    const updated = useOrchestrationStore.getState().items[0];
    expect(updated.status).toBe('in_progress');
    expect(updated.questions.map(({ id }) => id)).toEqual(['q-1']);
    expect(updated.version).toBe(2);
  });

  it('marks the newest seen event locally and persists it per surface', () => {
    useOrchestrationStore.getState().markSeen('item-1', 'event-9');
    expect(useOrchestrationStore.getState().seenEventIds).toEqual({ 'item-1': 'event-9' });
    expect(JSON.parse(window.localStorage.getItem(`flint.items.seen.v1.${LOCAL_SURFACE_ID}`)!))
      .toEqual({ 'item-1': 'event-9' });

    useOrchestrationStore.getState().markSeen('item-1', '   ');
    expect(useOrchestrationStore.getState().seenEventIds['item-1']).toBe('event-9');
  });

  it('shares one in-flight answer between double clicks on the same option', async () => {
    const questionItem = item({
      status: 'needs_you',
      questions: [{ id: 'q-1', prompt: 'Which database?', options: [{ label: 'SQLite' }] }],
    });
    writeCollection('items', [questionItem]);
    useOrchestrationStore.setState({ items: [questionItem] });

    const receipt = Promise.withResolvers<Awaited<ReturnType<typeof orchestrationApi.itemComment>>>();
    const comment = vi.spyOn(orchestrationApi, 'itemComment').mockReturnValue(receipt.promise);
    try {
      const first = useOrchestrationStore.getState().answerItemQuestion('item-1', 'q-1', 'SQLite');
      const second = useOrchestrationStore.getState().answerItemQuestion('item-1', 'q-1', 'SQLite');
      expect(comment).toHaveBeenCalledTimes(1);

      receipt.resolve({
        id: 'e-answer',
        itemId: 'item-1',
        seq: 1,
        kind: 'answered',
        author: 'owner',
        body: 'SQLite',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      await Promise.all([first, second]);
      expect(comment).toHaveBeenCalledTimes(1);
    } finally {
      comment.mockRestore();
    }
  });

  it('keeps queue messages isolated per session and sorted oldest-first', async () => {
    const store = useOrchestrationStore.getState();
    await store.enqueueOrSteer('session-a', 'first');
    await store.enqueueOrSteer('session-a', 'second');
    await store.enqueueOrSteer('session-b', 'other session');

    const queueA = useOrchestrationStore.getState().queueBySession['session-a'];
    expect(queueA).toHaveLength(2);
    expect(queueA.map(message => message.content)).toEqual(['first', 'second']);
    expect(useOrchestrationStore.getState().queueBySession['session-b']).toHaveLength(1);
  });

  it('cancels queued messages optimistically and persists the cancel', async () => {
    writeCollection('queue', [queued({})]);
    await useOrchestrationStore.getState().loadQueue('session-a');

    const messageId = useOrchestrationStore.getState().queueBySession['session-a'][0].id;
    await useOrchestrationStore.getState().cancelQueueMessage('session-a', messageId);

    expect(useOrchestrationStore.getState().queueBySession['session-a']).toHaveLength(0);
    const persisted = readCollection('queue') as Array<{ id: string; status: string }>;
    expect(persisted.find(message => message.id === messageId)?.status).toBe('cancelled');
  });

  it('reloads the queue without cancelled messages', async () => {
    writeCollection('queue', [
      queued({ id: 'qmsg-1' }),
      queued({ id: 'qmsg-2', status: 'cancelled' }),
      queued({ id: 'qmsg-3', status: 'injected' }),
    ]);
    await useOrchestrationStore.getState().loadQueue('session-a');
    const ids = useOrchestrationStore.getState().queueBySession['session-a'].map(message => message.id);
    expect(ids).toEqual(['qmsg-1', 'qmsg-3']);
  });

  it('normalizes partial or malformed composerDraft payloads when applying queue snapshots', () => {
    useOrchestrationStore.getState().applyQueueSnapshot('session-a', [
      queued({
        id: 'qmsg-partial',
        content: 'fallback text',
        composerDraft: { value: 'summary only' } as unknown as ReturnType<typeof queued>['composerDraft'],
      }),
      queued({
        id: 'qmsg-non-object',
        content: 'plain text',
        composerDraft: 'bad-draft' as unknown as ReturnType<typeof queued>['composerDraft'],
      }),
    ]);

    const queue = useOrchestrationStore.getState().queueBySession['session-a'];
    expect(queue).toHaveLength(2);
    expect(queue[0].composerDraft).toEqual({
      value: 'summary only',
      contexts: [],
      pendingLargePastes: {},
    });
    expect(queue[1].composerDraft).toBeUndefined();
  });

  it('switches a pending queue message between steer and queue modes', async () => {
    await useOrchestrationStore.getState().enqueueOrSteer('session-a', 'hello');
    const messageId = useOrchestrationStore.getState().queueBySession['session-a'][0].id;

    await useOrchestrationStore.getState().setQueueMessageMode('session-a', messageId, 'queue');
    expect(useOrchestrationStore.getState().queueBySession['session-a'][0].mode).toBe('queue');

    await useOrchestrationStore.getState().setQueueMessageMode('session-a', messageId, 'steer');
    expect(useOrchestrationStore.getState().queueBySession['session-a'][0].mode).toBe('steer');
  });

  it('preempts a queue message with an interrupt request', async () => {
    activateSurface('peer');
    const updated = queued({ id: 'qmsg-1', mode: 'steer', sessionId: 'session-a' });
    const invoke = vi.spyOn(api, 'invoke').mockResolvedValue(updated);
    useOrchestrationStore.setState({ queueBySession: { 'session-a': [queued({ id: 'qmsg-1' })] } });
    try {
      await useOrchestrationStore.getState().preemptQueueMessage('session-a', 'qmsg-1');
      expect(invoke).toHaveBeenCalledWith('flint_turn_queue_set_mode', {
        request: { messageId: 'qmsg-1', mode: 'steer', interruptActive: true },
      });
      expect(useOrchestrationStore.getState().queueBySession['session-a'][0].mode).toBe('steer');
    } finally {
      invoke.mockRestore();
      activateSurface(LOCAL_SURFACE_ID);
    }
  });

  it('applies event-driven upserts for items and workers', () => {
    useOrchestrationStore.setState({ items: [item({ version: 1 })] });
    useOrchestrationStore.getState().applyItemUpsert(item({ version: 2, status: 'needs_you' }));
    expect(useOrchestrationStore.getState().items[0].status).toBe('needs_you');
    expect(useOrchestrationStore.getState().items).toHaveLength(1);

    useOrchestrationStore.getState().applyWorkerUpsert({
      id: 'worker-1',
      title: 'Fix tests',
      status: 'working',
      itemId: null,
      worktreePath: null,
      branch: 'feat/x',
      engine: 'glm',
      lastReport: 'running tests',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(useOrchestrationStore.getState().workers).toHaveLength(1);
    expect(useOrchestrationStore.getState().workers[0].status).toBe('working');
  });

  it('reconciles successful steer and stop with the host snapshot', async () => {
    const worker = liveWorker('worker-1', 'working');
    writeCollection('workers', [worker]);
    useOrchestrationStore.getState().applyWorkerUpsert(worker);

    expect(await useOrchestrationStore.getState().steerWorker('worker-1', 'also run lint')).toBe(true);
    expect(useOrchestrationStore.getState().workers[0].lastReport).toBe('also run lint');

    expect(await useOrchestrationStore.getState().stopWorker('worker-1')).toBe(true);
    expect(useOrchestrationStore.getState().workers[0].status).toBe('stopped');
  });

  it('does not mutate the worker when the host declines steering', async () => {
    const store = useOrchestrationStore.getState();
    const worker = liveWorker('worker-1', 'working');
    store.applyWorkerUpsert(worker);
    expect(await store.steerWorker(worker.id, 'also run lint')).toBe(false);
    expect(useOrchestrationStore.getState().workers).toEqual([worker]);
  });

  it('retains a terminal event when an earlier list or active event arrives late', async () => {
    const store = useOrchestrationStore.getState();
    const working = liveWorker('worker-1', 'working');
    const stopped = { ...working, status: 'stopped' as const, updatedAt: '2026-01-01T00:00:02Z' };
    writeCollection('workers', [working]);
    const loading = store.loadWorkers();
    store.applyWorkerUpsert(stopped);
    await loading;
    store.applyWorkerUpsert({ ...working, updatedAt: '2026-01-01T00:00:03Z' });
    expect(useOrchestrationStore.getState().workers).toEqual([stopped]);
  });

  it('derives open, needs-you, and active-worker selections', () => {
    const items = [
      item({ id: 'a', status: 'planned' }),
      item({ id: 'b', status: 'needs_you', questions: [{ id: 'q', prompt: 'p', options: [] }] }),
      item({ id: 'c', status: 'done' }),
      item({ id: 'd', status: 'cancelled' }),
    ];
    expect(selectOpenItems(items).map(i => i.id)).toEqual(['a', 'b']);
    expect(selectNeedsYouItems(items).map(i => i.id)).toEqual(['b']);
  });
});

function liveWorker(id: string, status: FlintBackgroundWorker['status']): FlintBackgroundWorker {
  return {
    id, status, title: id, startedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  };
}

function durableWorker(id: string, status: WorkerRunRecord['status']): WorkerRunRecord {
  return {
    ...liveWorker(id, 'working'), status, missionId: 'mission-1', leadAssistantId: 'assistant-1',
    templateId: 'readonly', roleName: 'Reader', engine: 'Standard', layer: 0, usesWorktree: false,
    dependsOn: [], retryRound: 0,
    mandate: { goal: 'Review', allowedPaths: [], forbiddenPaths: [], doneMeans: 'report', isolateWorktree: false, readonly: true },
  };
}

describe('derived selectors', () => {
  it('selects only live workers as active', () => {
    expect(selectActiveWorkers([
      { status: 'starting' }, { status: 'working' }, { status: 'waiting' },
      { status: 'completed' }, { status: 'failed' }, { status: 'stopped' },
    ] as never).map(w => w.status)).toEqual(['starting', 'working', 'waiting']);
  });

  it('deduplicates durable workers and delegations without reviving stale live executions', () => {
    const settlement: DelegationRecord = {
      delegationId: 'dlg_1', missionId: 'mission-1', targetAssistantId: 'assistant-1',
      targetWorkspaceId: 'assistant-workspace', projectWorkspaceId: 'project-workspace', sessionId: 'receiving-session',
      title: 'Chief delegation', summary: 'Review', lastReport: 'Finished', status: 'cancelled',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    };
    const rows = projectBackgroundWorkers(
      [
        { ...liveWorker('dlg_1', 'working'), sessionId: 'older-session', updatedAt: '2026-01-01T00:00:01Z' },
        { ...liveWorker('wrk_1', 'working'), sessionId: 'worker-session', updatedAt: '2026-01-01T00:00:01Z' },
        liveWorker('standalone', 'working'),
      ],
      [durableWorker('wrk_1', 'ready_for_approval'), durableWorker('wrk_2', 'queued'), durableWorker('wrk_3', 'starting')],
      [settlement],
    );
    expect(rows.map(row => row.id)).toEqual(['dlg_1', 'wrk_1', 'standalone', 'wrk_2', 'wrk_3']);
    expect(rows[0]).toMatchObject({
      status: 'cancelled', sessionId: 'receiving-session', workspaceId: 'assistant-workspace',
      lastReport: 'Finished', canSteer: false, canStop: false,
    });
    expect(rows[1]).toMatchObject({ status: 'ready_for_approval', sessionId: 'worker-session', canSteer: false, canStop: false });
    expect(rows[3]).toMatchObject({ status: 'queued', canSteer: false, canStop: true });
    expect(selectActiveWorkers(rows).map(row => row.id)).toEqual(['standalone', 'wrk_3']);
  });

  it('brings a fresh live settlement or permission wait forward while a ledger refresh is pending', () => {
    const rows = projectBackgroundWorkers(
      [liveWorker('wrk_1', 'waiting'), liveWorker('wrk_2', 'completed'), liveWorker('dlg_1', 'working')],
      [durableWorker('wrk_1', 'running'), durableWorker('wrk_2', 'running')],
    );
    expect(rows[0]).toMatchObject({ status: 'waiting', canSteer: true, canStop: true });
    expect(rows[1]).toMatchObject({ status: 'completed', canSteer: false, canStop: false });
    expect(rows[2]).toMatchObject({ status: 'working', canSteer: false, canStop: false });
  });
});

describe('per-item FIFO pending comments', () => {
  beforeEach(() => {
    activateSurface(LOCAL_SURFACE_ID);
    window.localStorage.clear();
    resetStore();
  });

  it('delivers an optimistic comment, folds the committed event into the store, and clears the queue', async () => {
    writeCollection('items', [item({ status: 'in_progress' })]);
    useOrchestrationStore.setState({ items: [item({ status: 'in_progress' })] });

    const pendingBefore = getPendingComments('item-1');
    await useOrchestrationStore.getState().commentItem('item-1', 'first optimistic reply', 'owner', {
      images: [{ name: 'shot.png', bytes: 4, mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA' }],
    });
    // Let the in-flight delivery settle before asserting reconciliation.
    // Real macrotask ticks: awaiting the store promise does not cover the
    // detached deliver() chain, and there is no exposed completion signal.
    await vi.waitFor(() => {
      expect(getPendingComments('item-1')).toHaveLength(0);
    });

    // The optimistic queue drained and the confirmed event landed in the log.
    expect(getPendingComments('item-1')).toHaveLength(pendingBefore.length === 0 ? 0 : pendingBefore.length - 1);
    const events = useOrchestrationStore.getState().eventsByItem['item-1'] ?? [];
    const committed = events.find(event => event.kind === 'comment' && event.body === 'first optimistic reply');
    expect(committed).toBeDefined();
    expect(flintItemEventImages(committed!)).toHaveLength(1);
    expect(committed!.metadata?.requestId).toBeTypeOf('string');
    expect(readCollection('itemEvents')).toHaveLength(events.length);
  });

  it('keeps an in-flight reply and its receipt on the originating device', async () => {
    const response = Promise.withResolvers<Awaited<ReturnType<typeof orchestrationApi.itemComment>>>();
    const comment = vi.spyOn(orchestrationApi, 'itemComment').mockReturnValue(response.promise);
    const itemId = 'item-1';
    try {
      useOrchestrationStore.setState({ items: [item({ title: 'Local item' })] });
      await useOrchestrationStore.getState().commentItem(itemId, 'Local reply');
      activateSurface('reply-peer');
      expect(useOrchestrationStore.getState().items).toEqual([]);
      expect(getPendingComments(itemId)).toEqual([]);
      useOrchestrationStore.setState({ items: [item({ title: 'Peer item' })] });

      response.resolve({ id: 'receipt', itemId, seq: 1, kind: 'comment', author: 'owner', body: 'Local reply', createdAt: '2026-01-01T00:00:00Z' });
      await response.promise;
      expect(useOrchestrationStore.getState().eventsByItem[itemId]).toBeUndefined();

      activateSurface(LOCAL_SURFACE_ID);
      expect(useOrchestrationStore.getState().items[0].title).toBe('Local item');
      expect(useOrchestrationStore.getState().eventsByItem[itemId][0].body).toBe('Local reply');
      expect(getPendingComments(itemId)).toEqual([]);
    } finally {
      comment.mockRestore();
      activateSurface(LOCAL_SURFACE_ID);
    }
  });

  it('reconciles a paged event stream by requestId so a slow IPC never double-posts', async () => {
    writeCollection('items', [item()]);
    useOrchestrationStore.setState({ items: [item()] });

    const entry = {
      key: 'pending-test-1',
      itemId: 'item-1',
      body: 'echoed reply',
      images: [],
      requestId: 'req-test-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      failed: false,
    };
    // Simulate an in-flight optimistic entry, then the committed event arriving
    // through a paged reload that carries the same requestId.
    setQueueForTest('item-1', [entry]);
    reconcilePendingCommentsWithEvents('item-1', [{
      id: 'evt-remote-1',
      itemId: 'item-1',
      seq: 1,
      kind: 'comment',
      author: 'owner',
      body: 'echoed reply',
      createdAt: '2026-01-01T00:00:01.000Z',
      metadata: { requestId: 'req-test-1' },
    }]);
    expect(getPendingComments('item-1')).toHaveLength(0);

    // Text+image fallback for hosts that echo neither key.
    setQueueForTest('item-1', [{ ...entry, key: 'pending-test-2', requestId: 'req-test-2' }]);
    reconcilePendingCommentsWithEvents('item-1', [{
      id: 'evt-remote-2',
      itemId: 'item-1',
      seq: 2,
      kind: 'comment',
      author: 'owner',
      body: 'echoed reply',
      createdAt: '2026-01-01T00:00:02.000Z',
    }]);
    expect(getPendingComments('item-1')).toHaveLength(0);
  });

  it('loads the newest activity first, then prepends older activity without discarding it on refresh', async () => {
    const store = useOrchestrationStore.getState();
    const events = Array.from({ length: 77 }, (_, index) => ({
      id: `event-${index + 1}`, itemId: 'item-1', seq: index + 1, kind: 'comment',
      author: 'owner', body: `Reply ${index + 1}`, createdAt: '2026-01-01T00:01:00.000Z',
    }));
    writeCollection('itemEvents', events.slice(0, 76));

    await store.loadItemEvents('item-1');
    expect(useOrchestrationStore.getState().eventsByItem['item-1'].map(event => event.seq))
      .toEqual(events.slice(26, 76).map(event => event.seq));
    expect(useOrchestrationStore.getState().hasEarlierEventsByItem['item-1']).toBe('27');

    await store.loadEarlierItemEvents('item-1');
    writeCollection('itemEvents', events);
    await store.loadItemEvents('item-1');
    expect(useOrchestrationStore.getState().eventsByItem['item-1'].map(event => event.seq))
      .toEqual(events.map(event => event.seq));
    expect(useOrchestrationStore.getState().hasEarlierEventsByItem['item-1']).toBeUndefined();
  });

  it('loads earlier activity from an M10 host that only serves forward pages', async () => {
    activateSurface('legacy-peer');
    const history = Array.from({ length: 5 }, (_, index) => ({
      id: `event-${index + 1}`, itemId: 'item-1', seq: index + 1, kind: 'comment',
      author: 'owner', body: `Reply ${index + 1}`, createdAt: '2026-01-01T00:01:00.000Z',
    }));
    const invoke = vi.spyOn(api, 'invoke').mockImplementation(async (_command, args) => {
      const { after = 0, limit } = args.request;
      const remaining = history.filter(event => event.seq > after);
      const events = remaining.slice(0, limit);
      return { events, nextCursor: remaining.length > limit ? events.at(-1)?.seq : null };
    });
    try {
      const newest = await orchestrationApi.itemEvents({ itemId: 'item-1', limit: 2 });
      expect(newest).toEqual({ events: history.slice(3), nextCursor: '4' });
      const earlier = await orchestrationApi.itemEvents({ itemId: 'item-1', limit: 2, before: newest.nextCursor });
      expect(earlier).toEqual({ events: history.slice(1, 3), nextCursor: '2' });
      const first = await orchestrationApi.itemEvents({ itemId: 'item-1', limit: 2, before: earlier.nextCursor });
      expect(first).toEqual({ events: history.slice(0, 1) });
    } finally {
      invoke.mockRestore();
      activateSurface(LOCAL_SURFACE_ID);
    }
  });
});
