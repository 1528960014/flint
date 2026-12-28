import {
  SYSTEM_APPEARANCE_ID,
  appearanceService,
  getPrismTemperature,
} from '@/infrastructure/appearance';
import { scoreTextMatch } from '../searchMatching';
import type { GlobalSearchItem, GlobalSearchProvider } from '../types';

const THEME_FALLBACK_SCORE = 66;
const SELECTED_THEME_SCORE = 100;

/**
 * 全局搜索主题快切：统一包含「跟随系统」、4 套 Prism 官方主题与用户安装的外部皮肤。
 * 选中后立即应用并同步色温偏好；当前生效项排在最前。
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

    const currentLabel = request.tCommon('nav.search.themes.current');
    const systemSelected = selectedId === SYSTEM_APPEARANCE_ID;
    const systemTitle = request.tCommon('nav.search.themes.system');
    const systemSubtitle = request.tCommon('nav.search.themes.systemSubtitle');

    const systemItem: GlobalSearchItem = {
      id: `theme:${SYSTEM_APPEARANCE_ID}`,
      providerId: 'themes',
      group: 'themes',
      title: systemTitle,
      subtitle: systemSubtitle,
      badge: systemSelected ? currentLabel : 'system',
      score: request.query
        ? scoreTextMatch(request.query, [systemTitle, SYSTEM_APPEARANCE_ID, 'system', 'auto'])
        : systemSelected ? SELECTED_THEME_SCORE : THEME_FALLBACK_SCORE + 1,
      target: { kind: 'theme', themeId: SYSTEM_APPEARANCE_ID },
    };

    const mapped = entries.map((entry): GlobalSearchItem => {
      const title = entry.name || entry.id;
      const selected = systemSelected ? entry.id === snapshot.resolvedAppearanceId : entry.id === selectedId;
      const temperature = entry.source === 'builtin' ? getPrismTemperature(entry.id) : undefined;
      const score = request.query
        ? scoreTextMatch(request.query, [title, entry.id, entry.mode, entry.source, temperature ?? ''])
        : selected ? SELECTED_THEME_SCORE : THEME_FALLBACK_SCORE;
      return {
        id: `theme:${entry.id}`,
        providerId: 'themes',
        group: 'themes',
        title,
        subtitle: entry.description ?? entry.mode,
        badge: selected ? currentLabel : entry.mode,
        score,
        target: { kind: 'theme', themeId: entry.id },
      };
    });

    const allItems = [systemItem, ...mapped];

    return {
      items: allItems
        .filter(item => !request.query || item.score > 0)
        .sort((left, right) => right.score - left.score || left.title.localeCompare(right.title))
        .slice(0, request.limitPerGroup),
      truncated: allItems.length > request.limitPerGroup,
    };
  },
};
