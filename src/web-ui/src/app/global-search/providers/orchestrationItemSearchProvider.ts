import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { FlintItem } from '@/core/orchestration/types';
import { scoreTextMatch } from '../searchMatching';
import type { GlobalSearchItem, GlobalSearchProvider, GlobalSearchProviderResult, GlobalSearchRequest } from '../types';

const ITEM_RECENCY_SCORE = 70;

function itemRecencyScore(updatedAt: string): number {
  const parsed = Date.parse(updatedAt);
  if (!Number.isFinite(parsed)) return ITEM_RECENCY_SCORE;
  const ageDays = Math.max(0, (Date.now() - parsed) / 86_400_000);
  return Math.max(55, ITEM_RECENCY_SCORE - Math.floor(ageDays));
}

function scoreOrchestrationItems(
  items: readonly FlintItem[],
  request: GlobalSearchRequest,
): GlobalSearchProviderResult {
  if (items.length === 0) return { items: [] };

  const numberQuery = /^#?(\d+)$/u.exec(request.query.trim());
  if (numberQuery) {
    const wanted = Number(numberQuery[1]);
    const matched = items.filter(item => item.number === wanted);
    return {
      items: matched.map((item): GlobalSearchItem => ({
        id: `orchestration-item:${item.id}`,
        providerId: 'orchestration-items',
        group: 'items',
        title: `#${item.number} ${item.title}`,
        subtitle: item.description,
        badge: request.tCommon(`components:itemsPanel.status.${item.status}`),
        score: 100,
        target: { kind: 'orchestration-item', itemId: item.id },
      })),
    };
  }

  const strippedQuery = request.query.startsWith('#')
    ? request.query.slice(1).trim()
    : request.query.trim();

  if (!strippedQuery) {
    return {
      items: [...items]
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
        .slice(0, request.limitPerGroup)
        .map((item): GlobalSearchItem => ({
          id: `orchestration-item:${item.id}`,
          providerId: 'orchestration-items',
          group: 'items',
          title: `#${item.number} ${item.title}`,
          subtitle: item.description,
          badge: request.tCommon(`components:itemsPanel.status.${item.status}`),
          score: itemRecencyScore(item.updatedAt),
          target: { kind: 'orchestration-item', itemId: item.id },
        })),
    };
  }

  const fuzzy: Array<{ result: GlobalSearchItem; updatedAt: number }> = [];
  for (const item of items) {
    const status = request.tCommon(`components:itemsPanel.status.${item.status}`);
    const score = scoreTextMatch(strippedQuery, [
      `#${item.number}`,
      item.title,
      item.description,
      item.status,
      status,
    ]);
    if (score === 0) continue;
    fuzzy.push({
      result: {
        id: `orchestration-item:${item.id}`,
        providerId: 'orchestration-items',
        group: 'items',
        title: `#${item.number} ${item.title}`,
        subtitle: item.description,
        badge: status,
        score,
        target: { kind: 'orchestration-item', itemId: item.id },
      },
      updatedAt: Date.parse(item.updatedAt),
    });
  }
  fuzzy.sort((left, right) => right.result.score - left.result.score || right.updatedAt - left.updatedAt);
  const results = fuzzy.map(entry => entry.result);
  return { items: results.slice(0, request.limitPerGroup), truncated: results.length > request.limitPerGroup };
}

/**
 * Search Flint orchestration Items (`#number`, title, status). `#123` matches a
 * specific item number; free text fuzzy-matches title, description, and status.
 */
export const orchestrationItemSearchProvider: GlobalSearchProvider = {
  id: 'orchestration-items',
  groups: ['items'],
  search: (request, signal) => {
    if (request.scope === 'content' || request.scope === 'themes') return { items: [] };

    const state = useOrchestrationStore.getState();
    if (state.items.length === 0 && !state.itemsLoaded && typeof state.loadItems === 'function' && (request.query || request.scope === 'items')) {
      return Promise.resolve(state.loadItems()).then(() => {
        if (signal?.aborted) throw new DOMException('Search aborted', 'AbortError');
        return scoreOrchestrationItems(useOrchestrationStore.getState().items, request);
      });
    }

    return scoreOrchestrationItems(state.items, request);
  },
};
