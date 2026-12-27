import type {
  MarketCategory,
  MarketCategoryTopSkill,
  MarketCollectionSkill,
  MarketItem,
  MarketRelatedSkill,
} from '../skillMarket';
import type { marketCopy } from '../skillMarketCopy';

export type MarketCopy = (typeof marketCopy)[keyof typeof marketCopy];

export type MarketChannel = 'discover' | 'rankings' | 'category' | 'packs' | 'favorites';

export type RankingsSubTab = 'hot' | 'featured' | 'stars' | 'leaders';

export type PackItemStatus = 'idle' | 'installing' | 'done' | 'failed';

export const ALL_SOURCES = '';
export const ALL_CATEGORIES = 'all';
export const ALL_SUB_CATEGORIES = 'all';

export function rankBadgeClass(rank: number): string {
  if (rank === 1) {
    return 'border-amber-500/45 bg-amber-500/15 text-amber-700 dark:border-amber-400/50 dark:text-amber-300';
  }
  if (rank === 2) {
    return 'border-slate-400/45 bg-slate-400/15 text-slate-700 dark:border-slate-300/40 dark:text-slate-200';
  }
  if (rank === 3) {
    return 'border-orange-500/40 bg-orange-500/15 text-orange-700 dark:border-orange-400/45 dark:text-orange-300';
  }
  return 'border-border bg-surface text-text-muted';
}

export function podiumAccentClass(rank: number): string {
  if (rank === 1) {
    return 'border-amber-500/40 bg-amber-500/[0.04] dark:border-amber-400/35';
  }
  if (rank === 2) {
    return 'border-slate-400/40 bg-slate-400/[0.04] dark:border-slate-300/30';
  }
  if (rank === 3) {
    return 'border-orange-500/35 bg-orange-500/[0.04] dark:border-orange-400/30';
  }
  return 'border-border bg-surface-elevated/60';
}

export function itemSourceLabel(item: MarketItem): string {
  return item.marketName?.trim() || item.source;
}

export function baseInstallIdOf(item: MarketItem): string | null {
  const idx = item.installId.indexOf('#');
  return idx > 0 ? item.installId.slice(0, idx + 1) : null;
}

export function collectionSkillToMarketItem(
  s: MarketCollectionSkill,
  prefix: string,
  sourceLabel: string,
  sourceId?: string,
): MarketItem {
  return {
    installId: `${prefix}${s.slug}`,
    name: s.displayName,
    source: sourceLabel,
    marketName: sourceLabel,
    sourceId,
    description: s.oneLiner || s.summaryZh || '',
    oneLiner: s.oneLiner,
    summaryZh: s.summaryZh,
    author: s.author,
    repo: s.repo,
    stars: s.stars,
    featured: s.featured,
    globalRank: s.globalRank,
    categoryRank: s.categoryRank,
    primaryCategory: s.primaryCategory,
    primaryCategoryName: s.primaryCategoryName,
    useCaseTags: s.useCaseTags,
    url: s.detailUrl,
    installCmd: s.installCmd,
  };
}

export function topSkillToMarketItem(
  skill: MarketCategoryTopSkill,
  cat: MarketCategory,
  anchor: MarketItem,
): MarketItem | null {
  const prefix = baseInstallIdOf(anchor);
  if (!prefix) return null;
  const sourceLabel = itemSourceLabel(anchor);
  return {
    installId: `${prefix}${skill.slug}`,
    name: skill.displayName,
    source: anchor.source,
    marketName: sourceLabel,
    sourceId: anchor.sourceId,
    description: skill.oneLiner ?? '',
    oneLiner: skill.oneLiner,
    stars: skill.stars,
    featured: skill.featured,
    globalRank: skill.globalRank,
    categoryRank: skill.categoryRank,
    primaryCategory: cat.code,
    primaryCategoryName: cat.name,
  };
}

export function relatedSkillToMarketItem(
  rel: MarketRelatedSkill,
  anchor: MarketItem,
): MarketItem | null {
  const prefix = baseInstallIdOf(anchor);
  if (!prefix) return null;
  return {
    installId: `${prefix}${rel.slug}`,
    name: rel.displayName,
    source: anchor.source,
    description: rel.oneLiner ?? '',
    oneLiner: rel.oneLiner,
    author: rel.author,
    stars: rel.stars,
    categoryRank: rel.categoryRank,
    primaryCategoryName: rel.primaryCategoryName,
    marketName: anchor.marketName,
    sourceId: anchor.sourceId,
  };
}
