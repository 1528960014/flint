import { Layers, Trophy } from 'lucide-react';
import { Badge } from '@/ui';
import {
  formatStars,
  type InstallLevel,
  type Inventory,
  type MarketCategory,
  type MarketHotTag,
  type MarketItem,
} from '../../skillMarket';
import { SkillCard } from '../components/SkillCard';
import {
  ALL_SUB_CATEGORIES,
  topSkillToMarketItem,
  type MarketCopy,
} from '../types';

interface CategoryHubViewProps {
  copy: MarketCopy;
  category: MarketCategory | null;
  activeSubCategory: string;
  hotTags: readonly MarketHotTag[];
  activeTag: string;
  skillhubAnchor: MarketItem | null;
  visibleSkills: readonly MarketItem[];
  inventory: Inventory | null;
  level: InstallLevel;
  otherLevel: InstallLevel;
  hasProject: boolean;
  favoriteIds: ReadonlySet<string>;
  busy: boolean;
  uncertain: boolean;
  isSearchMode: boolean;
  isInstalledAt: (item: MarketItem, target: InstallLevel) => boolean;
  onSelectSubCategory: (subCategoryCode: string) => void;
  onSelectTag: (tag: string) => void;
  onOpenDetail: (item: MarketItem) => void;
  onToggleFavorite: (item: MarketItem) => void;
  onInstall: (item: MarketItem) => void;
}

export function CategoryHubView({
  copy,
  category,
  activeSubCategory,
  hotTags,
  activeTag,
  skillhubAnchor,
  visibleSkills,
  inventory,
  level,
  otherLevel,
  hasProject,
  favoriteIds,
  busy,
  uncertain,
  isSearchMode,
  isInstalledAt,
  onSelectSubCategory,
  onSelectTag,
  onOpenDetail,
  onToggleFavorite,
  onInstall,
}: CategoryHubViewProps) {
  const subCategories = category?.subCategories ?? [];
  const champion = category?.topSkills?.[0];

  return (
    <div data-testid="category-hub-view" className="space-y-4">
      {/* Category Header Banner */}
      {category && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/55 px-4 py-3.5">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                aria-hidden="true"
                className="h-3 w-3 shrink-0 rounded-full"
                style={{ backgroundColor: category.color || '#8ac5c0' }}
              />
              <h3 className="text-sm font-semibold text-text">{category.name}</h3>
              <Badge className="font-mono text-[10px] tabular-nums">
                {category.count.toLocaleString()}
              </Badge>
              {category.featuredCount ? (
                <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 tabular-nums dark:text-amber-300">
                  {copy.featuredCountBadge(category.featuredCount)}
                </Badge>
              ) : null}
              {subCategories.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[11px] text-text-muted">
                  <Layers className="h-3 w-3" />
                  {copy.subCategoryCount(subCategories.length)}
                </span>
              )}
            </div>
            {category.desc && (
              <p className="text-xs text-text-muted">{category.desc}</p>
            )}
          </div>

          {champion && skillhubAnchor && (
            <button
              type="button"
              onClick={() => {
                const item = topSkillToMarketItem(champion, category, skillhubAnchor);
                if (item) onOpenDetail(item);
              }}
              className="flint-focus flex items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-left transition-colors hover:border-amber-500/60"
            >
              <Trophy className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
              <div className="min-w-0">
                <p className="text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  {copy.categoryChampionLabel}
                </p>
                <p className="max-w-44 truncate text-xs font-semibold text-text">
                  {champion.displayName}
                  {champion.stars ? ` · ★ ${formatStars(champion.stars)}` : ''}
                </p>
              </div>
            </button>
          )}
        </div>
      )}

      {/* Sub-Categories Drill-Down Bar (44 Sub-Categories Support) */}
      {subCategories.length > 0 && (
        <div
          aria-label={copy.subCategoriesLabel}
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            disabled={busy}
            onClick={() => onSelectSubCategory(ALL_SUB_CATEGORIES)}
            className={`flint-focus inline-flex h-7 items-center gap-1.5 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
              activeSubCategory === ALL_SUB_CATEGORIES
                ? 'border-primary/60 bg-primary/15 text-primary'
                : 'border-border bg-surface-elevated text-text-muted hover:border-control-hover hover:text-text'
            }`}
          >
            <span>{copy.allSubCategories}</span>
            {category && (
              <span className="font-mono text-[10px] opacity-70 tabular-nums">
                {category.count}
              </span>
            )}
          </button>
          {subCategories.map(sub => {
            const active = activeSubCategory === sub.code;
            return (
              <button
                key={sub.code}
                type="button"
                disabled={busy}
                onClick={() => onSelectSubCategory(active ? ALL_SUB_CATEGORIES : sub.code)}
                className={`flint-focus inline-flex h-7 items-center gap-1.5 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
                  active
                    ? 'border-primary/60 bg-primary/15 text-primary'
                    : 'border-border bg-surface-elevated text-text-muted hover:border-control-hover hover:text-text'
                }`}
              >
                <span>{sub.name}</span>
                <span className="font-mono text-[10px] opacity-70 tabular-nums">{sub.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Scene Tag Quick Filters */}
      {hotTags.length > 0 && (
        <div
          aria-label={copy.sceneTagsLabel}
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          <span className="shrink-0 text-[11px] text-text-muted">{copy.sceneLabel}</span>
          {hotTags.slice(0, 12).map(t => {
            const active = activeTag === t.tag;
            return (
              <button
                key={t.tag}
                type="button"
                onClick={() => onSelectTag(active ? '' : t.tag)}
                className={`flint-focus inline-flex h-6 shrink-0 items-center gap-1 rounded-md border-[length:var(--flint-hairline)] px-2 text-[11px] transition-colors ${
                  active
                    ? 'border-primary/60 bg-primary/15 text-primary'
                    : 'border-border/70 bg-transparent text-text-muted hover:border-control-hover hover:text-text'
                }`}
              >
                <span>{t.tag}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Skill Grid */}
      {visibleSkills.length > 0 && (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {visibleSkills.map((item, idx) => {
            const installed = isInstalledAt(item, level);
            const otherInstalled = !installed && isInstalledAt(item, otherLevel);
            return (
              <SkillCard
                key={item.installId}
                copy={copy}
                item={item}
                rankIndex={idx}
                variant="grid"
                activeSourceIsSkillhub
                isSearchMode={isSearchMode}
                inventory={inventory}
                level={level}
                hasProject={hasProject}
                installed={installed}
                otherInstalled={otherInstalled}
                otherLevel={otherLevel}
                favorited={favoriteIds.has(item.installId)}
                busy={busy}
                uncertain={uncertain}
                onOpenDetail={onOpenDetail}
                onToggleFavorite={onToggleFavorite}
                onInstall={onInstall}
                onTagClick={onSelectTag}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
