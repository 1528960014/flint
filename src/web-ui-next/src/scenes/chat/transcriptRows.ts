import type { NormalizedChatItem } from '@/domains/contracts/chat';
import { effectiveTool, explorationTools } from './toolPresentation';

export type TranscriptRow =
  | { kind: 'item'; key: string }
  | { kind: 'thinking'; key: string; bodyId?: string }
  | { kind: 'exploration'; key: string; ids: string[]; failed: number; running: number };

export function transcriptRows(ids: readonly string[], items: Readonly<Record<string, NormalizedChatItem>>) {
  const rows: TranscriptRow[] = [];
  for (const id of ids) {
    const item = items[id];
    if (!item) continue;
    // A RunCode subreceipt is not another top-level execution. The session's
    // permission/question mailboxes are independent and must remain answerable.
    if (item.kind === 'tool_call' && (item.toolCallId?.includes(':ptc:') || id.includes(':ptc:'))) continue;
    const prev = rows.at(-1);
    if (item.kind === 'thinking') rows.push({ kind: 'thinking', key: id });
    else if (item.kind === 'assistant_text' && prev?.kind === 'thinking' && !prev.bodyId &&
      items[prev.key]?.turnId === item.turnId && items[prev.key]?.roundId === item.roundId) {
      prev.bodyId = id;
    } else if (item.kind === 'tool_call' && explorationTools.has(effectiveTool(item).key)) {
      const group = prev?.kind === 'exploration' && items[prev.key]?.turnId === item.turnId ? prev :
        { kind: 'exploration' as const, key: id, ids: [], failed: 0, running: 0 };
      if (group !== prev) rows.push(group);
      group.ids.push(id);
      if (item.status === 'failed') group.failed++;
      if (item.status === 'streaming') group.running++;
    } else rows.push({ kind: 'item', key: id });
  }
  return rows.map((row): TranscriptRow => row.kind === 'exploration' && row.ids.length === 1 ? { kind: 'item', key: row.key } : row);
}
