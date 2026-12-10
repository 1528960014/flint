import { usageFromEvent } from './contextUsage';
import { applySessionView, refreshInteractionPhase, syncInteractionSnapshot } from './sessionInteractions';
import { daemonSdk, type DaemonEventStream, type SessionBackfillReconciler } from '@/daemon-sdk';
import type { TurnQueueItem } from '@/daemon-sdk/types/chat';
import type { JournalEventRecord } from '@/daemon-sdk/types/session';
import { domainEventBus } from '../events/domainEventBus';
import { useChatInteractionStore } from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';
import { StreamBufferPool, type StreamBufferPoolOptions } from './streamBufferPool';
import {
  asRecord,
  eventWatermark,
  parseAcpPermission,
  parseUserQuestion,
  parsePermissionRecord,
  isFlintQueueItem,
  parseTextChunkPayload,
  parseToolEventPayload,
  terminalTurnStatus,
  readNum,
  readStr,
} from './streamEventParsers';
import { StreamFrameScheduler, type FrameSchedulerClock } from './streamFrameScheduler';

export interface ChatStreamCoordinatorOptions {
  events?: DaemonEventStream;
  backfill?: SessionBackfillReconciler;
  clock?: FrameSchedulerClock;
  bufferPoolOptions?: StreamBufferPoolOptions;
}

const STREAM_EVENT_NAMES = [
  'agentic://dialog-turn-started',
  'agentic://dialog-turn-completed',
  'agentic://dialog-turn-cancelled',
  'agentic://dialog-turn-failed',
  'agentic://dialog-turn-recovered',
  'agentic://dialog-turn-interrupted',
  'agentic://model-round-started',
  'agentic://model-round-completed',
  'agentic://text-chunk',
  'agentic://tool-event',
  'agentic://tool-confirmation-required',
  'flint://kernel-permission-requested',
  'flint-kernel://permission-request',
  'permission://event',
  'flint://turn-queue-updated',
  'backend-event-acppermissionrequest',
  'agentic://user-question-required',
  'backend-event-toolawaitinguserinput',
  'agentic://token-usage-updated',
  'agentic://acp-context-usage-updated',
  'agentic://context-compression-completed',
  'agentic://dialog-queue-updated',
] as const;

export class ChatStreamCoordinator {
  private readonly events: DaemonEventStream;
  private readonly backfill: SessionBackfillReconciler;
  private readonly bufferPool: StreamBufferPool;
  private scheduler: StreamFrameScheduler;
  private readonly clock?: FrameSchedulerClock;
  private readonly cleanups: Array<() => void> = [];
  private lifecycle = new AbortController();
  // chat_ai projects an ordered delta without a cursor on each event. Buffer live
  // delivery until that interval has been applied, rather than guessing its suffix.
  private readonly pendingLive = new Map<string, JournalEventRecord[]>();
  private refCount = 0;
  private started = false;
  private lastConnectionState = 'ready';

  constructor(options: ChatStreamCoordinatorOptions = {}) {
    this.events = options.events ?? daemonSdk.events;
    this.backfill = options.backfill ?? daemonSdk.backfill;
    this.bufferPool = new StreamBufferPool(options.bufferPoolOptions);
    this.clock = options.clock;
    this.scheduler = this.createScheduler();
  }

  private createScheduler(): StreamFrameScheduler {
    return new StreamFrameScheduler({
      clock: this.clock,
      onFlush: () => this.flushBufferToStore(),
    });
  }

  start(): () => void {
    if (this.lifecycle.signal.aborted) {
      this.lifecycle = new AbortController();
      this.scheduler = this.createScheduler();
    }
    const { signal } = this.lifecycle;
    this.refCount += 1;
    let released = false;
    const release = () => {
      if (released || signal.aborted) return;
      released = true;
      this.refCount = Math.max(0, this.refCount - 1);
      if (this.refCount === 0) {
        this.stop();
      }
    };
    if (this.started) {
      return release;
    }
    this.started = true;
    this.lastConnectionState = this.events.getConnectionState();

    // Only an accepted snapshot supersedes this session’s pending frame and cached prefix.
    this.cleanups.push(domainEventBus.on('session:historyRestored', ({ sessionId }) => this.evictSession(sessionId)));

    for (const eventName of STREAM_EVENT_NAMES) {
      this.cleanups.push(
        this.events.listen(eventName, payload => {
          if (!signal.aborted) this.handleEvent(eventName, payload);
        }),
      );
    }

    this.cleanups.push(
      this.events.onLagged(payload => {
        if (signal.aborted) return;
        if (payload.sessionId) {
          void this.reconcileSession(payload.sessionId);
          return;
        }
        this.reconcileAllTrackedSessions();
      }),
    );

    this.cleanups.push(
      this.events.onStateChange(nextState => {
        if (signal.aborted) return;
        const wasRecovering =
          this.lastConnectionState === 'recovering' ||
          this.lastConnectionState === 'disconnected';
        this.lastConnectionState = nextState;
        if (wasRecovering && nextState === 'ready') {
          this.reconcileAllTrackedSessions();
        }
      }),
    );

    return release;
  }

