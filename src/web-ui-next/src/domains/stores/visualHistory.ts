import type { RestoredSessionView } from '@/daemon-sdk/types/session';
import type { NormalizedTurn } from '../contracts/chat';
import type { VisualHistory, VisualHistoryItem } from '../visual-tools/visual/writeSnapshot';

const row = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function item(raw: unknown, type?: string): VisualHistoryItem | undefined {
  if (!row(raw) || typeof raw.id !== 'string' || !raw.id) return;
  const kind = type ?? raw.type;
  if (typeof kind !== 'string') return;
  // Do not reconstruct a successful receipt from normalized display text or a completed turn.
  return {...raw, type:kind, id:raw.id} as VisualHistoryItem;
}

/** Preserve the producer, native receipt, reply anchor and byte counts together.
 * Legacy split rounds without explicit ordering are not evidence of a write before a reply. */
export function retainVisualHistory(view: RestoredSessionView, turns: Record<string, NormalizedTurn>) {
  const meta = view.metadata;
  if (!meta?.workspaceId || meta.sessionId !== view.sessionId) return;
  for (const raw of view.turns) {
    const id = raw.turnId ?? raw.id, rounds = raw.modelRounds;
    if (typeof id !== 'string' || turns[id]?.sessionId !== view.sessionId || !Array.isArray(rounds)) continue;
    const modelRounds: {items: VisualHistoryItem[]}[] = [];
    for (const round of rounds) {
      if (!row(round)) break;
      let items: (VisualHistoryItem | undefined)[];
      if (Array.isArray(round.items)) items = round.items.map(i => item(i));
      else {
        const ordered = (['thinking','tool','text'] as const).flatMap(type => {
          const group = round[type + 'Items'];
          return Array.isArray(group) ? group.map(i => ({pos:row(i) ? i.orderIndex : null, item:item(i,type)})) : [];
        });
        if (ordered.some(i => typeof i.pos !== 'number') || new Set(ordered.map(i => i.pos)).size !== ordered.length) break;
        items = ordered.sort((a,b) => Number(a.pos)-Number(b.pos)).map(x=>x.item);
      }
      if (!items.every((i): i is VisualHistoryItem => !!i)) break;
      modelRounds.push({items});
    }
    if (modelRounds.length !== rounds.length) continue;
    const history: VisualHistory = {ownerId:'controller-local', workspaceId:meta.workspaceId, sessionId:view.sessionId,
      turn:{id,status:typeof raw.status === 'string' ? raw.status : 'unknown', importedSource: raw.importedSource,
        modelRounds, publishedFigures: row(raw.publishedFigures) ? raw.publishedFigures as VisualHistory['turn']['publishedFigures'] : undefined}};
    turns[id] = {...turns[id]!, visualHistory: history};
  }
}
