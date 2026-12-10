import { usageFromEvent } from './contextUsage';
import type { RestoredSessionView } from '@/daemon-sdk/types/session';
import type { NormalizedTurn } from '../contracts/chat';
import { StreamBufferPool } from './streamBufferPool';
import {
  parseTextChunkPayload, parseToolEventPayload, readStr, terminalTurnStatus,
} from './streamEventParsers';
import { reduceRestoredSessionView, reduceStreamBatch, type NormalizedChatEntities } from './turnReducer';
import { reduceTurnStatusChange } from '../stores/chatStreamHelpers';

/** A restore cursor covers runtimeEventSnapshot.events, not just the persisted turns. */
export function restoreStreamEntities(state: NormalizedChatEntities, view: RestoredSessionView): NormalizedChatEntities {
  const { sessionId, runtimeEventSnapshot: runtime } = view;
  if (!runtime || runtime.sessionId !== sessionId) {
    const restored = reduceRestoredSessionView(state, view);
    if (runtime === null) {
      // ACP explicitly has no live projection; don't carry an old daemon's watermark.
      restored.sessionsById[sessionId]!.streamId = null;
      restored.sessionsById[sessionId]!.cursor = 0;
    }
    return restored;
  }
  const events = runtime.events.filter(({ payload }) => !payload.sessionId || payload.sessionId === sessionId);
  const turnId = runtime.activeTurnId ?? events.map(e => readStr(e.payload, 'turnId', 'turn_id')).findLast(Boolean);
  const saved = view.turns.some(t => readStr(t, 'turnId', 'turn_id', 'id') === turnId);
  const restored = reduceRestoredSessionView(state, {
    ...view, streamId: runtime.streamId, cursor: runtime.cursor,
    turns: turnId && !saved ? [...view.turns, { turnId }] : view.turns,
  });
  for (const event of events) {
    const usage = usageFromEvent(event.eventName, event.payload);
    if (usage) restored.sessionsById[sessionId]!.usage = usage;
  }
  if (!turnId) return restored;

  // Materialized chunks are full projection content, not deltas against disk.
  const pool = new StreamBufferPool({ maxTextEntries: Math.max(1, events.length) });
  const order = new Map<string, Set<string>>();
  let status: NormalizedTurn['status'] = 'streaming';
  let finalText: string | undefined;
  let error: string | undefined;
  const turn = restored.turnsById[turnId]!;
  for (const { eventName, payload } of events) {
    if (readStr(payload, 'turnId', 'turn_id') !== turnId) continue;
    const end = terminalTurnStatus(eventName);
    if (end) {
      status = end;
      finalText = end === 'completed' ? readStr(payload, 'finalText') : undefined;
      error = readStr(payload, 'error');
      continue;
    }
    if (eventName === 'agentic://dialog-turn-recovered' && status === 'interrupted') status = 'streaming';
    if (status !== 'streaming') continue;
    if (eventName === 'agentic://dialog-turn-started') {
      const user = restored.itemsById[turn.userItemId]!;
      if (!user.text) user.text = readStr(payload, 'originalUserInput', 'userInput') ?? '';
      continue;
    }
    const roundId = readStr(payload, 'roundId', 'round_id');
    if (!roundId) continue;
    let ids = order.get(roundId);
    if (!ids) order.set(roundId, ids = new Set());
    if (eventName === 'agentic://text-chunk') {
      const chunk = parseTextChunkPayload(payload, sessionId);
      if (!chunk) continue;
      if (chunk.delta) pool.appendTextDelta(chunk);
      if (chunk.isThinkingEnd) pool.markTextStatus(chunk.itemId, 'completed');
      ids.add(chunk.itemId);
    } else if (eventName === 'agentic://tool-event') {
      const patch = parseToolEventPayload(payload, sessionId);
      pool.upsertToolEvent(patch);
      ids.add(patch.itemId);
    }
  }
  const projected = reduceStreamBatch({ sessionsById: {}, turnsById: {}, roundsById: {}, itemsById: {} }, pool.drainDirty());
  const settledHistory = saved && status !== 'streaming' && turn.status !== 'streaming';
  for (const [roundId, ids] of order) {
    if (!turn.roundIds.includes(roundId)) turn.roundIds.push(roundId);
    const round = restored.roundsById[roundId] ??= { turnId, roundId, status: 'streaming', itemIds: [] };
    const persisted = round.itemIds.map(id => restored.itemsById[id]!);
    for (const id of ids) {
      const row = projected.itemsById[id];
      if (!row) continue;
      // Persisted cards can have UUIDs while the journal identifies a tool by
      // callId and text by round/kind. Replace their mirror, not a second card.
      const matches = persisted.filter(old => old.itemId === id || (old.kind === row.kind &&
        (row.kind === 'tool_call' ? old.toolCallId === row.toolCallId : id === `${roundId}:${row.kind}`)));
      if (settledHistory && matches.some(old => row.kind === 'tool_call' ? old.toolOutput !== undefined : old.text)) continue;
      const first = matches[0];
      const index = first ? round.itemIds.indexOf(first.itemId) : round.itemIds.length;
      for (const old of matches) {
        round.itemIds = round.itemIds.filter(existing => existing !== old.itemId);
        delete restored.itemsById[old.itemId];
      }
      round.itemIds.splice(index, 0, id);
      restored.itemsById[id] = { ...row, toolInput: row.toolInput ?? first?.toolInput };
    }
  }
  return {
    ...restored,
    ...reduceTurnStatusChange({ ...restored, errorBySession: {} }, sessionId, turnId, status, error, finalText),
  };
}