  stop(): void {
    this.lifecycle.abort();
    this.pendingLive.clear();
    // The watermark already covers buffered tokens; commit them before eviction.
    this.scheduler.flushNow();
    while (this.cleanups.length > 0) {
      this.cleanups.pop()?.();
    }
    this.scheduler.dispose();
    this.bufferPool.clearAll();
    this.refCount = 0;
    this.started = false;
  }

  flushNow(): void {
    this.scheduler.flushNow();
  }

  evictSession(sessionId: string): void {
    this.bufferPool.clearSession(sessionId);
  }

  evictInactiveSessions(activeSessionId: string | null): number {
    return this.bufferPool.evictInactiveSessions(activeSessionId);
  }

  getBufferedTextCount(): number {
    return this.bufferPool.getTextBufferCount();
  }

  handleEvent(eventName: string, rawPayload: unknown): void {
    if (this.lifecycle.signal.aborted) return;
    if (eventName === 'flint://turn-queue-updated' && Array.isArray(rawPayload)) {
      const queues = new Map<string, TurnQueueItem[]>();
      for (const item of rawPayload) {
        if (!isFlintQueueItem(item)) continue;
        const queue = queues.get(item.sessionId) ?? [];
        // cancel publishes the removed prompt as a receipt, including for the last item.
        if (item.status !== 'cancelled') queue.push(item);
        queues.set(item.sessionId, queue);
      }
      for (const [sid, queue] of queues) useChatStreamStore.getState().setSessionQueue(sid, queue);
      return;
    }
    const payload = asRecord(rawPayload);
    if (!payload) return;
    const sessionId = readStr(payload, 'sessionId', 'session_id') ??
      readStr(asRecord(payload.request ?? payload.value), 'sessionId');
    // replied/cancelled carry only requestId. A concurrent snapshot can introduce
    // that request for the first time, so release the reply after snapshot sync too.
    if (!sessionId && eventName === 'permission://event' &&
        (payload.event === 'replied' || payload.event === 'cancelled')) {
      for (const queue of this.pendingLive.values()) queue.push({ eventName, payload });
    }
    const pending = sessionId && this.pendingLive.get(sessionId);
    if (pending) {
      pending.push({ eventName, payload });
      return;
    }
    this.applyEvent(eventName, payload);
  }

