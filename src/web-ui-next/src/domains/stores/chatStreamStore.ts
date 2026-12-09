import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import type { TurnCheckpointInfo, TurnQueueItem } from '@/daemon-sdk/types/chat';
import type { RestoredSessionView } from '@/daemon-sdk/types/session';
import type { DrainedStreamBatch } from '../chat-engine/streamBufferPool';
import {
  createEmptySessionSlice,
  phaseFromTurnStatus,
  purgeSessionTurnIds,
  reduceRestoredSessionView,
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
  applyStreamBatch(batch: DrainedStreamBatch): void;
  setTurnStatus(
    sessionId: string,
    turnId: string,
    status: NormalizedTurn['status'],
    errorMessage?: string,
  ): void;
  setSessionPhase(sessionId: string, phase: SessionStreamSlice['phase']): void;
  setSessionUsage(sessionId: string, usage: SessionUsageSummary): void;
  setSessionQueue(sessionId: string, queue: TurnQueueItem[]): void;
  setSessionCheckpoints(sessionId: string, checkpoints: TurnCheckpointInfo[]): void;
  applyRestoredView(view: RestoredSessionView): void;
  truncateAfterTurn(sessionId: string, targetTurnId: string): void;
  resetAll(): void;
}

export const useChatStreamStore = create<ChatStreamState>()(
  subscribeWithSelector(set => ({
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

    applyStreamBatch(batch) {
      if (batch.textUpdates.length === 0 && batch.toolUpdates.length === 0) return;
      set(state => reduceStreamBatch(state, batch));
    },

    setTurnStatus(sessionId, turnId, status, errorMessage) {
      set(state => reduceTurnStatusChange(state, sessionId, turnId, status, errorMessage));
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

    setSessionCheckpoints(sessionId, checkpoints) {
      set(state => {
        const slice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
        return {
          sessionsById: { ...state.sessionsById, [sessionId]: { ...slice, checkpoints } },
        };
      });
    },

    applyRestoredView(view) {
      set(state => ({
        ...reduceRestoredSessionView(state, view),
        loadingBySession: { ...state.loadingBySession, [view.sessionId]: false },
        errorBySession: { ...state.errorBySession, [view.sessionId]: null },
      }));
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
