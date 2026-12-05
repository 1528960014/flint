import { pickLocalizedMeta } from '@/app/scenes/sparks/utils/pickLocalizedString';
import { createSparkCommandProvider } from '@/features/sparks-kit/sparkCommandProvider';
import { miniAppAPI, type MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import type { GlobalSearchItem, GlobalSearchProvider } from '../types';

function matchCommandQuery(query: string, texts: readonly (string | undefined)[]): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return false;
  return texts.some((value) => value && value.toLowerCase().includes(normalized));
}

function buildSparkSubCommands(
  apps: readonly MiniAppMeta[],
  query: string,
  locale: string,
  providerId: string,
): GlobalSearchItem[] {
  const items: GlobalSearchItem[] = [];
  for (const app of apps) {
    const commands = app.spark_surfaces?.commands;
    if (!commands || commands.length === 0) continue;
    const { name } = pickLocalizedMeta(app, locale);
    for (const cmd of commands) {
      if (
        query.trim()
        && !matchCommandQuery(query, [cmd.title, cmd.description, cmd.action, name, ...(cmd.keywords ?? [])])
      ) {
        continue;
      }
      items.push({
        id: `spark-cmd:${app.id}:${cmd.id}`,
        providerId,
        group: 'sparks',
        title: `${name} · ${cmd.title}`,
        subtitle: cmd.description ?? cmd.action,
        badge: 'Command',
        score: 96,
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
    const locale = request.locale ?? 'en-US';
    const apps = await miniAppAPI.listMiniApps();
    const provider = createSparkCommandProvider(() => apps.map(app => {
      const { name, description, tags } = pickLocalizedMeta(app, locale);
      return { id: app.id, title: name, aliases: [app.name], description, tags, installed: true };
    }));
    const { results } = await provider.search({ query: request.query, limit: request.limitPerGroup, signal });
    const appItems: GlobalSearchItem[] = results.map(({ entry }, index) => ({
      id: `spark:${entry.id}`,
      providerId: provider.id,
      group: 'sparks',
      title: entry.title,
      subtitle: entry.description,
      score: 100 - index,
      target: { kind: 'spark', appId: entry.id, title: entry.title },
    }));
    const commandItems = buildSparkSubCommands(apps, request.query, locale, provider.id);
    return {
      items: [...appItems, ...commandItems].slice(0, request.limitPerGroup),
    };
  },
};
