import type { MutableRefObject } from 'react';
import {
  Bookmark,
  Check,
  Flame,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { Badge, Button, Input, NativeSelect, ToggleGroup, ToggleGroupItem } from '@/ui';
import type { InstallLevel, MarketBoard, MarketSource } from '../../skillMarket';
import { ALL_SOURCES, type MarketCopy } from '../types';

const toggleKey = (id: string) => `market:${id}`;
const FAV_TOGGLE_KEY = 'board:favorites';

interface MarketTopBarProps {
  copy: MarketCopy;
  hotTerms: readonly string[];
  query: string;
  submittedQuery: string;
  board: MarketBoard;
  featuredOnly: boolean;
  hideInstalled: boolean;
  favoritesOnly: boolean;
  favoritesCount: number;
  activeSourceIsSkillhub: boolean;
  sources: readonly MarketSource[];
  selectedSource: string;
  level: InstallLevel;
  hasProject: boolean;
  totalCount?: number;
  featuredCount?: number;
  currentCategoryLabel: string;
  currentSubCategoryLabel: string;
  tag: string;
  hasActiveFilter: boolean;
  matchedTotal?: number;
  searching: boolean;
  loadingMore: boolean;
  busy: boolean;
  composingRef: MutableRefObject<boolean>;
  onQueryChange: (next: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (value: string) => void;
  onClearQuery: () => void;
  onSubmitSearch: () => void;
  onSelectHotTerm: (term: string) => void;
  onSelectLevel: (level: InstallLevel) => void;
  onSelectBoard: (board: MarketBoard) => void;
  onSelectFavoritesBoard: () => void;
  onToggleFeaturedOnly: () => void;
  onToggleHideInstalled: () => void;
  onChooseSource: (sourceId: string) => void;
  onRefresh: () => void;
  onResetFilters: () => void;
}

export function MarketTopBar({
  copy,
  hotTerms,
  query,
  submittedQuery,
  board,
  featuredOnly,
  hideInstalled,
  favoritesOnly,
  favoritesCount,
  activeSourceIsSkillhub,
  sources,
  selectedSource,
  level,
  hasProject,
  totalCount,
  featuredCount,
  currentCategoryLabel,
  currentSubCategoryLabel,
  tag,
  hasActiveFilter,
  matchedTotal,
  searching,
  loadingMore,
  busy,
  composingRef,
  onQueryChange,
  onCompositionStart,
  onCompositionEnd,
  onClearQuery,
  onSubmitSearch,
  onSelectHotTerm,
  onSelectLevel,
  onSelectBoard,
  onSelectFavoritesBoard,
  onToggleFeaturedOnly,
  onToggleHideInstalled,
  onChooseSource,
  onRefresh,
  onResetFilters,
}: MarketTopBarProps) {
  const boardOptions: Array<{ id: MarketBoard; label: string; icon: typeof Flame }> = [
    { id: 'hot', label: copy.boardHot, icon: Flame },
    { id: 'featured', label: copy.boardFeatured, icon: Sparkles },
    { id: 'stars', label: copy.boardStars, icon: Star },
  ];

  const isSearchMode = Boolean(submittedQuery.trim());

  return (
    <div className="space-y-3 border-b-[length:var(--flint-hairline)] border-border pb-3">
      {/* Row 1: Store Header & Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold tracking-tight text-text">{copy.title}</h2>
          {totalCount ? (
            <Badge className="text-[11px] tabular-nums">
              {copy.skillsSummary(totalCount.toLocaleString())}
            </Badge>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={searching || loadingMore || busy}
          onClick={onRefresh}
          aria-label={copy.refreshLabel}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${searching ? 'animate-spin' : ''}`} />
          {copy.refresh}
        </Button>
      </div>

      {/* Row 2: Search Form + Install Scope (First <input> in DOM for IME focus & tests) */}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={e => {
          e.preventDefault();
          if (!busy && !composingRef.current) onSubmitSearch();
        }}
      >
        <div className="relative min-w-0 flex-1 basis-52">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
          <Input
            className="w-full pr-7 pl-8"
            aria-label={copy.keywords}
            value={query}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={e => onCompositionEnd(e.currentTarget.value)}
            onChange={e => onQueryChange(e.target.value)}
            placeholder={copy.placeholder}
          />
          {query && (
            <button
              type="button"
              aria-label={copy.clearSearch}
              onClick={onClearQuery}
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-text-muted hover:text-text"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <NativeSelect
          className="text-xs"
          aria-label={copy.location}
          value={level}
          disabled={busy}
          onChange={e => onSelectLevel(e.target.value as InstallLevel)}
        >
          <option value="user">{copy.user}</option>
          <option value="project" disabled={!hasProject}>
            {copy.project}
          </option>
        </NativeSelect>
        <Button type="submit" size="sm" disabled={busy}>
          {searching ? copy.searching : copy.search}
        </Button>
      </form>

      {/* Row 3: Quick Board Switcher + Toggles + Source Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {(activeSourceIsSkillhub || favoritesCount > 0) && (
            <ToggleGroup
              aria-label={copy.boardsLabel}
              value={[favoritesOnly ? FAV_TOGGLE_KEY : board]}
              className="flex-wrap"
              disabled={busy}
              onValueChange={([next]) => {
                if (!next) return;
                if (next === FAV_TOGGLE_KEY) {
                  onSelectFavoritesBoard();
                  return;
                }
                onSelectBoard(next as MarketBoard);
              }}
            >
              {activeSourceIsSkillhub &&
                boardOptions.map(opt => {
                  const Icon = opt.icon;
                  return (
                    <ToggleGroupItem key={opt.id} value={opt.id} className="gap-1 text-xs">
                      <Icon className="h-3.5 w-3.5" />
                      <span>{opt.label}</span>
                      {opt.id === 'featured' && featuredCount ? (
                        <span className="ml-0.5 text-[10px] opacity-70 tabular-nums">
                          {featuredCount}
                        </span>
                      ) : null}
                    </ToggleGroupItem>
                  );
                })}
              {favoritesCount > 0 && (
                <ToggleGroupItem value={FAV_TOGGLE_KEY} className="gap-1 text-xs">
                  <Bookmark className="h-3.5 w-3.5" />
                  <span>{copy.boardFavorites}</span>
                  <span className="ml-0.5 text-[10px] opacity-70 tabular-nums">
                    {favoritesCount}
                  </span>
                </ToggleGroupItem>
              )}
            </ToggleGroup>
          )}

          {activeSourceIsSkillhub && isSearchMode && !favoritesOnly && board !== 'featured' && (
            <button
              type="button"
              disabled={busy}
              onClick={onToggleFeaturedOnly}
              className={`flint-focus inline-flex h-7 items-center gap-1 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
                featuredOnly
                  ? 'border-amber-500/50 bg-amber-500/15 text-amber-700 dark:border-amber-400/50 dark:text-amber-300'
                  : 'border-border bg-surface-elevated text-text-muted hover:text-text'
              }`}
            >
              <Sparkles className="h-3 w-3" />
              <span>{copy.featuredOnly}</span>
            </button>
          )}

          {activeSourceIsSkillhub && !favoritesOnly && (
            <button
              type="button"
              role="switch"
              aria-checked={hideInstalled}
              disabled={busy}
              onClick={onToggleHideInstalled}
              className={`flint-focus inline-flex h-7 items-center gap-1 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
                hideInstalled
                  ? 'border-primary/50 bg-primary/15 text-primary'
                  : 'border-border bg-surface-elevated text-text-muted hover:text-text'
              }`}
            >
              {hideInstalled && <Check className="h-3 w-3" />}
              <span>{copy.hideInstalled}</span>
            </button>
          )}
        </div>

        {(sources.length > 0 || selectedSource) && !favoritesOnly && (
          <ToggleGroup
            aria-label={copy.filter}
            value={[toggleKey(selectedSource)]}
            className="flex-wrap"
            disabled={busy}
            onValueChange={([next]) => {
              if (next === toggleKey(ALL_SOURCES)) onChooseSource(ALL_SOURCES);
              else {
                const source = sources.find(s => toggleKey(s.id) === next);
                if (source) onChooseSource(source.id);
              }
            }}
          >
            <ToggleGroupItem value={toggleKey(ALL_SOURCES)} className="text-xs">
              {copy.all}
            </ToggleGroupItem>
            {sources.map(src => (
              <ToggleGroupItem key={src.id} value={toggleKey(src.id)} className="text-xs">
                {src.name}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
      </div>

      {/* Hot Search Chips */}
      {!query.trim() && !favoritesOnly && activeSourceIsSkillhub && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-text-muted">{copy.hotSearchLabel}</span>
          {hotTerms.map(term => (
            <button
              key={term}
              type="button"
              onClick={() => onSelectHotTerm(term)}
              className="rounded-md border border-border/70 bg-surface-elevated/60 px-2 py-0.5 text-text-muted transition-colors hover:border-primary/40 hover:text-primary"
            >
              {term}
            </button>
          ))}
        </div>
      )}

      {/* Active Filter Summary Bar */}
      {(favoritesOnly || (activeSourceIsSkillhub && hasActiveFilter)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface-elevated/50 px-3 py-1.5 text-[11px] text-text-muted">
          <div className="flex flex-wrap items-center gap-1.5">
            <span>{copy.activeFilterLabel}</span>
            {favoritesOnly && <Badge className="text-[10px]">{copy.myFavorites}</Badge>}
            {query.trim() && <Badge className="text-[10px]">{copy.keywordLabel(query.trim())}</Badge>}
            {currentCategoryLabel && <Badge className="text-[10px]">{currentCategoryLabel}</Badge>}
            {currentSubCategoryLabel && (
              <Badge className="text-[10px]">{currentSubCategoryLabel}</Badge>
            )}
            {tag && <Badge className="text-[10px]">#{tag}</Badge>}
            {(featuredOnly || board === 'featured') && (
              <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300">
                {copy.onlyFeatured}
              </Badge>
            )}
            {hideInstalled && <Badge className="text-[10px]">{copy.hideInstalled}</Badge>}
            {!favoritesOnly && typeof matchedTotal === 'number' && (
              <span className="tabular-nums">{copy.matchedCount(matchedTotal.toLocaleString())}</span>
            )}
          </div>
          <button
            type="button"
            onClick={onResetFilters}
            className="font-medium text-primary hover:underline"
          >
            {copy.resetFilters}
          </button>
        </div>
      )}
    </div>
  );
}
