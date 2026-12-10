import type { ChatStreamState } from '@/domains/stores/chatStreamStore';
import { flattenSessionItemIds } from '@/domains/stores/chatStreamStore';
import { transcriptRows } from './transcriptRows';

// Watermarks can advance once per token, but don't change any row. A frame
// commit replaces the entity dictionaries, usually just to append to ONE body.
// Compare the small structural inputs; keep the same row array and virtual
// key function until membership, grouping or an exploration summary changes.
export function makeTranscriptSelector(sessionId: string) {
  let prev: ChatStreamState | undefined;
  let result: ReturnType<typeof project>;
  let roundIds: string[] = [], rawIds: string[] = [];
  function project(s: ChatStreamState) {
    const ids = flattenSessionItemIds(s, sessionId);
    const rows = transcriptRows(ids, s.itemsById);
    const messages = rows.flatMap(row => row.kind === 'thinking' && row.bodyId ? [row.key, row.bodyId]
      : row.kind === 'exploration' ? row.ids : [row.key]);
    return { rows, messages };
  }
  return (state: ChatStreamState) => {
    const turns = state.sessionsById[sessionId]?.turnIds;
    const old = prev;
    prev = state;
    if (old && turns === old.sessionsById[sessionId]?.turnIds &&
      (old.turnsById === state.turnsById || !turns?.some(id => {
        const a = old.turnsById[id], b = state.turnsById[id];
        return a?.roundIds !== b?.roundIds || a?.userItemId !== b?.userItemId;
      })) && (old.roundsById === state.roundsById ||
        !roundIds.some(id => old.roundsById[id]?.itemIds !== state.roundsById[id]?.itemIds)) &&
      (old.itemsById === state.itemsById || !rawIds.some(id => {
        const a = old.itemsById[id], b = state.itemsById[id];
        if (a === b) return false;
        if (!a || !b || a.kind !== b.kind || a.turnId !== b.turnId || a.roundId !== b.roundId) return true;
        if (b.kind === 'user_text') return !!a.text !== !!b.text;
        return b.kind === 'tool_call' && (a.status !== b.status || a.toolName !== b.toolName ||
          a.toolCallId !== b.toolCallId || a.toolInput !== b.toolInput);
      }))) return result;
    result = project(state);
    roundIds = []; rawIds = [];
    for (const id of turns ?? []) {
      const turn = state.turnsById[id];
      if (!turn) continue;
      rawIds.push(turn.userItemId);
      for (const rid of turn.roundIds) {
        roundIds.push(rid);
        for (const iid of state.roundsById[rid]?.itemIds ?? []) rawIds.push(iid);
      }
    }
    return result;
  };
}
