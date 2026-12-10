import { retainVisualHistory } from './visualHistory';
import { restoreStreamEntities } from '../chat-engine/restoreStreamEntities';
import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import type { TurnCheckpointInfo, TurnQueueItem } from '@/daemon-sdk/types/chat';
import type { RestoredSessionView } from '@/daemon-sdk/types/session';
import type { DrainedStreamBatch } from '../chat-engine/streamBufferPool';
import {
  createEmptySessionSlice,
  phaseFromTurnStatus,
  purgeSessionTurnIds,
  reduceStreamBatch,
} from '../chat-engine/turnReducer';
import type {
  ChatStreamActions,
  NormalizedChatItem,
  NormalizedRound,
  NormalizedTurn,
  SessionStreamSlice,
  SessionUsageSummary,
} from '../contracts/chat';
import {
  flattenSessionItems,
  reduceClaimOptimisticTurn,
  reduceTurnStatusChange,
} from './chatStreamHelpers';

export interface ChatStreamState extends ChatStreamActions {
  sessionsById: Record<string, SessionStreamSlice>;
  turnsById: Record<string, NormalizedTurn>;
  roundsById: Record<string, NormalizedRound>;
  itemsById: Record<string, NormalizedChatItem>;
  loadingBySession: Record<string, boolean>;
  errorBySession: Record<string, string | null>;

  setSessionLoading(sessionId: string, loading: boolean): void;
  setSessionError(sessionId: string, error: string | null): void;
  addOptimisticTurn(input: {
    sessionId: string;
    clientTurnId: string;
    content: string;
    now?: number;
  }): { turnId: string; userItemId: string };
  claimOptimisticTurn(sessionId: string, clientTurnId: string, serverTurnId: string): void;
  ensureTurn(input: {
    sessionId: string;
    turnId: string;
    userText?: string;
    status?: NormalizedTurn['status'];
    now?: number;
  }): void;
  ensureRound(sessionId: string, turnId: string, roundId: string): void;
  applyStreamBatch(batch: DrainedStreamBatch): void;
  setTurnStatus(
    sessionId: string,
    turnId: string,
    status: NormalizedTurn['status'],
    errorMessage?: string,
    finalText?: string,
  ): void;
  setSessionPhase(sessionId: string, phase: SessionStreamSlice['phase']): void;
  setSessionUsage(sessionId: string, usage: SessionUsageSummary): void;
  setSessionQueue(sessionId: string, queue: TurnQueueItem[]): void;
  setSessionCheckpoints(sessionId: string, checkpoints: TurnCheckpointInfo[], conversationOnlyRewind?: boolean): void;
  retireTurns(sessionId: string, retired: string[], checkpointBoundary?: number): void;
  applyRestoredView(view: RestoredSessionView): boolean;
  truncateAfterTurn(sessionId: string, targetTurnId: string): void;
  resetAll(): void;
}

