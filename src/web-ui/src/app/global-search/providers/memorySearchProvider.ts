import { memoryWorkbenchApi } from '@/features/memory-workbench/memoryWorkbenchApi';
import type { GlobalSearchProvider } from '../types';

export const memorySearchProvider: GlobalSearchProvider = {
  id: 'memory',
  groups: ['memory'],
  async search(request, signal) {
    if (!request.query || (request.scope !== 'all' && request.scope !== 'memory')) return { items: [] };
    const hits = await memoryWorkbenchApi.searchMemories({ query: request.query, limit: request.limitPerGroup });
    if (signal.aborted) throw new DOMException('Search aborted', 'AbortError');
    return {
      items: hits.map(({ entry }, index) => ({
        id: `memory:${entry.id}`,
        providerId: 'memory',
        group: 'memory',
        title: entry.title,
        subtitle: entry.text,
        score: 100 - index,
        target: { kind: 'settings', destination: { pageId: 'ai.session-memory', sectionId: 'memory-workbench' } },
      })),
    };
  },
};
