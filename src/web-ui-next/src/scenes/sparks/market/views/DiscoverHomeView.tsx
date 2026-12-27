import { ArrowRight, Compass, Flame, Package, Trophy } from 'lucide-react';
import { Badge, Button } from '@/ui';
import {
  formatStars,
  type InstallLevel,
  type Inventory,
  type MarketCategory,
  type MarketCollection,
  type MarketHotTag,
  type MarketItem,
} from '../../skillMarket';
import { SkillCard } from '../components/SkillCard';
import {
  baseInstallIdOf,
  collectionSkillToMarketItem,
  itemSourceLabel,
  topSkillToMarketItem,
  type MarketCopy,
} from '../types';

interface DiscoverHomeViewProps {
  copy: MarketCopy;
  activeSourceIsSkillhub: boolean;
  hasActiveFilter: boolean;
  isSearchMode: boolean;
  boardIsHot: boolean;
  categories: readonly MarketCategory[];
  hotTags: readonly MarketHotTag[];
  activeTag: string;
  collections: readonly MarketCollection[];
  skillhubAnchor: MarketItem | null;
  visibleSkills: readonly MarketItem[];
  inventory: Inventory | null;
  level: InstallLevel;
  otherLevel: InstallLevel;
  hasProject: boolean;
  favoriteIds: ReadonlySet<string>;
  busy: boolean;
  uncertain: boolean;
  isInstalledAt: (item: MarketItem, target: InstallLevel) => boolean;
  onSelectTag: (tag: string) => void;
  onSelectCategory: (categoryCode: string, subCategoryCode?: string) => void;
  onOpenRankings: () => void;
  onOpenPack: (collectionId: string) => void;
  onOpenAllPacks: () => void;
  onOpenDetail: (item: MarketItem) => void;
  onToggleFavorite: (item: MarketItem) => void;
  onInstall: (item: MarketItem) => void;
}

