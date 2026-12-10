import { parseContextUsage } from './contextUsage';
import { parseToolInput } from './streamEventParsers';
import type { RestoredSessionView } from '@/daemon-sdk/types/session';
import type {
  NormalizedChatItem,
  NormalizedRound,
  NormalizedTurn,
  SessionStreamSlice,
} from '../contracts/chat';
import type { DrainedStreamBatch } from './streamBufferPool';

export interface NormalizedChatEntities {
  sessionsById: Record<string, SessionStreamSlice>;
  turnsById: Record<string, NormalizedTurn>;
  roundsById: Record<string, NormalizedRound>;
  itemsById: Record<string, NormalizedChatItem>;
}

export function createEmptySessionSlice(sessionId: string): SessionStreamSlice {
  return {
    sessionId,
    streamId: null,
    cursor: 0,
    turnIds: [],
    phase: 'idle',
    usage: null,
    queue: [],
    checkpoints: [],
  };
}

export function phaseFromTurnStatus(
  status: NormalizedTurn['status'],
): SessionStreamSlice['phase'] {
  if (status === 'pending' || status === 'streaming') return 'streaming';
  if (status === 'failed') return 'error';
  return 'idle';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readStr(rec: Record<string, unknown> | null, ...keys: string[]): string | undefined {
  if (!rec) return undefined;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

export function purgeSessionTurnIds(
  entities: Pick<NormalizedChatEntities, 'turnsById' | 'roundsById' | 'itemsById'>,
  turnIdsToRemove: readonly string[],
): Pick<NormalizedChatEntities, 'turnsById' | 'roundsById' | 'itemsById'> {
  const nextTurns = { ...entities.turnsById };
  const nextRounds = { ...entities.roundsById };
  const nextItems = { ...entities.itemsById };

  for (const tid of turnIdsToRemove) {
    const turn = nextTurns[tid];
    if (!turn) continue;
    delete nextItems[turn.userItemId];
    for (const rid of turn.roundIds) {
      const round = nextRounds[rid];
      if (round) {
        for (const iid of round.itemIds) delete nextItems[iid];
        delete nextRounds[rid];
      }
    }
    delete nextTurns[tid];
  }

  return { turnsById: nextTurns, roundsById: nextRounds, itemsById: nextItems };
}

export function reduceStreamBatch(
  state: NormalizedChatEntities,
  batch: DrainedStreamBatch,
): NormalizedChatEntities {
  const nextSessions = { ...state.sessionsById };
  const nextTurns = { ...state.turnsById };
  const nextRounds = { ...state.roundsById };
  const nextItems = { ...state.itemsById };

  const ensureAncestry = (
    sessionId: string,
    turnId: string,
    roundId: string,
    itemId: string,
    timestamp: number,
  ) => {
    const slice = nextSessions[sessionId] ?? createEmptySessionSlice(sessionId);
    if (!slice.turnIds.includes(turnId)) {
      nextSessions[sessionId] = {
        ...slice,
        phase: 'streaming',
        turnIds: [...slice.turnIds, turnId],
      };
    } else if (slice.phase === 'idle') {
      nextSessions[sessionId] = { ...slice, phase: 'streaming' };
    } else {
      nextSessions[sessionId] = slice;
    }

    let turn = nextTurns[turnId];
    if (!turn) {
      const userItemId = `${turnId}:user`;
      if (!nextItems[userItemId]) {
        nextItems[userItemId] = {
          itemId: userItemId,
          turnId,
          kind: 'user_text',
          status: 'completed',
          text: '',
          createdAt: timestamp,
          updatedAt: timestamp,
        };
      }
      turn = {
        turnId,
        sessionId,
        userItemId,
        roundIds: [],
        status: 'streaming',
        createdAt: timestamp,
      };
    }
    if (!turn.roundIds.includes(roundId)) {
      turn = { ...turn, status: 'streaming', roundIds: [...turn.roundIds, roundId] };
    }
    nextTurns[turnId] = turn;

    const round = nextRounds[roundId] ?? {
      roundId,
      turnId,
      itemIds: [],
      status: 'streaming' as const,
    };
    nextRounds[roundId] = round.itemIds.includes(itemId)
      ? round
      : { ...round, itemIds: [...round.itemIds, itemId] };
  };

  for (const entry of batch.textUpdates) {
    const roundId = entry.roundId ?? `${entry.turnId}:r0`;
    ensureAncestry(entry.sessionId, entry.turnId, roundId, entry.itemId, entry.updatedAt);
    nextItems[entry.itemId] = {
      itemId: entry.itemId,
      turnId: entry.turnId,
      roundId,
      kind: entry.kind,
      status: entry.status,
      text: entry.text,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  for (const patch of batch.toolUpdates) {
    const roundId = patch.roundId ?? `${patch.turnId}:r0`;
    ensureAncestry(patch.sessionId, patch.turnId, roundId, patch.itemId, patch.updatedAt);
    const prev = nextItems[patch.itemId];
    nextItems[patch.itemId] = {
      itemId: patch.itemId,
      turnId: patch.turnId,
      roundId,
      kind: 'tool_call',
      status: patch.status,
      text: patch.text ?? prev?.text ?? '',
      toolCallId: patch.toolCallId,
      toolName: patch.toolName,
      toolInput: patch.toolInput ?? prev?.toolInput,
      toolOutput: patch.toolOutput !== undefined ? patch.toolOutput : prev?.toolOutput,
      durationMs: patch.durationMs ?? prev?.durationMs,
      createdAt: prev?.createdAt ?? patch.updatedAt,
      updatedAt: patch.updatedAt,
    };
  }

  // Tool and text updates are buffered separately. Only order the newly
  // appended suffix; never move a card already painted in a previous frame.
  if (batch.itemOrder && batch.textUpdates.length && batch.toolUpdates.length) {
    const byRound = new Map<string, string[]>();
    for (const id of batch.itemOrder) {
      const roundId = nextItems[id]?.roundId;
      if (!roundId || state.itemsById[id]) continue;
      const suffix = byRound.get(roundId) ?? [];
      suffix.push(id); byRound.set(roundId, suffix);
    }
    for (const [rid, suffix] of byRound) {
      const round = nextRounds[rid]!;
      nextRounds[rid] = { ...round, itemIds: [...(state.roundsById[rid]?.itemIds ?? []), ...suffix] };
    }
  }

  return {
    sessionsById: nextSessions,
    turnsById: nextTurns,
    roundsById: nextRounds,
    itemsById: nextItems,
  };
}

export function reduceRestoredSessionView(
  state: NormalizedChatEntities,
  view: RestoredSessionView,
): NormalizedChatEntities {
  const { sessionId } = view;
  const prevSlice = state.sessionsById[sessionId] ?? createEmptySessionSlice(sessionId);
  const purged = purgeSessionTurnIds(state, prevSlice.turnIds);
  const nextTurns = purged.turnsById;
  const nextRounds = purged.roundsById;
  const nextItems = purged.itemsById;

  const turnIds: string[] = [];
  const now = Date.now();

  for (let i = 0; i < (view.turns?.length ?? 0); i += 1) {
    const rawTurn = asRecord(view.turns[i]);
    if (!rawTurn) continue;
    const turnId = readStr(rawTurn, 'turnId', 'turn_id', 'id') ?? `${sessionId}:t${i}`;
    turnIds.push(turnId);

    const userMessageRec = asRecord(rawTurn.userMessage ?? rawTurn.user_message);
    const userText =
      readStr(userMessageRec, 'content', 'text') ??
      readStr(rawTurn, 'userText', 'user_text', 'prompt') ??
      '';
    const userItemId = `${turnId}:user`;
    const createdAt =
      typeof rawTurn.createdAt === 'number'
        ? rawTurn.createdAt
        : typeof rawTurn.startTime === 'number'
          ? rawTurn.startTime
          : now;

    nextItems[userItemId] = {
      itemId: userItemId,
      turnId,
      kind: 'user_text',
      status: 'completed',
      text: userText,
      createdAt,
      updatedAt: createdAt,
    };

    const roundIds: string[] = [];
    const rawRounds = Array.isArray(rawTurn.modelRounds)
      ? rawTurn.modelRounds
      : Array.isArray(rawTurn.rounds)
        ? rawTurn.rounds
        : [];

    for (let r = 0; r < rawRounds.length; r += 1) {
      const rawRound = asRecord(rawRounds[r]);
      if (!rawRound) continue;
      const roundId = readStr(rawRound, 'id', 'roundId', 'round_id') ?? `${turnId}:r${r}`;
      roundIds.push(roundId);
      const itemIds: string[] = [];
      const pushRoundItem = (
        rawItem: Record<string, unknown>,
        fallbackId: string,
        fallbackKind: NormalizedChatItem['kind'],
      ) => {
        const itemId = readStr(rawItem, 'id', 'itemId') ?? fallbackId;
        const rawType = readStr(rawItem, 'type', 'kind');
        const kind: NormalizedChatItem['kind'] =
          rawType === 'thinking'
            ? 'thinking'
            : rawType === 'tool' || rawType === 'tool_call'
              ? 'tool_call'
              : rawType === 'error' || rawType === 'error_card'
                ? 'error_card'
                : rawType === 'assistant_text' || rawType === 'text'
                  ? 'assistant_text'
                  : fallbackKind;
        const toolCallRec = asRecord(rawItem.toolCall ?? rawItem.tool_call);
        const toolResultRec = asRecord(rawItem.toolResult ?? rawItem.tool_result);
        const timestamp =
          typeof rawItem.timestamp === 'number'
            ? rawItem.timestamp
            : typeof rawItem.startTime === 'number'
              ? rawItem.startTime
              : createdAt;
        itemIds.push(itemId);
        nextItems[itemId] = {
          itemId,
          turnId,
          roundId,
          kind,
          status:
            toolResultRec?.success === false || rawItem.status === 'failed'
              ? 'failed'
              : 'completed',
          text:
            readStr(rawItem, 'content', 'text', 'summary', 'aiIntent', 'ai_intent') ??
            readStr(toolResultRec, 'error') ??
            '',
          toolCallId:
            readStr(rawItem, 'toolCallId', 'tool_call_id', 'callId') ?? readStr(toolCallRec, 'id'),
          toolName: readStr(rawItem, 'effectiveToolName', 'effective_tool_name', 'toolName', 'tool_name', 'name') ??
            readStr(toolCallRec, 'name', 'toolName', 'tool_name'),
          toolInput:
            parseToolInput(rawItem.toolInput ?? rawItem.input ?? rawItem.args ?? toolCallRec?.input ?? toolCallRec?.arguments) ??
            undefined,
          toolOutput:
            rawItem.toolOutput ??
            rawItem.output ??
            rawItem.result ??
            toolResultRec?.result ??
            toolResultRec?.error,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
      };

      const rawItems = Array.isArray(rawRound.items) ? rawRound.items : [];
      if (rawItems.length > 0) {
        for (let k = 0; k < rawItems.length; k += 1) {
          const rawItem = asRecord(rawItems[k]);
          if (rawItem) pushRoundItem(rawItem, `${roundId}:i${k}`, 'assistant_text');
        }
      } else {
        // Real flint-daemon restore_session_view splits round items into thinkingItems / toolItems / textItems.
        const thinkingItems = Array.isArray(rawRound.thinkingItems) ? rawRound.thinkingItems : [];
        const toolItems = Array.isArray(rawRound.toolItems) ? rawRound.toolItems : [];
        const textItems = Array.isArray(rawRound.textItems) ? rawRound.textItems : [];
        const merged: Array<{
          order: number;
          rec: Record<string, unknown>;
          kind: NormalizedChatItem['kind'];
          tag: string;
        }> = [];
        const pushGroup = (
          items: unknown[],
          kind: NormalizedChatItem['kind'],
          prefix: string,
          baseOffset: number,
        ) => {
          items.forEach((raw, idx) => {
            const rec = asRecord(raw);
            if (!rec) return;
            const order =
              typeof rec.orderIndex === 'number'
                ? rec.orderIndex
                : typeof rec.timestamp === 'number'
                  ? rec.timestamp
                  : typeof rec.startTime === 'number'
                    ? rec.startTime
                    : baseOffset + idx;
            merged.push({ order, rec, kind, tag: `${prefix}${idx}` });
          });
        };
        pushGroup(thinkingItems, 'thinking', 'th', 0);
        pushGroup(toolItems, 'tool_call', 'tl', 1000);
        pushGroup(textItems, 'assistant_text', 'tx', 2000);
        merged.sort((a, b) => a.order - b.order);
        for (const entry of merged) {
          pushRoundItem(entry.rec, `${roundId}:${entry.tag}`, entry.kind);
        }
      }

      nextRounds[roundId] = { roundId, turnId, itemIds, status: 'completed' };
    }

    const rawStatus = readStr(rawTurn, 'status') ?? 'completed';
    const turnStatus: NormalizedTurn['status'] =
      rawStatus === 'streaming' || rawStatus === 'running'
        ? 'streaming'
        : rawStatus === 'cancelled'
          ? 'cancelled'
          : rawStatus === 'failed' || rawStatus === 'error'
            ? 'failed'
            : 'completed';

    nextTurns[turnId] = {
      turnId,
      sessionId,
      userItemId,
      roundIds,
      status: turnStatus,
      createdAt,
    };
  }

  return {
    sessionsById: {
      ...state.sessionsById,
      [sessionId]: {
        ...prevSlice,
        streamId: view.streamId ?? prevSlice.streamId,
        cursor: typeof view.cursor === 'number' ? view.cursor : prevSlice.cursor,
        turnIds,
        usage: parseContextUsage(view.currentContextUsage) ?? prevSlice.usage,
        phase: 'idle',
      },
    },
    turnsById: nextTurns,
    roundsById: nextRounds,
    itemsById: nextItems,
  };
}
