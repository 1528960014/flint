import { memoryWorkbenchApi } from '@/features/memory-workbench/memoryWorkbenchApi';
import { scoreTextMatch } from '../searchMatching';
import type { GlobalSearchProvider } from '../types';

export const memorySearchProvider: GlobalSearchProvider = {
  id: 'memory',
  groups: ['memory'],
  async search(request, signal) {
    if (!request.query || (request.scope !== 'all' && request.scope !== 'memory')) return { items: [] };
    const hits = await memoryWorkbenchApi.searchMemories({ query: request.query, limit: request.limitPerGroup });
    if (signal.aborted) throw new DOMException('Search aborted', 'AbortError');
    return {
      items: hits.map(({ entry }, index) => {
        const textScore = scoreTextMatch(request.query, [entry.title, entry.text]);
        return {
          id: `memory:${entry.id}`,
          providerId: 'memory',
          group: 'memory',
          title: entry.title,
          subtitle: entry.text,
          badge: entry.scope ? String(entry.scope) : undefined,
          score: textScore > 0 ? Math.max(textScore, 88 - index) : Math.max(60, 84 - index),
          target: { kind: 'settings', destination: { pageId: 'ai.memory', sectionId: 'memory-workbench' } },
        };
      }),
    };
  },
};