export function DiscoverHomeView({
  copy,
  activeSourceIsSkillhub,
  hasActiveFilter,
  isSearchMode,
  boardIsHot,
  categories,
  hotTags,
  activeTag,
  collections,
  skillhubAnchor,
  visibleSkills,
  inventory,
  level,
  otherLevel,
  hasProject,
  favoriteIds,
  busy,
  uncertain,
  isInstalledAt,
  onSelectTag,
  onSelectCategory,
  onOpenRankings,
  onOpenPack,
  onOpenAllPacks,
  onOpenDetail,
  onToggleFavorite,
  onInstall,
}: DiscoverHomeViewProps) {
  const showEditorialModules = activeSourceIsSkillhub && !hasActiveFilter && boardIsHot;
  const showPodium = showEditorialModules && visibleSkills.length >= 3;
  const podiumSkills = showPodium ? visibleSkills.slice(0, 3) : [];
  const remainingSkills = showPodium ? visibleSkills.slice(3) : visibleSkills;
  const showCategoryMap = showEditorialModules && categories.length > 0;
  const showCollections = showEditorialModules && collections.length > 0 && Boolean(skillhubAnchor);

  const countInstalledInPack = (col: MarketCollection): number => {
    if (!skillhubAnchor || !inventory) return 0;
    const prefix = baseInstallIdOf(skillhubAnchor);
    if (!prefix) return 0;
    const label = itemSourceLabel(skillhubAnchor);
    let done = 0;
    for (const s of col.skills) {
      const it = collectionSkillToMarketItem(s, prefix, label, skillhubAnchor.sourceId);
      if (isInstalledAt(it, level)) done += 1;
    }
    return done;
  };

  return (
    <div className="space-y-5">
      {/* Scene Tag Quick Filters */}
      {activeSourceIsSkillhub && hotTags.length > 0 && (
        <div
          aria-label={copy.sceneTagsLabel}
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          <span className="shrink-0 text-[11px] text-text-muted">{copy.sceneLabel}</span>
          {hotTags.slice(0, 14).map(t => {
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

      {/* Section 1: Top 3 Podium Showcase (Unfiltered Discover Home) */}
      {showPodium && (
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-text">
              <Flame className="h-3.5 w-3.5 text-amber-500" />
              <span>{copy.discoverPodiumTitle}</span>
            </div>
            <button
              type="button"
              onClick={onOpenRankings}
              className="flint-focus inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              <span>{copy.viewAllRankings}</span>
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
            {podiumSkills.map((item, idx) => {
              const installed = isInstalledAt(item, level);
              const otherInstalled = !installed && isInstalledAt(item, otherLevel);
              return (
                <SkillCard
                  key={item.installId}
                  copy={copy}
                  item={item}
                  rankIndex={idx}
                  variant="podium"
                  activeSourceIsSkillhub={activeSourceIsSkillhub}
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
        </section>
      )}

      {/* Section 2: 10 Capability Domains Bento Map */}
      {showCategoryMap && (
        <section className="space-y-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-text">
            <Compass className="h-3.5 w-3.5 text-primary" />
            <span>{copy.discoverCategoryMapTitle}</span>
          </div>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {categories.map(cat => {
              const champion = cat.topSkills?.[0];
              const subChips = cat.subCategories?.slice(0, 3) ?? [];
              return (
                <div
                  key={cat.code}
                  className="flex flex-col justify-between gap-2.5 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/55 p-3.5 transition-colors duration-[var(--flint-duration-fast)] hover:border-primary/45"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onSelectCategory(cat.code)}
                        className="flint-focus group flex min-w-0 items-center gap-2 text-left"
                      >
                        <span
                          aria-hidden="true"
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: cat.color || '#8ac5c0' }}
                        />
                        <span className="truncate text-sm font-semibold text-text group-hover:text-primary">
                          {cat.name}
                        </span>
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        {cat.featuredCount ? (
                          <Badge className="border-amber-500/35 bg-amber-500/10 text-[10px] text-amber-700 tabular-nums dark:text-amber-300">
                            {copy.featuredCountBadge(cat.featuredCount)}
                          </Badge>
                        ) : null}
                        <Badge className="font-mono text-[10px] tabular-nums">
                          {cat.count.toLocaleString()}
                        </Badge>
                      </div>
                    </div>

                    {cat.desc && (
                      <p className="line-clamp-1 text-[11px] text-text-muted">{cat.desc}</p>
                    )}

                    {/* Quick Sub-Category Drill-Down Chips */}
                    {subChips.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {subChips.map(sub => (
                          <button
                            key={sub.code}
                            type="button"
                            onClick={() => onSelectCategory(cat.code, sub.code)}
                            className="flint-focus inline-flex items-center gap-1 rounded-md border border-border/70 bg-surface px-1.5 py-0.5 text-[10px] text-text-muted transition-colors hover:border-primary/45 hover:text-primary"
                          >
                            <span>{sub.name}</span>
                            <span className="font-mono opacity-70 tabular-nums">{sub.count}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Domain #1 Champion + Enter Category CTA */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t-[length:var(--flint-hairline)] border-border/60 pt-2">
                    {champion && skillhubAnchor ? (
                      <button
                        type="button"
                        onClick={() => {
                          const item = topSkillToMarketItem(champion, cat, skillhubAnchor);
                          if (item) onOpenDetail(item);
                        }}
                        className="flint-focus flex min-w-0 items-center gap-1.5 text-left text-[11px] text-text-muted hover:text-primary"
                      >
                        <Trophy className="h-3 w-3 shrink-0 text-amber-500" />
                        <span className="shrink-0 font-medium">{copy.categoryChampionLabel}:</span>
                        <span className="truncate font-semibold text-text">
                          {champion.displayName}
                        </span>
                        {champion.stars ? (
                          <span className="shrink-0 font-mono text-[10px] opacity-75 tabular-nums">
                            ★ {formatStars(champion.stars)}
                          </span>
                        ) : null}
                      </button>
                    ) : (
                      <span className="text-[11px] text-text-muted">
                        {cat.subCategories?.length
                          ? copy.subCategoryCount(cat.subCategories.length)
                          : ''}
                      </span>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 shrink-0 gap-1 px-2 text-[11px] text-primary"
                      onClick={() => onSelectCategory(cat.code)}
                    >
                      <span>{copy.enterCategory}</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Section 3: Curated Starter Packs Strip */}
      {showCollections && (
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-text">
              <Package className="h-3.5 w-3.5 text-primary" />
              <span>{copy.starterPacksHeading}</span>
            </div>
            <button
              type="button"
              onClick={onOpenAllPacks}
              className="flint-focus inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              <span>{copy.viewAllPacks}</span>
            </button>
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
            {collections.slice(0, 6).map(col => {
              const done = countInstalledInPack(col);
              return (
                <button
                  key={col.id}
                  type="button"
                  onClick={() => onOpenPack(col.id)}
                  className="flint-focus group flex flex-col justify-between gap-2 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/60 p-3 text-left transition-colors hover:border-primary/50"
                >
                  <div className="space-y-1">
                    <div className="flex w-full items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: col.color || '#8ac5c0' }}
                        />
                        <span className="truncate text-xs font-semibold text-text group-hover:text-primary">
                          {col.name}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] text-text-muted tabular-nums">
                        {copy.itemCount(col.count)}
                      </span>
                    </div>
                    {col.desc && (
                      <p className="line-clamp-2 text-[11px] leading-snug text-text-muted">
                        {col.desc}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[10px] text-text-muted">
                    <span className="font-mono tabular-nums">
                      {copy.packProgress(done, col.skills.length)}
                    </span>
                    <ArrowRight className="h-3 w-3 opacity-60 transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Section 4: Main Catalog Grid */}
      {remainingSkills.length > 0 && (
        <section className="space-y-2.5">
          {showEditorialModules && (
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-text">{copy.discoverCatalogTitle}</h3>
            </div>
          )}
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {remainingSkills.map((item, idx) => {
              const rankIdx = showPodium ? idx + 3 : idx;
              const installed = isInstalledAt(item, level);
              const otherInstalled = !installed && isInstalledAt(item, otherLevel);
              return (
                <SkillCard
                  key={item.installId}
                  copy={copy}
                  item={item}
                  rankIndex={rankIdx}
                  variant="grid"
                  activeSourceIsSkillhub={activeSourceIsSkillhub}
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
                  onTagClick={activeSourceIsSkillhub ? onSelectTag : undefined}
                />
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
