import { normalizeStandaloneChunk } from '../chat-engine/newlineNormalizer';
import type {
  NormalizedChatItem,
  NormalizedRound,
  NormalizedTurn,
  SessionStreamSlice,
} from '../contracts/chat';
import {
  createEmptySessionSlice,
  phaseFromTurnStatus,
  type NormalizedChatEntities,
} from '../chat-engine/turnReducer';

export function reduceClaimOptimisticTurn(
  state: NormalizedChatEntities,
  sessionId: string,
  clientTurnId: string,
  serverTurnId: string,
): Partial<NormalizedChatEntities> | null {
  const slice = state.sessionsById[sessionId];
  const optimistic = state.turnsById[clientTurnId];
  if (!slice || !optimistic) return null;

  const nextTurns = { ...state.turnsById };
  delete nextTurns[clientTurnId];
  const existingServer = nextTurns[serverTurnId];
  nextTurns[serverTurnId] = {
    ...optimistic,
    ...(existingServer ?? {}),
    turnId: serverTurnId,
    clientTurnId,
    userItemId: optimistic.userItemId,
    roundIds: Array.from(
      new Set([...optimistic.roundIds, ...(existingServer?.roundIds ?? [])]),
    ),
  };

  const nextItems = { ...state.itemsById };
  const userItem = nextItems[optimistic.userItemId];
  if (userItem) {
    nextItems[optimistic.userItemId] = { ...userItem, turnId: serverTurnId };
  }

  const dedupedTurnIds: string[] = [];
  for (const id of slice.turnIds) {
    const mapped = id === clientTurnId ? serverTurnId : id;
    if (!dedupedTurnIds.includes(mapped)) dedupedTurnIds.push(mapped);
  }
  if (!dedupedTurnIds.includes(serverTurnId)) dedupedTurnIds.push(serverTurnId);

  return {
    sessionsById: {
      ...state.sessionsById,
      [sessionId]: { ...slice, turnIds: dedupedTurnIds },
    },
    turnsById: nextTurns,
    itemsById: nextItems,
  };
}

export function reduceTurnStatusChange(
  state: NormalizedChatEntities & { errorBySession: Record<string, string | null> },
  sessionId: string,
  turnId: string,
  status: NormalizedTurn['status'],
  errorMessage?: string,
  finalText?: string,
): Partial<NormalizedChatEntities & { errorBySession: Record<string, string | null> }> {
  const slice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
  const turn = state.turnsById[turnId];
  const nextItems = { ...state.itemsById };
  const nextRounds = { ...state.roundsById };
  const terminal =
    status === 'completed' ||
    status === 'cancelled' ||
    status === 'failed' ||
    status === 'interrupted';

  let updatedRoundIds = turn?.roundIds ?? [];
  if (turn && terminal) {
    const resolvedStatus =
      status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'cancelled';
    for (const roundId of turn.roundIds) {
      const round = nextRounds[roundId];
      if (!round) continue;
      nextRounds[roundId] = { ...round, status: resolvedStatus };
      for (const itemId of round.itemIds) {
        const item = nextItems[itemId];
        if (item && item.status === 'streaming') {
          nextItems[itemId] = { ...item, status: resolvedStatus, updatedAt: Date.now() };
        }
      }
    }
    // kernel.rs may deliver the answer only on completion. It describes the
    // final model round, not another delta and not the turn's thinking/tools.
    if (status === 'completed' && finalText) {
      const roundId = updatedRoundIds.at(-1) ?? `${turnId}:r0`;
      const round = nextRounds[roundId] ?? { turnId, roundId, status: 'completed', itemIds: [] };
      const texts = round.itemIds.map(id => nextItems[id]).filter(item => item?.kind === 'assistant_text');
      const last = texts.at(-1);
      const answer = normalizeStandaloneChunk(finalText);
      if (!last) {
        const itemId = `${roundId}:assistant_text`;
        const now = Date.now();
        nextItems[itemId] = { itemId, turnId, roundId, kind: 'assistant_text', text: answer,
          status: 'completed', createdAt: now, updatedAt: now };
        nextRounds[roundId] = { ...round, itemIds: [...round.itemIds, itemId] };
        if (!updatedRoundIds.includes(roundId)) updatedRoundIds = [...updatedRoundIds, roundId];
      } else {
        const painted = texts.map(item => item?.text ?? '').join('');
        if (!painted.startsWith(answer)) {
          const prefix = painted.slice(0, painted.length - last.text.length);
          // Preserve distinct earlier segments, including tool-interleaved ones.
          const text = answer.startsWith(prefix) ? answer.slice(prefix.length) : answer;
          nextItems[last.itemId] = { ...last, text, updatedAt: Date.now() };
        }
      }
    }
    if (status === 'failed' && errorMessage) {
      const errRoundId = `${turnId}:error`;
      const errItemId = `${turnId}:error-card`;
      if (!updatedRoundIds.includes(errRoundId)) {
        updatedRoundIds = [...updatedRoundIds, errRoundId];
      }
      nextRounds[errRoundId] = {
        roundId: errRoundId,
        turnId,
        itemIds: [errItemId],
        status: 'failed',
      };
      nextItems[errItemId] = {
        itemId: errItemId,
        turnId,
        roundId: errRoundId,
        kind: 'error_card',
        status: 'failed',
        text: errorMessage,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
    }
  }

  return {
    sessionsById: {
      ...state.sessionsById,
      [sessionId]: { ...slice, phase: slice.turnIds.at(-1) === turnId ? phaseFromTurnStatus(status) : slice.phase },
    },
    turnsById: turn
      ? {
          ...state.turnsById,
          [turnId]: {
            ...turn,
            status,
            roundIds: updatedRoundIds,
            completedAt: terminal ? Date.now() : turn.completedAt,
          },
        }
      : state.turnsById,
    roundsById: nextRounds,
    itemsById: nextItems,
    errorBySession:
      status === 'failed' && errorMessage
        ? { ...state.errorBySession, [sessionId]: errorMessage }
        : state.errorBySession,
  };
}

export function flattenSessionItems(
  state: {
    sessionsById: Record<string, SessionStreamSlice>;
    turnsById: Record<string, NormalizedTurn>;
    roundsById: Record<string, NormalizedRound>;
    itemsById: Record<string, NormalizedChatItem>;
  },
  sessionId: string,
): string[] {
  const slice = state.sessionsById[sessionId];
  if (!slice) return [];
  const ordered: string[] = [];
  for (const turnId of slice.turnIds) {
    const turn = state.turnsById[turnId];
    if (!turn) continue;
    const userItem = state.itemsById[turn.userItemId];
    if (userItem && userItem.text.length > 0) ordered.push(turn.userItemId);
    for (const roundId of turn.roundIds) {
      const round = state.roundsById[roundId];
      if (!round) continue;
      for (const itemId of round.itemIds) {
        if (state.itemsById[itemId]) ordered.push(itemId);
      }
    }
  }
  return ordered;
}
