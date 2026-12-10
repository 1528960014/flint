import { applySessionView } from './sessionInteractions';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonEventStream, SessionBackfillReconciler } from '@/daemon-sdk';
import type { RestoredSessionView, SessionEventBackfillResult } from '@/daemon-sdk/types/session';
import { useChatInteractionStore } from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';
import { ChatStreamCoordinator } from './streamCoordinator';

const get = useChatStreamStore.getState;
const interactions = useChatInteractionStore.getState;
const base = { sessionId: 's', turnId: 't', roundId: 'r' };
const text = 'agentic://text-chunk';
const completed = 'agentic://dialog-turn-completed';
const tool = 'agentic://tool-event';
const request = { ...base, requestId: 'p', callId: 'p', toolCallId: 'p', toolName: 'Read',
  description: 'Read README', resources: ['README.md'], createdAtMs: 123,
  source: { kind: 'tool_call', identity: 'flint_kernel' },
  displayMetadata: { description: 'Read README', toolName: 'Read' } };

function live(cursor: number, fields: Record<string, unknown> = {}, stream = 'a') {
  return { ...base, ...fields, __openbitfunRuntimeStreamId: stream, __openbitfunRuntimeEventCursor: cursor };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function setup(load: () => Promise<SessionEventBackfillResult>, restore = async (): Promise<RestoredSessionView> => {
  throw new Error('Unexpected snapshot');
}) {
  const events = new DaemonEventStream({ getBridge: () => null });
  const backfill = new SessionBackfillReconciler({ loadEventBackfill: load, restoreView: restore });
  const coordinator = new ChatStreamCoordinator({ events, backfill });
  return { events, coordinator };
}
beforeEach(() => { get().resetAll(); interactions().resetAll(); });

describe('daemon stream recovery', () => {
  it('applies a cursorless RPC interval once, then releases only uncovered live tokens', async () => {
    const reply = deferred<SessionEventBackfillResult>();
    const load = vi.fn(() => reply.promise);
    const { coordinator } = setup(load);
    coordinator.start();
    coordinator.handleEvent(text, live(1, { text: 'A' }));
    const first = coordinator.reconcileSession('s');
    const second = coordinator.reconcileSession('s');
    coordinator.handleEvent(text, live(3, { text: 'C' }));
    coordinator.handleEvent(text, live(4, { text: 'D' }));
    reply.resolve({ kind: 'delta', streamId: 'a', cursor: 3, events: [
      { eventName: text, payload: { ...base, text: 'B' } },
      { eventName: text, payload: { ...base, text: 'C' } },
    ] });
    await Promise.all([first, second]);
    expect(load).toHaveBeenCalledTimes(1);
    coordinator.handleEvent(text, live(4, { text: 'D' }));
    await coordinator.reconcileSession('s'); // stale response ending at 3, now at 4
    expect(get().itemsById['r:assistant_text']?.text).toBe('ABCD');
    expect(get().sessionsById.s?.cursor).toBe(4);
    coordinator.stop();
  });

  it('takes finalText from the live completion without appending a second answer or reopening tools', async () => {
    const reply = deferred<SessionEventBackfillResult>();
    const { coordinator } = setup(() => reply.promise);
    coordinator.start();
    coordinator.handleEvent('agentic://model-round-started', live(1));
    coordinator.handleEvent(text, live(2, { text: 'final' }));
    coordinator.handleEvent(tool, live(3, { toolEvent: {
      tool_id: 'read', tool_name: 'Read', event_type: 'Completed', result: { output: 'file' },
    } }));
    const task = coordinator.reconcileSession('s');
    coordinator.handleEvent(completed, live(4, { finalText: 'final answer', success: true }));
    reply.resolve({ kind: 'delta', streamId: 'a', cursor: 4, events: [
      { eventName: completed, payload: { ...base, success: true } }, // journal omits finalText
    ] });
    await task;
    coordinator.handleEvent(text, { ...base, text: 'late' });
    coordinator.handleEvent(tool, { ...base, toolEvent: { tool_id: 'read', event_type: 'Progress' } });
    coordinator.flushNow();
    expect(get().roundsById.r?.itemIds).toEqual(['r:assistant_text', 'r:tool:read']);
    expect(get().itemsById['r:assistant_text']).toMatchObject({ text: 'final answer', status: 'completed' });
    expect(get().itemsById['r:tool:read']).toMatchObject({ status: 'completed', toolOutput: { output: 'file' } });
    expect(get().sessionsById.s?.phase).toBe('idle');
    coordinator.stop();
  });

  it('restores a terminal journal containing text/tools absent on disk, without duplicating persisted cards', async () => {
    const reply = deferred<RestoredSessionView>();
    const { coordinator } = setup(async () => ({ kind: 'snapshotRequired' }), () => reply.promise);
    coordinator.start();
    get().setWatermark('s', 'old-process', 90);
    const task = coordinator.reconcileSession('s');
    coordinator.handleEvent(text, live(91, { text: 'obsolete' }, 'old-process'));
    reply.resolve({ sessionId: 's', turns: [{ turnId: 't', status: 'completed', modelRounds: [
      { id: 'r', toolItems: [{ id: 'stored', toolName: 'Read', toolCall: { id: 'read' },
        toolResult: { success: true, result: { output: 'persisted' } } }] },
    ] }], runtimeEventSnapshot: { sessionId: 's', streamId: 'new-process', cursor: 3,
      activeTurnId: 't', events: [
        { eventName: text, payload: { ...base, text: 'restored answer' } },
        { eventName: tool, payload: { ...base, toolEvent: { event_type: 'Completed', tool_id: 'read', tool_name: 'Read', result: 'mirror' } } },
        { eventName: completed, payload: base },
      ] }, interactionSnapshot: { sessionId: 's', permissions: { revision: 7, requests: [request] } } });
    await task;
    expect(get().sessionsById.s).toMatchObject({ streamId: 'new-process', cursor: 3, phase: 'waiting_approval' });
    expect(get().turnsById.t?.status).toBe('completed');
    expect(get().roundsById.r?.itemIds).toEqual(['stored', 'r:assistant_text']);
    expect(get().itemsById.stored?.toolOutput).toEqual({ output: 'persisted' });
    expect(get().itemsById['r:assistant_text']).toMatchObject({ text: 'restored answer', status: 'completed' });
    expect(interactions().pendingPermissionsById.p).toMatchObject({ requestId: 'p', createdAt: 123 });
    coordinator.stop();
  });

  it('uses the real permission list on ordinary history restore; missing is not authoritative empty', () => {
    interactions().enqueuePermission({ requestId: 'other', sessionId: 'other', toolName: 'Read', createdAt: 0 });
    const snapshot = { sessionId: 's', permissions: { revision: 3, requests: [request, { ...request, sessionId: 'foreign', requestId: 'x' }] },
      pendingPermissions: [{ requestId: 'stale', sessionId: 's' }] };
    applySessionView({ sessionId: 's', turns: [], interactionSnapshot: snapshot });
    expect(interactions().permissionOrder).toEqual(['other', 'p']);
    expect(get().sessionsById.s?.phase).toBe('waiting_approval');
    applySessionView({ sessionId: 's', turns: [], interactionSnapshot: { sessionId: 's' } });
    expect(interactions().pendingPermissionsById.p?.description).toBe('Read README');
    applySessionView({ sessionId: 's', turns: [], interactionSnapshot: {
      ...snapshot, permissions: { revision: 4, requests: [] },
    } });
    expect(interactions().permissionOrder).toEqual(['other']);
    expect(get().sessionsById.s?.phase).toBe('idle');
  });

  it('does not roll buffered text back after history hydration or after a stop/start boundary', () => {
    const coordinator = new ChatStreamCoordinator();
    coordinator.start();
    coordinator.handleEvent(text, live(1, { text: 'partial' }));
    applySessionView({ sessionId: 's', turns: [], runtimeEventSnapshot: { sessionId: 's', streamId: 'a', cursor: 3,
      activeTurnId: 't', events: [{ eventName: text, payload: { ...base, text: 'partial + missed' } }] } });
    coordinator.handleEvent(text, live(4, { text: '!' }));
    coordinator.stop(); // commits accepted tokens before releasing the buffer
    coordinator.start();
    coordinator.handleEvent(text, live(5, { text: '?' }));
    coordinator.flushNow();
    expect(get().itemsById['r:assistant_text']?.text).toBe('partial + missed!?');
    coordinator.stop();
  });

  it('keeps unflushed live text when the restored runtime snapshot is behind the local cursor', async () => {
    const { coordinator } = setup(async () => ({ kind: 'snapshotRequired' }), async () => ({
      sessionId: 's', turns: [], runtimeEventSnapshot: { sessionId: 's', streamId: 'a', cursor: 1, activeTurnId: 't', events: [] },
    }));
    coordinator.start();
    try {
      coordinator.handleEvent(text, live(2, { text: 'pending' }));
      const recovery = coordinator.reconcileSession('s');
      coordinator.handleEvent(text, live(3, { text: '!' }));
      await recovery;
      expect(get().sessionsById.s?.cursor).toBe(3);
      expect(get().itemsById['r:assistant_text']?.text).toBe('pending!');
    } finally {
      coordinator.stop();
    }
  });

  it('isolates generations even if an aborted snapshot resolves after restart and an old release fires', async () => {
    const obsolete = deferred<RestoredSessionView>();
    const restore = vi.fn(() => obsolete.promise);
    const load = vi.fn<() => Promise<SessionEventBackfillResult>>()
      .mockResolvedValueOnce({ kind: 'snapshotRequired' })
      .mockResolvedValueOnce({ kind: 'delta', streamId: 'a', cursor: 2, events: [
        { eventName: text, payload: { ...base, text: 'new' } },
      ] });
    const { coordinator, events } = setup(load, restore);
    const listen = vi.spyOn(events, 'listen');
    const oldRelease = coordinator.start();
    const oldListener = listen.mock.calls.find(([name]) => name === text)![1];
    get().setWatermark('s', 'a', 1);
    const oldTask = coordinator.reconcileSession('s');
    await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce());
    coordinator.stop();
    coordinator.start();
    oldRelease();
    await coordinator.reconcileSession('s');
    oldListener(live(9, { text: 'zombie' }));
    obsolete.resolve({ sessionId: 's', turns: [], streamId: 'dead', cursor: 0 });
    await oldTask;
    expect(get().sessionsById.s).toMatchObject({ streamId: 'a', cursor: 2 });
    expect(get().itemsById['r:assistant_text']?.text).toBe('new');
    coordinator.stop();
  });

  it('reports background backfill rejection without an unhandled promise or a post-stop error', async () => {
    const pending = deferred<SessionEventBackfillResult>();
    const load = vi.fn(() => pending.promise).mockRejectedValueOnce(new Error('journal unavailable'));
    const { coordinator, events } = setup(load);
    coordinator.start();
    get().setWatermark('s', 'a', 1);
    events.setConnectionState('recovering');
    events.setConnectionState('ready');
    await vi.waitFor(() => expect(get().errorBySession.s).toBe('journal unavailable'));
    const task = coordinator.reconcileSession('s');
    coordinator.stop();
    pending.reject(new Error('stale failure'));
    await task;
    expect(get().errorBySession.s).toBe('journal unavailable');
  });

  it('consumes scoped Flint queue receipts and asked/replied/cancelled permission envelopes', () => {
    const coordinator = new ChatStreamCoordinator();
    const prompt = { id: 'q', sessionId: 's', content: 'run', createdAt: 'now', status: 'pending', mode: 'queue' };
    coordinator.handleEvent('flint://turn-queue-updated', [prompt]);
    expect(get().sessionsById.s?.queue).toEqual([prompt]);
    coordinator.handleEvent('flint://turn-queue-updated', [{ ...prompt, status: 'cancelled' }]);
    expect(get().sessionsById.s?.queue).toEqual([]);
    for (const event of ['replied', 'cancelled']) {
      coordinator.handleEvent('permission://event', { event: 'asked', request });
      coordinator.handleEvent('permission://event', { event, requestId: 'p' });
      expect(interactions().permissionOrder).toEqual([]);
      expect(get().sessionsById.s?.phase).toBe('idle');
    }
    coordinator.stop();
  });
});
