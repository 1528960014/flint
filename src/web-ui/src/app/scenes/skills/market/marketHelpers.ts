import type {
  SkillMarketCategory,
  SkillMarketCategoryTopSkill,
  SkillMarketCollectionSkill,
  SkillMarketItem,
  SkillMarketRelatedSkill,
} from '@/infrastructure/config/types';

export type MarketChannel = 'discover' | 'rankings' | 'category' | 'packs' | 'favorites';
export type RankingsSubTab = 'hot' | 'featured' | 'stars' | 'leaders';
export type PackItemStatus = 'idle' | 'installing' | 'done' | 'failed';

export const ALL_SOURCES = '';
export const ALL_CATEGORIES = 'all';
export const ALL_SUB_CATEGORIES = 'all';
export const FAVORITES_STORAGE_KEY = 'flint.skillMarket.favorites.v1';

export function formatStars(value?: number): string {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(num);
}

/**
 * 校验外部市场链接，只允许 http/https 且禁止 userinfo、反斜杠、空白、
 * query/fragment 及编码路径穿越序列，防止跳转到不安全协议或同源越界路径。
 */
export function safeMarketUrl(raw?: string, installId?: string): string | null {
  if (typeof raw !== 'string' || !raw.trim() || /[\\\s?#]|%(?:2e|2f|5c|25)/i.test(raw)) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return null;
    }
    if (installId !== undefined) {
      const base = marketBase(installId);
      if (
        !base
        || base.origin !== parsed.origin
        || !parsed.pathname.startsWith(`${base.pathname.replace(/\/+$/, '')}/`)
      ) {
        return null;
      }
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * 校验 GitHub 源码链接，严格限定为 https://github.com/<owner>/<repo>[/...]
 */
export function safeGithubUrl(raw?: string): string | null {
  if (typeof raw !== 'string' || !raw.trim() || /[\\\s?#]|%(?:2e|2f|5c|25)/i.test(raw)) {
    return null;
  }
  // 在 new URL() 归一化路径之前拦截原始的 `.` 或 `..` 路径穿越段
  const rawAfterOrigin = raw.replace(/^https:\/\/github\.com/i, '');
  if (rawAfterOrigin !== raw && rawAfterOrigin.split('/').some((seg) => seg === '.' || seg === '..')) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== 'https:'
      || parsed.origin !== 'https://github.com'
      || parsed.username
      || parsed.password
    ) {
      return null;
    }
    if (!/^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._~:/@!$&'()*+,;=-]*)?$/.test(parsed.pathname)) {
      return null;
    }
    if (parsed.pathname.split('/').some((seg) => seg === '.' || seg === '..')) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * 供详情页通用外链校验使用的安全 URL 判断（允许 http/https，无 userinfo）。
 */
export function safeExternalUrl(raw?: string): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function marketBase(id: string): URL | null {
  const match = /^(?:skillhub|skills-sh):([^#]+)#([^#?\\\s]+)$/.exec(id);
  const base = match ? safeMarketUrl(match[1]) : null;
  return base ? new URL(base) : null;
}

export function isQualifiedInstallId(id: string): boolean {
  return marketBase(id) !== null || /^[^@\s]+@[^@\s]+$/.test(id);
}

export function isSkillHubQualifiedId(id: string): boolean {
  return id.startsWith('skillhub:') && marketBase(id) !== null;
}

export function itemSourceLabel(item: SkillMarketItem): string {
  return item.marketName?.trim() || item.source;
}

export function baseInstallIdOf(item: SkillMarketItem): string | null {
  const idx = item.installId.indexOf('#');
  return idx > 0 ? item.installId.slice(0, idx + 1) : null;
}

export function readFavoriteSkillItems(): SkillMarketItem[] {
  try {
    const raw = window.localStorage?.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is SkillMarketItem =>
        Boolean(entry)
        && typeof entry.installId === 'string'
        && isQualifiedInstallId(entry.installId)
        && typeof entry.name === 'string'
        && typeof entry.source === 'string'
        && typeof entry.description === 'string',
    );
  } catch {
    return [];
  }
}

export function writeFavoriteSkillItems(items: SkillMarketItem[]): void {
  try {
    window.localStorage?.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(items.slice(0, 120)));
  } catch {
    // 忽略隐私模式或配额异常
  }
}

export function collectionSkillToMarketItem(
  skill: SkillMarketCollectionSkill,
  prefix: string,
  sourceLabel: string,
  sourceId?: string,
): SkillMarketItem {
  const installId = `${prefix}${skill.slug}`;
  return {
    id: skill.slug,
    installId,
    name: skill.displayName,
    source: sourceLabel,
    marketName: sourceLabel,
    sourceId,
    description: skill.oneLiner || skill.summaryZh || '',
    installs: skill.stars ?? 0,
    url: skill.detailUrl ?? '',
    oneLiner: skill.oneLiner,
    summaryZh: skill.summaryZh,
    author: skill.author,
    repo: skill.repo,
    stars: skill.stars,
    featured: skill.featured,
    globalRank: skill.globalRank,
    categoryRank: skill.categoryRank,
    primaryCategory: skill.primaryCategory,
    primaryCategoryName: skill.primaryCategoryName,
    useCaseTags: skill.useCaseTags,
    installCmd: skill.installCmd,
  };
}

export function topSkillToMarketItem(
  skill: SkillMarketCategoryTopSkill,
  category: SkillMarketCategory,
  anchor?: SkillMarketItem | null,
): SkillMarketItem | null {
  if (!anchor) return null;
  const prefix = baseInstallIdOf(anchor);
  if (!prefix) return null;
  return {
    id: skill.slug,
    installId: `${prefix}${skill.slug}`,
    name: skill.displayName,
    source: anchor.source,
    marketName: itemSourceLabel(anchor),
    sourceId: anchor.sourceId,
    description: skill.oneLiner ?? '',
    installs: skill.stars ?? 0,
    url: '',
    oneLiner: skill.oneLiner,
    stars: skill.stars,
    featured: skill.featured,
    globalRank: skill.globalRank,
    categoryRank: skill.categoryRank,
    primaryCategory: category.code,
    primaryCategoryName: category.name,
  };
}

export function relatedSkillToMarketItem(
  related: SkillMarketRelatedSkill,
  anchor: SkillMarketItem,
): SkillMarketItem | null {
  const prefix = baseInstallIdOf(anchor);
  if (!prefix) return null;
  return {
    id: related.slug,
    installId: `${prefix}${related.slug}`,
    name: related.displayName,
    source: anchor.source,
    marketName: anchor.marketName,
    sourceId: anchor.sourceId,
    description: related.oneLiner ?? '',
    installs: related.stars ?? 0,
    url: '',
    oneLiner: related.oneLiner,
    author: related.author,
    stars: related.stars,
    categoryRank: related.categoryRank,
    primaryCategoryName: related.primaryCategoryName,
  };
}

export function rankToneClass(rank: number): string {
  if (rank === 1) return 'is-gold';
  if (rank === 2) return 'is-silver';
  if (rank === 3) return 'is-bronze';
  return 'is-default';
}
