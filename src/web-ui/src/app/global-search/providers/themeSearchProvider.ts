import { appearanceService } from '@/infrastructure/appearance';
import { scoreTextMatch } from '../searchMatching';
import type { GlobalSearchItem, GlobalSearchProvider } from '../types';

const THEME_FALLBACK_SCORE = 66;
const SELECTED_THEME_SCORE = 100;

/**
 * Quick-switch installed themes and single-JSON Flint skins. Selecting a result
 * applies the theme immediately; the current selection ranks first.
 */
export const themeSearchProvider: GlobalSearchProvider = {
  id: 'themes',
  groups: ['themes'],
  search: (request) => {
    if (request.scope === 'content' || request.scope === 'actions' || request.scope === 'items') return { items: [] };

    const snapshot = appearanceService.getSnapshot();
    const selectedId = snapshot.selectedAppearanceId;
    const entries = snapshot.appearances;
    if (entries.length === 0) return { items: [] };

    const mapped = entries.map((entry): GlobalSearchItem => {
      const title = entry.name || entry.id;
      const selected = entry.id === selectedId;
      const score = request.query
        ? scoreTextMatch(request.query, [title, entry.id, entry.mode, entry.source])
        : selected ? SELECTED_THEME_SCORE : THEME_FALLBACK_SCORE;
      return {
        id: `theme:${entry.id}`,
        providerId: 'themes',
        group: 'themes',
        title,
        subtitle: entry.description ?? entry.mode,
        badge: selected ? request.tCommon('nav.search.themes.current') : entry.mode,
        score,
        target: { kind: 'theme', themeId: entry.id },
      };
    });

    return {
      items: mapped
        .filter(item => !request.query || item.score > 0)
        .sort((left, right) => right.score - left.score || left.title.localeCompare(right.title))
        .slice(0, request.limitPerGroup),
      truncated: mapped.length > request.limitPerGroup,
    };
  },
};