  private applyEvent(eventName: string, payload: Record<string, unknown>): void {
    const sessionId = readStr(payload, 'sessionId', 'session_id');
    const mark = eventWatermark(payload);
    if (sessionId && mark) {
      const current = useChatStreamStore.getState().sessionsById[sessionId];
      if (current?.streamId === mark.streamId && mark.cursor <= current.cursor) return;
      useChatStreamStore.getState().setWatermark(sessionId, mark.streamId, mark.cursor);
    }

    const store = useChatStreamStore.getState();
    const turnId = readStr(payload, 'turnId', 'turn_id');
    const turn = turnId ? store.turnsById[turnId] : undefined;
    const terminal = turn && turn.status !== 'pending' && turn.status !== 'streaming';

    switch (eventName) {
      case 'agentic://dialog-turn-started': {
        if (!sessionId || !turnId || terminal) return;
        const clientTurnId = readStr(payload, 'clientTurnId', 'client_turn_id');
        if (clientTurnId) {
          useChatStreamStore.getState().claimOptimisticTurn(sessionId, clientTurnId, turnId);
        }
        useChatStreamStore.getState().ensureTurn({
          sessionId,
          turnId,
          userText: readStr(
            payload,
            'originalUserInput',
            'original_user_input',
            'userInput',
            'user_input',
            'userText',
            'user_text',
            'content',
          ),
          status: 'streaming',
        });
        break;
      }

      case 'agentic://model-round-started': {
        const roundId = readStr(payload, 'roundId', 'round_id');
        if (sessionId && turnId && roundId && !terminal) store.ensureRound(sessionId, turnId, roundId);
        break;
      }

      case 'agentic://text-chunk': {
        if (!sessionId || terminal) return;
        const parsed = parseTextChunkPayload(payload, sessionId);
        if (!parsed) return;
        const previous = store.itemsById[parsed.itemId];
        if (parsed.delta.length > 0) {
          // After stop or LRU eviction the store, not an empty buffer, owns the prefix.
          if (!this.bufferPool.hasBufferedText(parsed.itemId) && previous?.text) {
            this.bufferPool.appendTextDelta({ ...parsed, delta: previous.text });
          }
          this.bufferPool.appendTextDelta({
            sessionId: parsed.sessionId,
            turnId: parsed.turnId,
            roundId: parsed.roundId,
            itemId: parsed.itemId,
            kind: parsed.kind,
            delta: parsed.delta,
          });
        }
        if (parsed.isThinkingEnd) {
          this.bufferPool.markTextStatus(parsed.itemId, 'completed');
          this.scheduler.flushNow();
        } else {
          this.scheduler.recordToken(1);
        }
        break;
      }

      case 'agentic://tool-event': {
        if (!sessionId || terminal) return;
        const patch = parseToolEventPayload(payload, sessionId);
        const previous = store.itemsById[patch.itemId];
        if (previous && previous.status !== 'streaming' && patch.status === 'streaming') return;
        if (patch.status !== 'streaming' && useChatInteractionStore.getState().pendingQuestionsById[patch.toolCallId]?.sessionId === sessionId) {
          useChatInteractionStore.getState().removeQuestion(patch.toolCallId);
          refreshInteractionPhase(sessionId);
        }
        this.bufferPool.upsertToolEvent(patch);
        if (patch.status !== 'streaming') {
          this.scheduler.flushNow();
        } else {
          this.scheduler.recordToolUpdate();
        }
        break;
      }

      case 'agentic://model-round-completed': {
        if (!sessionId) return;
        this.scheduler.flushNow();
        const roundId = readStr(payload, 'roundId', 'round_id');
        if (roundId) {
          this.bufferPool.evictRound(sessionId, roundId);
        }
        break;
      }

      case 'agentic://dialog-turn-recovered': {
        // chat_ai advances executionGeneration on recovery; this is not completion.
        if (sessionId && turnId && (!terminal || turn.status === 'interrupted')) {
          store.ensureTurn({ sessionId, turnId, status: 'streaming' });
        }
        break;
      }

      case 'agentic://dialog-turn-completed':
      case 'agentic://dialog-turn-cancelled':
      case 'agentic://dialog-turn-failed':
      case 'agentic://dialog-turn-interrupted': {
        if (!sessionId || !turnId) return;
        this.scheduler.flushNow();
        this.bufferPool.evictTurn(sessionId, turnId);
        const status = terminalTurnStatus(eventName)!;
        if (!useChatStreamStore.getState().turnsById[turnId]) store.ensureTurn({ sessionId, turnId });
        store.setTurnStatus(sessionId, turnId, status, readStr(payload, 'error', 'message', 'reason'),
          status === 'completed' ? readStr(payload, 'finalText') : undefined);
        break;
      }

      case 'permission://event': {
        if (payload.event === 'asked') {
          const request = asRecord(payload.request);
          if (request) this.applyEvent('agentic://tool-confirmation-required', request);
        } else if (payload.event === 'replied' || payload.event === 'cancelled') {
          const id = readStr(payload, 'requestId');
          const item = id && useChatInteractionStore.getState().pendingPermissionsById[id];
          if (item && !item.acpOptions) {
            useChatInteractionStore.getState().removePermission(item.requestId);
            refreshInteractionPhase(item.sessionId);
          }
        }
        break;
      }

      case 'agentic://user-question-required':
      case 'backend-event-toolawaitinguserinput': {
        const question = parseUserQuestion(payload, sessionId);
        if (!question) return;
        useChatInteractionStore.getState().enqueueQuestion(question);
        useChatStreamStore.getState().setSessionPhase(question.sessionId, 'waiting_question');
        break;
      }

      case 'backend-event-acppermissionrequest':
      case 'agentic://tool-confirmation-required':
      case 'flint-kernel://permission-request':
      case 'flint://kernel-permission-requested': {
        const parsed = eventName === 'backend-event-acppermissionrequest'
          ? parseAcpPermission(payload) : parsePermissionRecord(payload, sessionId);
        if (!parsed) return;
        useChatInteractionStore.getState().enqueuePermission(parsed);
        useChatStreamStore.getState().setSessionPhase(parsed.sessionId, 'waiting_approval');
        break;
      }

      case 'agentic://acp-context-usage-updated':
      case 'agentic://context-compression-completed':
      case 'agentic://token-usage-updated': {
        if (!sessionId) return;
        const usage = usageFromEvent(eventName, payload);
        if (usage) store.setSessionUsage(sessionId, usage);
        break;
      }

      case 'agentic://dialog-queue-updated': {
        if (!sessionId || !Array.isArray(payload.queue) || !payload.queue.every(r => isFlintQueueItem(r) && r.sessionId === sessionId)) return;
        useChatStreamStore
          .getState()
          .setSessionQueue(sessionId, payload.queue as TurnQueueItem[]);
        break;
      }

      default:
        break;
    }
  }

