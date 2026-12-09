import { daemonSdk, type DaemonEventStream, type SessionBackfillReconciler } from '@/daemon-sdk';
import type { TurnQueueItem } from '@/daemon-sdk/types/chat';
import type { SessionInteractionSnapshot } from '@/daemon-sdk/types/session';
import {
  useChatInteractionStore,
  type PendingPermissionItem,
} from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';
import { StreamBufferPool, type StreamBufferPoolOptions } from './streamBufferPool';
import {
  asRecord,
  parsePermissionRecord,
  parseTextChunkPayload,
  parseToolEventPayload,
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
  'agentic://model-round-completed',
  'agentic://text-chunk',
  'agentic://tool-event',
  'agentic://tool-confirmation-required',
  'flint://kernel-permission-requested',
  'agentic://token-usage-updated',
  'agentic://dialog-queue-updated',
] as const;

export class ChatStreamCoordinator {
  private readonly events: DaemonEventStream;
  private readonly backfill: SessionBackfillReconciler;
  private readonly bufferPool: StreamBufferPool;
  private readonly scheduler: StreamFrameScheduler;
  private readonly cleanups: Array<() => void> = [];
  private refCount = 0;
  private started = false;
  private lastConnectionState = 'ready';

  constructor(options: ChatStreamCoordinatorOptions = {}) {
    this.events = options.events ?? daemonSdk.events;
    this.backfill = options.backfill ?? daemonSdk.backfill;
    this.bufferPool = new StreamBufferPool(options.bufferPoolOptions);
    this.scheduler = new StreamFrameScheduler({
      clock: options.clock,
      onFlush: () => this.flushBufferToStore(),
    });
  }

  start(): () => void {
    this.refCount += 1;
    let released = false;
    const release = () => {
      if (released) return;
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
    this.scheduler.reset();
    this.lastConnectionState = this.events.getConnectionState();

    for (const eventName of STREAM_EVENT_NAMES) {
      this.cleanups.push(
        this.events.listen(eventName, payload => {
          this.handleEvent(eventName, payload);
        }),
      );
    }

    this.cleanups.push(
      this.events.onLagged(payload => {
        if (payload.sessionId) {
          void this.reconcileSession(payload.sessionId);
          return;
        }
        this.reconcileAllTrackedSessions();
      }),
    );

    this.cleanups.push(
      this.events.onStateChange(nextState => {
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
    const payload = asRecord(rawPayload);
    if (!payload) return;

    const sessionId = readStr(payload, 'sessionId', 'session_id');
    const streamId = readStr(payload, 'streamId', 'stream_id');
    const cursor = readNum(payload, 'cursor', 'seq');
    if (sessionId && streamId && cursor !== undefined) {
      useChatStreamStore.getState().setWatermark(sessionId, streamId, cursor);
    }

    switch (eventName) {
      case 'agentic://dialog-turn-started': {
        if (!sessionId) return;
        const turnId = readStr(payload, 'turnId', 'turn_id');
        if (!turnId) return;
        const clientTurnId = readStr(payload, 'clientTurnId', 'client_turn_id');
        if (clientTurnId) {
          useChatStreamStore.getState().claimOptimisticTurn(sessionId, clientTurnId, turnId);
        }
        useChatStreamStore.getState().ensureTurn({
          sessionId,
          turnId,
          userText: readStr(
            payload,
            'userInput',
            'user_input',
            'originalUserInput',
            'original_user_input',
            'userText',
            'user_text',
            'content',
          ),
          status: 'streaming',
        });
        break;
      }

      case 'agentic://text-chunk': {
        if (!sessionId) return;
        const parsed = parseTextChunkPayload(payload, sessionId);
        if (!parsed) return;
        if (parsed.delta.length > 0) {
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
        if (!sessionId) return;
        const patch = parseToolEventPayload(payload, sessionId);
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

      case 'agentic://dialog-turn-completed':
      case 'agentic://dialog-turn-cancelled':
      case 'agentic://dialog-turn-failed':
      case 'agentic://dialog-turn-recovered': {
        if (!sessionId) return;
        this.scheduler.flushNow();
        const turnId = readStr(payload, 'turnId', 'turn_id');
        if (!turnId) return;
        this.bufferPool.evictTurn(sessionId, turnId);
        const status =
          eventName === 'agentic://dialog-turn-completed' ||
          eventName === 'agentic://dialog-turn-recovered'
            ? 'completed'
            : eventName === 'agentic://dialog-turn-cancelled'
              ? 'cancelled'
              : 'failed';
        const errorMsg = readStr(payload, 'error', 'message', 'reason');
        useChatStreamStore.getState().setTurnStatus(sessionId, turnId, status, errorMsg);
        break;
      }

      case 'agentic://tool-confirmation-required':
      case 'flint://kernel-permission-requested': {
        const parsed = parsePermissionRecord(payload, sessionId);
        if (!parsed) return;
        useChatInteractionStore.getState().enqueuePermission(parsed);
        useChatStreamStore.getState().setSessionPhase(parsed.sessionId, 'waiting_approval');
        break;
      }

      case 'agentic://token-usage-updated': {
        if (!sessionId) return;
        const inputTokens = readNum(payload, 'inputTokens', 'input_tokens') ?? 0;
        const outputTokens = readNum(payload, 'outputTokens', 'output_tokens') ?? 0;
        const cachedTokens = readNum(payload, 'cachedTokens', 'cached_tokens');
        const contextLimit = readNum(
          payload,
          'maxContextTokens',
          'max_context_tokens',
          'contextLimit',
          'context_limit',
        );
        useChatStreamStore.getState().setSessionUsage(sessionId, {
          inputTokens,
          outputTokens,
          cachedTokens,
          contextLimit,
        });
        break;
      }

      case 'agentic://dialog-queue-updated': {
        if (!sessionId || !Array.isArray(payload.queue)) return;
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
    await this.backfill.reconcile(sessionId, {
      getWatermark: sid => {
        const slice = useChatStreamStore.getState().sessionsById[sid];
        if (!slice?.streamId) return null;
        return { streamId: slice.streamId, cursor: slice.cursor };
      },
      applyDelta: (sid, delta) => {
        useChatStreamStore.getState().setWatermark(sid, delta.streamId, delta.cursor);
        for (const evt of delta.events) {
          this.handleEvent(evt.eventName, { ...evt.payload, sessionId: sid });
        }
        this.scheduler.flushNow();
        this.applyInteractionSnapshot(sid, delta.interactionSnapshot ?? null);
      },
      applySnapshot: (sid, view) => {
        this.bufferPool.clearSession(sid);
        useChatStreamStore.getState().applyRestoredView(view);
        this.applyInteractionSnapshot(sid, view.interactionSnapshot ?? null);
      },
    });
  }

  private applyInteractionSnapshot(
    sessionId: string,
    snapshot: SessionInteractionSnapshot | null,
  ): void {
    if (!snapshot) return;
    const items: PendingPermissionItem[] = [];
    for (const raw of snapshot.pendingPermissions ?? []) {
      const parsed = parsePermissionRecord(raw, sessionId);
      if (parsed) items.push(parsed);
    }
    useChatInteractionStore.getState().syncSessionPermissions(sessionId, items);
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