export const useChatStreamStore = create<ChatStreamState>()(
  subscribeWithSelector((set, get) => ({
    sessionsById: {},
    turnsById: {},
    roundsById: {},
    itemsById: {},
    loadingBySession: {},
    errorBySession: {},

    ensureSession(sessionId) {
      set(state => {
        if (state.sessionsById[sessionId]) return state;
        return {
          sessionsById: {
            ...state.sessionsById,
            [sessionId]: createEmptySessionSlice(sessionId),
          },
        };
      });
    },

    setSessionLoading(sessionId, loading) {
      set(state => ({
        loadingBySession: { ...state.loadingBySession, [sessionId]: loading },
      }));
    },

    setSessionError(sessionId, error) {
      set(state => ({
        errorBySession: { ...state.errorBySession, [sessionId]: error },
      }));
    },

    setWatermark(sessionId, streamId, cursor) {
      set(state => {
        const current = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
        if (current.streamId === streamId && current.cursor >= cursor) return state;
        return {
          sessionsById: {
            ...state.sessionsById,
            [sessionId]: { ...current, streamId, cursor },
          },
        };
      });
    },

    addOptimisticTurn({ sessionId, clientTurnId, content, now = Date.now() }) {
      const turnId = clientTurnId;
      const userItemId = `${turnId}:user`;
      set(state => {
        const slice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
        return {
          sessionsById: {
            ...state.sessionsById,
            [sessionId]: {
              ...slice,
              phase: 'streaming',
              turnIds: slice.turnIds.includes(turnId) ? slice.turnIds : [...slice.turnIds, turnId],
            },
          },
          turnsById: {
            ...state.turnsById,
            [turnId]: {
              turnId,
              sessionId,
              clientTurnId,
              userItemId,
              roundIds: [],
              status: 'pending',
              createdAt: now,
            },
          },
          itemsById: {
            ...state.itemsById,
            [userItemId]: {
              itemId: userItemId,
              turnId,
              kind: 'user_text',
              status: 'completed',
              text: content,
              createdAt: now,
              updatedAt: now,
            },
          },
          errorBySession: { ...state.errorBySession, [sessionId]: null },
        };
      });
      return { turnId, userItemId };
    },

    claimOptimisticTurn(sessionId, clientTurnId, serverTurnId) {
      if (!clientTurnId || !serverTurnId || clientTurnId === serverTurnId) return;
      set(state => reduceClaimOptimisticTurn(state, sessionId, clientTurnId, serverTurnId) ?? state);
    },

    ensureTurn({ sessionId, turnId, userText, status = 'streaming', now = Date.now() }) {
      set(state => {
        const slice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
        const existing = state.turnsById[turnId];
        const userItemId = existing?.userItemId ?? `${turnId}:user`;
        const nextItems = { ...state.itemsById };
        if (userText !== undefined || !nextItems[userItemId]) {
          nextItems[userItemId] = {
            itemId: userItemId,
            turnId,
            kind: 'user_text',
            status: 'completed',
            text: userText ?? nextItems[userItemId]?.text ?? '',
            createdAt: nextItems[userItemId]?.createdAt ?? now,
            updatedAt: now,
          };
        }
        return {
          sessionsById: {
            ...state.sessionsById,
            [sessionId]: {
              ...slice,
              phase: phaseFromTurnStatus(status),
              turnIds: slice.turnIds.includes(turnId) ? slice.turnIds : [...slice.turnIds, turnId],
            },
          },
          turnsById: {
            ...state.turnsById,
            [turnId]: existing
              ? { ...existing, status }
              : { turnId, sessionId, userItemId, roundIds: [], status, createdAt: now },
          },
          itemsById: nextItems,
        };
      });
    },

    ensureRound(sessionId, turnId, roundId) {
      if (!get().turnsById[turnId]) get().ensureTurn({ sessionId, turnId });
      set(state => {
        const turn = state.turnsById[turnId];
        if (!turn || turn.sessionId !== sessionId || turn.roundIds.includes(roundId)) return state;
        return {
          turnsById: { ...state.turnsById, [turnId]: { ...turn, roundIds: [...turn.roundIds, roundId] } },
          roundsById: { ...state.roundsById, [roundId]: { roundId, turnId, itemIds: [], status: 'streaming' } },
        };
      });
    },

    applyStreamBatch(batch) {
      if (batch.textUpdates.length === 0 && batch.toolUpdates.length === 0) return;
      set(state => reduceStreamBatch(state, batch));
    },

    setTurnStatus(sessionId, turnId, status, errorMessage, finalText) {
      set(state => reduceTurnStatusChange(state, sessionId, turnId, status, errorMessage, finalText));
    },

    setSessionPhase(sessionId, phase) {
      set(state => {
        const slice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
        if (slice.phase === phase) return state;
        return {
          sessionsById: { ...state.sessionsById, [sessionId]: { ...slice, phase } },
        };
      });
    },

    setSessionUsage(sessionId, usage) {
      set(state => {
        const slice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
        return {
          sessionsById: { ...state.sessionsById, [sessionId]: { ...slice, usage } },
        };
      });
    },

    setSessionQueue(sessionId, queue) {
      set(state => {
        const slice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
        return {
          sessionsById: { ...state.sessionsById, [sessionId]: { ...slice, queue } },
        };
      });
    },

    setSessionCheckpoints(sessionId, checkpoints, conversationOnlyRewind = false) {
      set(state => {
        const slice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
        return {
          sessionsById: { ...state.sessionsById, [sessionId]: { ...slice, checkpoints, conversationOnlyRewind } },
        };
      });
    },

    applyRestoredView(view) {
      const current = get().sessionsById[view.sessionId];
      const cursor = view.runtimeEventSnapshot?.cursor ?? view.cursor;
      const streamId = view.runtimeEventSnapshot?.streamId ?? view.streamId;
      if (current?.streamId && current.streamId === streamId && cursor !== undefined && cursor < current.cursor) {
        get().setSessionLoading(view.sessionId, false);
        return false;
      }
      const restored = restoreStreamEntities(get(), view);
      retainVisualHistory(view, restored.turnsById);
      set(state => ({
        ...restored,
        loadingBySession: { ...state.loadingBySession, [view.sessionId]: false },
        errorBySession: { ...state.errorBySession, [view.sessionId]: null },
      }));
      return true;
    },

    retireTurns(sessionId, ids, checkpointBoundary) {
      set(state => {
        const slice = state.sessionsById[sessionId];
        if (!slice) return state;
        const retired = new Set(ids);
        return {
          ...purgeSessionTurnIds(state, slice.turnIds.filter(id => retired.has(id))),
          sessionsById: { ...state.sessionsById, [sessionId]: {
            ...slice, phase: 'idle', turnIds: slice.turnIds.filter(id => !retired.has(id)),
            checkpoints: slice.checkpoints.filter(cp => !retired.has(cp.turnId) &&
              (checkpointBoundary === undefined || cp.turnIndex < checkpointBoundary)),
          } },
        };
      });
    },

    truncateAfterTurn(sessionId, targetTurnId) {
      set(state => {
        const slice = state.sessionsById[sessionId];
        if (!slice) return state;
        const cutIdx = slice.turnIds.indexOf(targetTurnId);
        if (cutIdx < 0) return state;
        const purged = purgeSessionTurnIds(state, slice.turnIds.slice(cutIdx + 1));
        return {
          ...purged,
          sessionsById: {
            ...state.sessionsById,
            [sessionId]: { ...slice, turnIds: slice.turnIds.slice(0, cutIdx + 1), phase: 'idle' },
          },
        };
      });
    },

    clearSession(sessionId) {
      set(state => {
        const slice = state.sessionsById[sessionId];
        if (!slice) return state;
        const nextSessions = { ...state.sessionsById };
        delete nextSessions[sessionId];
        return {
          ...purgeSessionTurnIds(state, slice.turnIds),
          sessionsById: nextSessions,
        };
      });
    },

    resetAll() {
      set({
        sessionsById: {},
        turnsById: {},
        roundsById: {},
        itemsById: {},
        loadingBySession: {},
        errorBySession: {},
      });
    },
  })),
);

export function flattenSessionItemIds(
  state: Pick<ChatStreamState, 'sessionsById' | 'turnsById' | 'roundsById' | 'itemsById'>,
  sessionId: string,
): string[] {
  return flattenSessionItems(state, sessionId);
}