  async reconcileSession(sessionId: string): Promise<void> {
    const { signal } = this.lifecycle;
    if (signal.aborted) return;
    const initialStream = useChatStreamStore.getState().sessionsById[sessionId]?.streamId;
    const queued = this.pendingLive.get(sessionId) ?? [];
    this.pendingLive.set(sessionId, queued);
    try {
      await this.backfill.reconcile(sessionId, {
        getWatermark: sid => {
          const slice = useChatStreamStore.getState().sessionsById[sid];
          return slice?.streamId ? { streamId: slice.streamId, cursor: slice.cursor } : null;
        },
        applyDelta: (sid, delta) => {
          if (signal.aborted) return;
          const store = useChatStreamStore.getState();
          const from = store.sessionsById[sid]?.cursor ?? 0;
          const contiguous = delta.events.length === delta.cursor - from;
          const live = new Map<number, JournalEventRecord>();
          for (const event of queued) {
            const mark = eventWatermark(event.payload);
            if (mark?.streamId === delta.streamId) live.set(mark.cursor, event);
          }
          for (const [index, evt] of delta.events.entries()) {
            const sidOnWire = readStr(evt.payload, 'sessionId', 'session_id');
            if (sidOnWire && sidOnWire !== sid) continue;
            const mark = eventWatermark(evt.payload);
            if (mark && mark.streamId !== delta.streamId) continue;
            const cursor = mark?.cursor ?? evt.cursor ?? readNum(evt.payload, 'cursor', 'seq') ??
              (contiguous ? from + index + 1 : undefined);
            if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor <= from || cursor > delta.cursor)) continue;
            // The projected terminal omits kernel finalText; prefer the same live
            // record if both channels delivered it, without applying the text twice.
            const overlap = cursor !== undefined ? live.get(cursor) : undefined;
            const payload = overlap?.eventName === evt.eventName ? overlap.payload : evt.payload;
            this.applyEvent(evt.eventName, { ...payload, sessionId: sid, streamId: delta.streamId, cursor });
          }
          this.scheduler.flushNow();
          store.setWatermark(sid, delta.streamId, delta.cursor);
          syncInteractionSnapshot(sid, delta.interactionSnapshot);
        },
        applySnapshot: (_sid, view) => {
          if (!signal.aborted) applySessionView(view);
        },
      }, signal);
    } catch (error) {
      if (!signal.aborted) {
        useChatStreamStore.getState().setSessionError(sessionId, error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (!signal.aborted && this.pendingLive.get(sessionId) === queued) {
        this.pendingLive.delete(sessionId);
        const currentStream = useChatStreamStore.getState().sessionsById[sessionId]?.streamId;
        for (const event of queued) {
          const mark = eventWatermark(event.payload);
          if (mark && initialStream && currentStream !== initialStream && mark.streamId === initialStream) continue;
          this.applyEvent(event.eventName, event.payload);
        }
        this.scheduler.flushNow();
      }
    }
  }

  private reconcileAllTrackedSessions(): void {
    const sessions = useChatStreamStore.getState().sessionsById;
    for (const slice of Object.values(sessions)) {
      if (slice.streamId) {
        void this.reconcileSession(slice.sessionId);
      }
    }
  }

  private flushBufferToStore(): void {
    if (!this.bufferPool.hasDirty()) return;
    const batch = this.bufferPool.drainDirty();
    useChatStreamStore.getState().applyStreamBatch(batch);
  }
}

export const chatStreamCoordinator = new ChatStreamCoordinator();
