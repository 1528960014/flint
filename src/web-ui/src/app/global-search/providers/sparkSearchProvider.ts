import { useMiniAppStore } from '@/app/scenes/sparks/miniAppStore';
import { pickLocalizedMeta } from '@/app/scenes/sparks/utils/pickLocalizedString';
import { createSparkCommandProvider } from '@/features/sparks-kit/sparkCommandProvider';
import { sparkAPI, type SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';
import { scoreTextMatch } from '../searchMatching';
import type { GlobalSearchItem, GlobalSearchProvider } from '../types';

function buildSparkSubCommands(
  apps: readonly SparkMeta[],
  query: string,
  locale: string,
  providerId: string,
  commandBadge: string,
): GlobalSearchItem[] {
  const trimmed = query.trim();
  const items: GlobalSearchItem[] = [];
  for (const app of apps) {
    const commands = app.spark_surfaces?.commands;
    if (!commands || commands.length === 0) continue;
    const { name } = pickLocalizedMeta(app, locale);
    for (const cmd of commands) {
      const matchScore = trimmed
        ? scoreTextMatch(trimmed, [cmd.title, cmd.description, cmd.action, name, ...(cmd.keywords ?? [])])
        : 74;
      if (trimmed && matchScore === 0) {
        continue;
      }
      items.push({
        id: `spark-cmd:${app.id}:${cmd.id}`,
        providerId,
        group: 'sparks',
        title: `${name} · ${cmd.title}`,
        subtitle: cmd.description ?? cmd.action,
        badge: commandBadge,
        score: Math.min(96, matchScore),
        target: {
          kind: 'spark',
          appId: app.id,
          surface: cmd.surface,
          commandAction: cmd.action,
          title: name,
        },
      });
    }
  }
  return items;
}

export const sparkSearchProvider: GlobalSearchProvider = {
  id: 'sparks',
  groups: ['sparks'],
  async search(request, signal) {
    if (request.scope !== 'all' && request.scope !== 'sparks') return { items: [] };
    if (!request.query && request.scope !== 'sparks') return { items: [] };

    const locale = request.locale ?? 'en-US';
    const apps = await sparkAPI.listMiniApps();
    if (signal.aborted) throw new DOMException('Search aborted', 'AbortError');
    useMiniAppStore.getState().setApps(apps);

    const provider = createSparkCommandProvider(() => apps.map(app => {
      const { name, description, tags } = pickLocalizedMeta(app, locale);
      return { id: app.id, title: name, aliases: [app.name], description, tags, installed: true };
    }), { locale });
    const { results } = await provider.search({ query: request.query, limit: request.limitPerGroup, signal });
    const appItems: GlobalSearchItem[] = results.map(({ entry, score }, index) => ({
      id: `spark:${entry.id}`,
      providerId: provider.id,
      group: 'sparks',
      title: entry.title,
      subtitle: entry.description,
      score: request.query
        ? Math.min(100, Math.max(60, Math.round(60 + Math.min(40, score / 25))))
        : Math.max(70, 92 - index),
      target: { kind: 'spark', appId: entry.id, title: entry.title },
    }));
    const commandBadge = request.tCommon('nav.search.badges.sparkCommand');
    const commandItems = buildSparkSubCommands(apps, request.query, locale, provider.id, commandBadge);
    return {
      items: [...appItems, ...commandItems]
        .sort((left, right) => right.score - left.score || left.title.localeCompare(right.title))
        .slice(0, request.limitPerGroup),
    };
  },
};
