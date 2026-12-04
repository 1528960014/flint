import { pickLocalizedMeta } from '@/app/scenes/sparks/utils/pickLocalizedString';
import { createSparkCommandProvider } from '@/features/sparks-kit/sparkCommandProvider';
import { miniAppAPI } from '@/infrastructure/api/service-api/MiniAppAPI';
import type { GlobalSearchProvider } from '../types';

export const sparkSearchProvider: GlobalSearchProvider = {
  id: 'sparks',
  groups: ['sparks'],
  async search(request, signal) {
    if (request.scope !== 'all' && request.scope !== 'sparks') return { items: [] };
    const apps = await miniAppAPI.listMiniApps();
    const provider = createSparkCommandProvider(() => apps.map(app => {
      const { name, description, tags } = pickLocalizedMeta(app, request.locale ?? 'en-US');
      return { id: app.id, title: name, aliases: [app.name], description, tags, installed: true };
    }));
    const { results } = await provider.search({ query: request.query, limit: request.limitPerGroup, signal });
    return {
      items: results.map(({ entry }, index) => ({
        id: `spark:${entry.id}`,
        providerId: provider.id,
        group: 'sparks',
        title: entry.title,
        subtitle: entry.description,
        score: 100 - index,
        target: { kind: 'spark', appId: entry.id },
      })),
    };
  },
};
