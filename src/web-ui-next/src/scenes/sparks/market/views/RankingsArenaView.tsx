import { Crown, Flame, Sparkles, Star, Trophy } from 'lucide-react';
import { Badge, Button, Card } from '@/ui';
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
  rankBadgeClass,
  topSkillToMarketItem,
  type MarketCopy,
  type RankingsSubTab,
} from '../types';

interface RankingsArenaViewProps {
  copy: MarketCopy;
  subTab: RankingsSubTab;
  categories: readonly MarketCategory[];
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
  onSelectSubTab: (tab: RankingsSubTab) => void;
  onSelectTag: (tag: string) => void;
  onSelectCategory: (categoryCode: string) => void;
  onOpenDetail: (item: MarketItem) => void;
  onToggleFavorite: (item: MarketItem) => void;
  onInstall: (item: MarketItem) => void;
}

export function RankingsArenaView({
  copy,
  subTab,
  categories,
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
  onSelectSubTab,
  onSelectTag,
  onSelectCategory,
  onOpenDetail,
  onToggleFavorite,
  onInstall,
}: RankingsArenaViewProps) {
  const tabs: Array<{ id: RankingsSubTab; label: string; icon: typeof Flame }> = [
    { id: 'hot', label: copy.boardHot, icon: Flame },
    { id: 'featured', label: copy.boardFeatured, icon: Sparkles },
    { id: 'stars', label: copy.boardStars, icon: Star },
    { id: 'leaders', label: copy.boardLeaders, icon: Crown },
  ];

  const categoriesWithTop = categories.filter(c => (c.topSkills?.length ?? 0) > 0);
  const podium = subTab !== 'leaders' && visibleSkills.length >= 3 ? visibleSkills.slice(0, 3) : [];
  const rows = subTab !== 'leaders' ? (podium.length > 0 ? visibleSkills.slice(3) : visibleSkills) : [];

  return (
    <div data-testid="rankings-arena-view" className="space-y-4">
      {/* Arena Hero Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/50 px-4 py-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Trophy className="h-4 w-4 text-amber-500" />
            <h3 className="text-sm font-semibold text-text">{copy.rankingsHeroTitle}</h3>
          </div>
          <p className="text-xs text-text-muted">{copy.rankingsHeroDesc}</p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {tabs.map(t => {
            const Icon = t.icon;
            const active = subTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                disabled={busy}
                onClick={() => onSelectSubTab(t.id)}
                className={`flint-focus inline-flex h-8 items-center gap-1.5 rounded-lg border-[length:var(--flint-hairline)] px-3 text-xs font-medium transition-colors ${
                  active
                    ? 'border-primary/50 bg-primary/15 text-primary'
                    : 'border-border bg-surface text-text-muted hover:border-control-hover hover:text-text'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Mode A: 10 Category Leaders Side-by-Side */}
      {subTab === 'leaders' ? (
        categoriesWithTop.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border p-5 text-center text-xs text-text-muted">
            {copy.leadersEmpty}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {categoriesWithTop.map(cat => (
              <Card key={cat.code} variant="outlined" className="space-y-2.5 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: cat.color || '#8ac5c0' }}
                    />
                    <span className="truncate text-xs font-semibold text-text">{cat.name}</span>
                    <Badge className="font-mono text-[10px] tabular-nums">{cat.count}</Badge>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-[11px] text-primary"
                    onClick={() => onSelectCategory(cat.code)}
                  >
                    {copy.enterCategory}
                  </Button>
                </div>

                <div className="space-y-1.5">
                  {(cat.topSkills ?? []).slice(0, 3).map((sk, idx) => {
                    const rank = sk.categoryRank ?? idx + 1;
                    return (
                      <button
                        key={sk.slug}
                        type="button"
                        onClick={() => {
                          if (!skillhubAnchor) return;
                          const item = topSkillToMarketItem(sk, cat, skillhubAnchor);
                          if (item) onOpenDetail(item);
                        }}
                        className="flint-focus flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface-elevated/50 px-2.5 py-2 text-left transition-colors hover:border-primary/50"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className={`inline-flex h-5 w-6 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-semibold tabular-nums ${rankBadgeClass(rank)}`}
                          >
                            #{rank}
                          </span>
                          <div className="min-w-0">
                            <p className="truncate text-xs font-semibold text-text">
                              {sk.displayName}
                            </p>
                            {sk.oneLiner && (
                              <p className="line-clamp-1 text-[11px] text-text-muted">
                                {sk.oneLiner}
                              </p>
                            )}
                          </div>
                        </div>
                        {sk.stars ? (
                          <span className="shrink-0 font-mono text-[10px] text-text-muted tabular-nums">
                            ★ {formatStars(sk.stars)}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </Card>
            ))}
          </div>
        )
      ) : (
        <>
          {/* Scene Tag Strip inside Rankings */}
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

          {/* Top 3 Podium */}
          {podium.length > 0 && (
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
              {podium.map((item, idx) => {
                const installed = isInstalledAt(item, level);
                const otherInstalled = !installed && isInstalledAt(item, otherLevel);
                return (
                  <SkillCard
                    key={item.installId}
                    copy={copy}
                    item={item}
                    rankIndex={idx}
                    variant="podium"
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

          {/* #4+ High-Density Leaderboard Rows */}
          {rows.length > 0 && (
            <div className="space-y-2">
              {rows.map((item, idx) => {
                const rankIdx = podium.length > 0 ? idx + 3 : idx;
                const installed = isInstalledAt(item, level);
                const otherInstalled = !installed && isInstalledAt(item, otherLevel);
                return (
                  <SkillCard
                    key={item.installId}
                    copy={copy}
                    item={item}
                    rankIndex={rankIdx}
                    variant="row"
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
        </>
      )}
    </div>
  );
}
