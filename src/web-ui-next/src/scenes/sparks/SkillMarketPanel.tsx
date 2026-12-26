import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  BookOpen,
  ExternalLink,
  Flame,
  Package,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import type { WorkspaceScopeInput } from '@/domains/stores/orchestrationStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Badge, Button, Card, Input, NativeSelect, Progress, ToggleGroup, ToggleGroupItem } from '@/ui';
import {
  fetchMarketCategories,
  fetchMarketCollections,
  fetchMarketDetail,
  formatStars,
  installSkill,
  qualifiedId,
  readFavoriteSkillItems,
  safeMarketUrl,
  searchMarket,
  writeFavoriteSkillItems,
  type InstallLevel,
  type Inventory,
  type MarketBoard,
  type MarketCategoriesResponse,
  type MarketCollection,
  type MarketItem,
  type MarketRelatedSkill,
  type MarketResults,
  type MarketSkillDetail,
  type MarketSource,
} from './skillMarket';
import { hotTermsByLocale, marketCopy } from './skillMarketCopy';
import { SkillMarketCollectionDialog, collectionSkillToMarketItem } from './SkillMarketCollectionDialog';
import { SkillMarketDetailDialog, rankBadgeClass } from './SkillMarketDetailDialog';

interface Props {
  scope: WorkspaceScopeInput;
  inventory: Inventory | null;
  onChanged: () => Promise<void>;
}

// Base UI auto-generates an id for an empty toggle value. Give every option
// a non-empty UI key, never a sentinel that could also be a configured id.
const ALL = '';
const ALL_CATEGORIES = 'all';
const SEARCH_DEBOUNCE_MS = 320;
const toggleKey = (id: string) => `market:${id}`;
const FAV_TOGGLE_KEY = 'board:favorites';

function sourceOptions(rows: MarketResults): MarketSource[] {
  const names = new Map<string, string>();
  for (const source of rows.sources ?? []) {
    if (source.id.trim()) names.set(source.id.trim(), source.name.trim() || source.id);
  }
  // Older hosts only attach ids to individual results. A display name is not an id.
  for (const item of rows.skills) {
    const id = item.sourceId?.trim();
    if (id && !names.has(id)) names.set(id, item.marketName?.trim() || item.source || id);
  }
  return Array.from(names, ([id, name]) => ({ id, name }));
}

function mergeSources(prev: MarketSource[], next: MarketSource[]): MarketSource[] {
  if (!next.length) return prev;
  if (!prev.length) return next;
  const merged = new Map(prev.map(src => [src.id, src]));
  for (const src of next) {
    if (!merged.has(src.id)) merged.set(src.id, src);
  }
  return Array.from(merged.values());
}

function itemSourceLabel(item: MarketItem): string {
  return item.marketName?.trim() || item.source;
}

function baseInstallIdOf(item: MarketItem): string | null {
  const idx = item.installId.indexOf('#');
  return idx > 0 ? item.installId.slice(0, idx + 1) : null;
}

export function SkillMarketPanel({ scope, inventory, onChanged }: Props) {
  const locale = useSettingsConfigStore(s => s.locale);
  const copy = marketCopy[locale];
  const hotTerms = hotTermsByLocale[locale];

  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [board, setBoard] = useState<MarketBoard>('hot');
  const [featuredOnly, setFeaturedOnly] = useState(false);
  const [category, setCategory] = useState<string>(ALL_CATEGORIES);
  const [tag, setTag] = useState<string>('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [favorites, setFavorites] = useState<MarketItem[]>(() => readFavoriteSkillItems());
  const [categoriesMeta, setCategoriesMeta] = useState<MarketCategoriesResponse | null>(null);
  const [collections, setCollections] = useState<MarketCollection[]>([]);
  const [activeCollection, setActiveCollection] = useState<MarketCollection | null>(null);
  const [batchInstalling, setBatchInstalling] = useState(false);
  const [results, setResults] = useState<MarketResults | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sources, setSources] = useState<MarketSource[]>([]);
  const [selectedSource, setSelectedSource] = useState(ALL);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [level, setLevel] = useState<InstallLevel>('user');
  const [installing, setInstalling] = useState('');
  const [notice, setNotice] = useState('');
  const [batchNotice, setBatchNotice] = useState('');
  const [error, setError] = useState<'installFailed' | 'refreshFailed' | 'timeout' | 'invalidReceipt' | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [activeItem, setActiveItem] = useState<MarketItem | null>(null);
  const [activeDetail, setActiveDetail] = useState<MarketSkillDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);

  const request = useRef<AbortController | null>(null);
  const detailReq = useRef<AbortController | null>(null);
  const debounceTimer = useRef<number | null>(null);
  const metaFetchInFlight = useRef<string | null>(null);
  const collectionsFetchInFlight = useRef<string | null>(null);
  const metaSourceRef = useRef<string | null>(null);
  const collectionsSourceRef = useRef<string | null>(null);
  const sourceKinds = useRef<Map<string, 'skillhub' | 'other'>>(new Map());
  const requestedSource = useRef(ALL);
  const firstMountRef = useRef(true);
  const alive = useRef(true);
  const composing = useRef(false);

  const loadSkillhubMetadata = useCallback(
    (sourceId: string, force = false, signal?: AbortSignal) => {
      const target = sourceId || undefined;
      if ((force || metaSourceRef.current !== sourceId) && metaFetchInFlight.current !== sourceId) {
        metaFetchInFlight.current = sourceId;
        void fetchMarketCategories(target, signal)
          .then(meta => {
            if (!alive.current || signal?.aborted || requestedSource.current !== sourceId) return;
            if (meta) {
              metaSourceRef.current = sourceId;
              setCategoriesMeta(meta);
            } else {
              metaSourceRef.current = null;
              setCategoriesMeta(null);
            }
          })
          .finally(() => {
            if (metaFetchInFlight.current === sourceId) metaFetchInFlight.current = null;
          });
      }
      if ((force || collectionsSourceRef.current !== sourceId) && collectionsFetchInFlight.current !== sourceId) {
        collectionsFetchInFlight.current = sourceId;
        void fetchMarketCollections(target, signal)
          .then(res => {
            if (!alive.current || signal?.aborted || requestedSource.current !== sourceId) return;
            if (res && Array.isArray(res.collections)) {
              collectionsSourceRef.current = sourceId;
              setCollections(res.collections);
            } else {
              collectionsSourceRef.current = null;
              setCollections([]);
            }
          })
          .finally(() => {
            if (collectionsFetchInFlight.current === sourceId) collectionsFetchInFlight.current = null;
          });
      }
    },
    [],
  );

  const runSearch = useCallback(
    async (
      nextQuery: string,
      opts?: {
        sourceId?: string;
        nextBoard?: MarketBoard;
        nextCat?: string;
        nextTag?: string;
        nextFeatured?: boolean;
        nextPage?: number;
        append?: boolean;
        retryMeta?: boolean;
      },
    ) => {
      const targetSource = opts?.sourceId ?? selectedSource;
      const targetBoard = opts?.nextBoard ?? board;
      const targetCat = opts?.nextCat ?? category;
      const targetTag = opts?.nextTag ?? tag;
      const targetFeatured = opts?.nextFeatured ?? (featuredOnly || targetBoard === 'featured');
      const targetPage = opts?.nextPage ?? 0;
      const append = opts?.append === true;
      const isKnownOtherSource =
        targetSource !== ALL && sourceKinds.current.get(targetSource) === 'other';

      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      requestedSource.current = targetSource;
      if (append) setLoadingMore(true);
      else {
        setSearching(true);
        setResults(null);
      }
      setSearchFailed(false);

      const trimmed = nextQuery.trim();
      try {
        const rows = await searchMarket(nextQuery, {
          signal: controller.signal,
          sourceId: targetSource || undefined,
          ...(isKnownOtherSource
            ? {}
            : {
                category: targetCat,
                sort: targetBoard,
                tag: targetTag,
                featured: targetFeatured ? true : undefined,
                page: targetPage > 0 ? targetPage : undefined,
              }),
        });
        if (controller.signal.aborted) return;

        for (const item of rows.skills) {
          const sid = item.sourceId?.trim();
          if (sid) {
            sourceKinds.current.set(sid, item.installId.startsWith('skillhub:') ? 'skillhub' : 'other');
          }
        }
        setSubmittedQuery(trimmed);
        setResults(prev => {
          if (!append || !prev) return rows;
          const seen = new Set(prev.skills.map(s => s.installId));
          const extra = rows.skills.filter(s => !seen.has(s.installId));
          const mergedSources =
            prev.sources || rows.sources
              ? mergeSources(prev.sources ?? [], rows.sources ?? [])
              : undefined;
          return {
            ...rows,
            skills: [...prev.skills, ...extra],
            sourceErrors: rows.sourceErrors,
            ...(mergedSources ? { sources: mergedSources } : {}),
          };
        });
        if (!targetSource) {
          const nextSources = sourceOptions(rows);
          setSources(prev => (append ? mergeSources(prev, nextSources) : nextSources));
        }
        if (rows.skills.some(s => s.installId.startsWith('skillhub:'))) {
          loadSkillhubMetadata(targetSource, opts?.retryMeta === true, controller.signal);
        }
      } catch {
        if (!controller.signal.aborted) setSearchFailed(true);
      } finally {
        if (!controller.signal.aborted) {
          setSearching(false);
          setLoadingMore(false);
        }
      }
    },
    [board, category, featuredOnly, loadSkillhubMetadata, selectedSource, tag],
  );

  useEffect(() => {
    alive.current = true;
    void runSearch('', { sourceId: ALL, nextBoard: 'hot', nextCat: ALL_CATEGORIES, nextTag: '', nextFeatured: false });
    return () => {
      alive.current = false;
      if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
      request.current?.abort();
      detailReq.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounced live search when user types (skips initial mount and IME composition)
  useEffect(() => {
    if (firstMountRef.current) {
      firstMountRef.current = false;
      return;
    }
    if (favoritesOnly || composing.current) return;
    if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
    const trimmed = query.trim();
    if (trimmed === submittedQuery) return;
    debounceTimer.current = window.setTimeout(() => {
      if (!composing.current) void runSearch(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, favoritesOnly]);

  const chooseSource = (next: string) => {
    if (next === selectedSource) return;
    if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
    setSelectedSource(next);
    setFavoritesOnly(false);
    // Leaving a scoped, in-flight, or failed view must not replay draft or submitted terms to another provider.
    const mustClearQuery = Boolean(selectedSource || searching || searchFailed);
    const nextQuery = mustClearQuery ? '' : query;
    if (mustClearQuery) {
      setQuery('');
      setSubmittedQuery('');
    }
    const nextIsOther = next !== ALL && sourceKinds.current.get(next) === 'other';
    if (nextIsOther) {
      setBoard('hot');
      setFeaturedOnly(false);
      setCategory(ALL_CATEGORIES);
      setTag('');
      void runSearch(nextQuery, {
        sourceId: next,
        nextBoard: 'hot',
        nextCat: ALL_CATEGORIES,
        nextTag: '',
        nextFeatured: false,
      });
    } else {
      void runSearch(nextQuery, { sourceId: next });
    }
  };

  const openDetail = useCallback(async (item: MarketItem) => {
    setActiveItem(item);
    setActiveDetail(null);
    setDetailError(false);
    detailReq.current?.abort();
    if (!item.installId.startsWith('skillhub:') || !qualifiedId(item.installId)) {
      setDetailLoading(false);
      return;
    }
    const controller = new AbortController();
    detailReq.current = controller;
    setDetailLoading(true);
    try {
      const detail = await fetchMarketDetail(item.installId, controller.signal);
      if (!controller.signal.aborted) {
        if (detail) setActiveDetail(detail);
        else setDetailError(true);
      }
    } finally {
      if (!controller.signal.aborted) {
        setDetailLoading(false);
      }
    }
  }, []);

  const closeDetail = useCallback(() => {
    detailReq.current?.abort();
    setActiveItem(null);
    setActiveDetail(null);
    setDetailError(false);
    setDetailLoading(false);
  }, []);

  const toggleFavorite = useCallback((item: MarketItem) => {
    setFavorites(prev => {
      const exists = prev.some(x => x.installId === item.installId);
      const next = exists ? prev.filter(x => x.installId !== item.installId) : [item, ...prev];
      writeFavoriteSkillItems(next);
      return next;
    });
  }, []);

  const favoriteIds = useMemo(() => new Set(favorites.map(f => f.installId)), [favorites]);

  const skillhubAnchor = useMemo(
    () => results?.skills.find(s => s.installId.startsWith('skillhub:')) ?? null,
    [results],
  );

  const hasActiveFilter =
    Boolean(query.trim()) ||
    category !== ALL_CATEGORIES ||
    Boolean(tag) ||
    featuredOnly ||
    board === 'featured' ||
    favoritesOnly;

  const activeSourceIsSkillhub = useMemo(() => {
    if (selectedSource !== ALL) {
      if (results?.skills.some(s => s.installId.startsWith('skillhub:'))) return true;
      return sourceKinds.current.get(selectedSource) === 'skillhub';
    }
    if (results?.skills.some(s => s.installId.startsWith('skillhub:'))) return true;
    return hasActiveFilter && categoriesMeta !== null && metaSourceRef.current === ALL;
  }, [categoriesMeta, hasActiveFilter, results, selectedSource]);

  const visibleSkills = useMemo(() => {
    if (favoritesOnly) {
      const q = query.trim().toLowerCase();
      return favorites.filter(item => {
        if (category !== ALL_CATEGORIES && item.primaryCategory && item.primaryCategory !== category) {
          return false;
        }
        if (tag && item.useCaseTags && !item.useCaseTags.includes(tag)) {
          return false;
        }
        if (!q) return true;
        return (
          item.name.toLowerCase().includes(q) ||
          (item.oneLiner ?? '').toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q) ||
          (item.author ?? '').toLowerCase().includes(q)
        );
      });
    }
    if (!results) return [];
    return results.skills.filter(item => !selectedSource || item.sourceId?.trim() === selectedSource);
  }, [category, favorites, favoritesOnly, query, results, selectedSource, tag]);

  const isInstalledAt = useCallback(
    (item: MarketItem, targetLevel: InstallLevel) =>
      inventory?.skills.some(s => s.level === targetLevel && s.installationId === item.installId) ?? false,
    [inventory],
  );

  const hasProject = !!(scope.workspaceId || scope.workspacePath);
  const otherLevel: InstallLevel = level === 'user' ? 'project' : 'user';

  const install = async (item: MarketItem, refreshAfter = true): Promise<boolean> => {
    setInstalling(item.installId);
    setError(null);
    setNotice('');
    setBatchNotice('');
    let acknowledged = false;
    try {
      await installSkill(item, level, scope);
      if (!alive.current) return false;
      acknowledged = true;
      setNotice(item.name);
      if (refreshAfter) await onChanged();
      return true;
    } catch (err) {
      if (!alive.current) return false;
      const timedOut = /time.?out|timed out|超时|逾時/i.test(String(err));
      const invalidReceipt = err instanceof Error && err.name === 'InvalidSkillReceipt';
      setUncertain(acknowledged || timedOut || invalidReceipt);
      setError(acknowledged ? 'refreshFailed' : timedOut ? 'timeout' : invalidReceipt ? 'invalidReceipt' : 'installFailed');
      return false;
    } finally {
      if (alive.current) setInstalling('');
    }
  };

  const installCollectionMissing = async (col: MarketCollection) => {
    if (uncertain || !skillhubAnchor || !inventory) return;
    const prefix = baseInstallIdOf(skillhubAnchor);
    if (!prefix) return;
    const targets = col.skills
      .map(s =>
        collectionSkillToMarketItem(
          s,
          prefix,
          itemSourceLabel(skillhubAnchor),
          skillhubAnchor.sourceId,
        ),
      )
      .filter(it => !isInstalledAt(it, level) && qualifiedId(it.installId));
    if (!targets.length) return;
    setBatchInstalling(true);
    setError(null);
    setNotice('');
    setBatchNotice('');
    let okCount = 0;
    let failed = false;
    try {
      for (const it of targets) {
        if (!alive.current) break;
        const ok = await install(it, false);
        if (!ok) {
          failed = true;
          break;
        }
        okCount += 1;
      }
      if (alive.current && okCount > 0) {
        if (failed) {
          await onChanged().catch(() => {});
        } else {
          await onChanged();
          setNotice('');
          setBatchNotice(copy.batchInstallDone(col.name, okCount, targets.length));
        }
      }
    } catch {
      if (alive.current) {
        setUncertain(true);
        setError('refreshFailed');
      }
    } finally {
      if (alive.current) setBatchInstalling(false);
    }
  };

  const resetAllFilters = () => {
    if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
    setQuery('');
    setSubmittedQuery('');
    setBoard('hot');
    setFeaturedOnly(false);
    setCategory(ALL_CATEGORIES);
    setTag('');
    setFavoritesOnly(false);
    setSelectedSource(ALL);
    void runSearch('', { sourceId: ALL, nextBoard: 'hot', nextCat: ALL_CATEGORIES, nextTag: '', nextFeatured: false });
  };

  const openRelated = (rel: MarketRelatedSkill) => {
    if (!activeItem) return;
    const prefix = baseInstallIdOf(activeItem);
    if (!prefix || !qualifiedId(`${prefix}${rel.slug}`)) return;
    const synthetic: MarketItem = {
      installId: `${prefix}${rel.slug}`,
      name: rel.displayName,
      source: activeItem.source,
      description: rel.oneLiner ?? '',
      oneLiner: rel.oneLiner,
      author: rel.author,
      stars: rel.stars,
      categoryRank: rel.categoryRank,
      primaryCategoryName: rel.primaryCategoryName,
      marketName: activeItem.marketName,
      sourceId: activeItem.sourceId,
    };
    void openDetail(synthetic);
  };

  const boardOptions: Array<{ id: MarketBoard; label: string; icon: typeof Flame }> = [
    { id: 'hot', label: copy.boardHot, icon: Flame },
    { id: 'featured', label: copy.boardFeatured, icon: Sparkles },
    { id: 'stars', label: copy.boardStars, icon: Star },
  ];

  const totalCount = activeSourceIsSkillhub ? categoriesMeta?.stats?.total : undefined;
  const featuredCount = activeSourceIsSkillhub ? categoriesMeta?.stats?.featured : undefined;
  const isSearchMode = Boolean(submittedQuery.trim());
  const showCollectionsStrip =
    !hasActiveFilter &&
    board === 'hot' &&
    activeSourceIsSkillhub &&
    collections.length > 0 &&
    Boolean(skillhubAnchor);
  const currentCategoryLabel =
    category === ALL_CATEGORIES
      ? ''
      : categoriesMeta?.categories.find(c => c.code === category)?.name ?? category;
  const canLoadMore = !favoritesOnly && Boolean(results?.hasMore) && activeSourceIsSkillhub;
  const activeInstalled = activeItem ? isInstalledAt(activeItem, level) : false;
  const activeFav = activeItem ? favoriteIds.has(activeItem.installId) : false;

  return (
    <Card render={<section />} variant="outlined" className="space-y-3 p-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold">{copy.title}</h2>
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
          disabled={searching || loadingMore || !!installing || batchInstalling}
          onClick={() => void runSearch(query, { sourceId: selectedSource, retryMeta: activeSourceIsSkillhub })}
          aria-label={copy.refreshLabel}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${searching ? 'animate-spin' : ''}`} />
          {copy.refresh}
        </Button>
      </div>

      {/* Row 1: Board Tabs + Favorites + Independent Featured Toggle + Sources */}
      <div className="flex flex-wrap items-center gap-2">
        {(activeSourceIsSkillhub || favorites.length > 0) && (
          <ToggleGroup
            aria-label={copy.boardsLabel}
            value={[favoritesOnly ? FAV_TOGGLE_KEY : board]}
            className="flex-wrap"
            disabled={!!installing || batchInstalling}
            onValueChange={([next]) => {
              if (!next) return;
              if (next === FAV_TOGGLE_KEY) {
                setFavoritesOnly(true);
                return;
              }
              const b = next as MarketBoard;
              setFavoritesOnly(false);
              setBoard(b);
              const nextFeat = b === 'featured' ? true : featuredOnly && b !== 'hot' ? featuredOnly : false;
              setFeaturedOnly(nextFeat);
              void runSearch(query, { nextBoard: b, nextFeatured: nextFeat });
            }}
          >
            {activeSourceIsSkillhub && boardOptions.map(opt => {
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
            {favorites.length > 0 && (
              <ToggleGroupItem value={FAV_TOGGLE_KEY} className="gap-1 text-xs">
                <Bookmark className="h-3.5 w-3.5" />
                <span>{copy.boardFavorites}</span>
                <span className="ml-0.5 text-[10px] opacity-70 tabular-nums">
                  {favorites.length}
                </span>
              </ToggleGroupItem>
            )}
          </ToggleGroup>
        )}

        {activeSourceIsSkillhub && isSearchMode && !favoritesOnly && board !== 'featured' && (
          <button
            type="button"
            disabled={!!installing || batchInstalling}
            onClick={() => {
              const nextFeat = !featuredOnly;
              setFeaturedOnly(nextFeat);
              void runSearch(query, { nextFeatured: nextFeat });
            }}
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

        {(sources.length > 0 || selectedSource) && !favoritesOnly && (
          <ToggleGroup
            aria-label={copy.filter}
            value={[toggleKey(selectedSource)]}
            className="flex-wrap"
            disabled={!!installing || batchInstalling}
            onValueChange={([next]) => {
              if (next === toggleKey(ALL)) chooseSource(ALL);
              else {
                const source = sources.find(s => toggleKey(s.id) === next);
                if (source) chooseSource(source.id);
              }
            }}
          >
            <ToggleGroupItem value={toggleKey(ALL)} className="text-xs">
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

      {/* Row 2: Search + Install Scope */}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={e => {
          e.preventDefault();
          if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
          if (!installing && !batchInstalling && !composing.current) {
            setFavoritesOnly(false);
            void runSearch(query, { sourceId: selectedSource });
          }
        }}
      >
        <div className="relative min-w-0 flex-1 basis-44">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
          <Input
            className="w-full pr-7 pl-8"
            aria-label={copy.keywords}
            value={query}
            onCompositionStart={() => {
              composing.current = true;
              if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
            }}
            onCompositionEnd={e => {
              composing.current = false;
              const nextValue = e.currentTarget.value;
              if (nextValue !== query) setQuery(nextValue);
              if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
              if (!favoritesOnly && nextValue.trim() !== submittedQuery) {
                debounceTimer.current = window.setTimeout(() => {
                  if (!composing.current) void runSearch(nextValue);
                }, SEARCH_DEBOUNCE_MS);
              }
            }}
            onChange={e => setQuery(e.target.value)}
            placeholder={copy.placeholder}
          />
          {query && (
            <button
              type="button"
              aria-label={copy.clearSearch}
              onClick={() => {
                if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
                setQuery('');
                if (!favoritesOnly) void runSearch('', { sourceId: selectedSource });
              }}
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
          disabled={!!installing || batchInstalling}
          onChange={e => setLevel(e.target.value as InstallLevel)}
        >
          <option value="user">{copy.user}</option>
          <option value="project" disabled={!hasProject}>
            {copy.project}
          </option>
        </NativeSelect>
        <Button type="submit" size="sm" disabled={!!installing || batchInstalling}>
          {searching ? copy.searching : copy.search}
        </Button>
      </form>

      {/* Compact Hot Search Chips */}
      {!query.trim() && !favoritesOnly && activeSourceIsSkillhub && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-text-muted">{copy.hotSearchLabel}</span>
          {hotTerms.map(term => (
            <button
              key={term}
              type="button"
              onClick={() => {
                if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
                setQuery(term);
                void runSearch(term, { sourceId: selectedSource });
              }}
              className="rounded-md border border-border/70 bg-surface-elevated/60 px-2 py-0.5 text-text-muted transition-colors hover:border-primary/40 hover:text-primary"
            >
              {term}
            </button>
          ))}
        </div>
      )}

      {/* Row 3: Primary Categories Strip */}
      {activeSourceIsSkillhub && categoriesMeta && categoriesMeta.categories.length > 0 && (
        <div aria-label={copy.categoriesLabel} className="flex items-center gap-1.5 overflow-x-auto pb-1">
          <button
            type="button"
            onClick={() => {
              setCategory(ALL_CATEGORIES);
              if (!favoritesOnly) void runSearch(query, { nextCat: ALL_CATEGORIES });
            }}
            className={`flint-focus inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
              category === ALL_CATEGORIES
                ? 'border-primary/60 bg-primary/15 text-primary'
                : 'border-border bg-surface-elevated text-text-muted hover:border-control-hover hover:text-text'
            }`}
          >
            <span>{copy.allCategories}</span>
            {totalCount ? (
              <span className="text-[10px] opacity-70 tabular-nums">
                {totalCount.toLocaleString()}
              </span>
            ) : null}
          </button>
          {categoriesMeta.categories.map(cat => {
            const active = category === cat.code;
            return (
              <button
                key={cat.code}
                type="button"
                title={cat.desc || cat.enName || cat.name}
                onClick={() => {
                  const nextCat = active ? ALL_CATEGORIES : cat.code;
                  setCategory(nextCat);
                  if (!favoritesOnly) void runSearch(query, { nextCat });
                }}
                className={`flint-focus inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
                  active
                    ? 'border-primary/60 bg-primary/15 text-primary'
                    : 'border-border bg-surface-elevated text-text-muted hover:border-control-hover hover:text-text'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: cat.color || '#8ac5c0' }}
                />
                <span>{cat.name}</span>
                <span className="text-[10px] opacity-70 tabular-nums">{cat.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Row 4: Scene Tag Quick Filters */}
      {activeSourceIsSkillhub && categoriesMeta && categoriesMeta.hotTags.length > 0 && (
        <div aria-label={copy.sceneTagsLabel} className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          <span className="shrink-0 text-[11px] text-text-muted">{copy.sceneLabel}</span>
          {categoriesMeta.hotTags.slice(0, 12).map(t => {
            const active = tag === t.tag;
            return (
              <button
                key={t.tag}
                type="button"
                onClick={() => {
                  const nextTag = active ? '' : t.tag;
                  setTag(nextTag);
                  if (!favoritesOnly) void runSearch(query, { nextTag });
                }}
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

      {/* Active Filter Summary Bar */}
      {(favoritesOnly || (activeSourceIsSkillhub && hasActiveFilter)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface-elevated/50 px-3 py-1.5 text-[11px] text-text-muted">
          <div className="flex flex-wrap items-center gap-1.5">
            <span>{copy.activeFilterLabel}</span>
            {favoritesOnly && <Badge className="text-[10px]">{copy.myFavorites}</Badge>}
            {query.trim() && <Badge className="text-[10px]">{copy.keywordLabel(query.trim())}</Badge>}
            {currentCategoryLabel && <Badge className="text-[10px]">{currentCategoryLabel}</Badge>}
            {tag && <Badge className="text-[10px]">#{tag}</Badge>}
            {(featuredOnly || board === 'featured') && (
              <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300">
                {copy.onlyFeatured}
              </Badge>
            )}
            {!favoritesOnly && typeof results?.total === 'number' && (
              <span className="tabular-nums">{copy.matchedCount(results.total.toLocaleString())}</span>
            )}
          </div>
          <button
            type="button"
            onClick={resetAllFilters}
            className="font-medium text-primary hover:underline"
          >
            {copy.resetFilters}
          </button>
        </div>
      )}

      {/* Curated Starter Packs (Unfiltered Discovery Home Only) */}
      {showCollectionsStrip && (
        <div className="space-y-2 pt-0.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-text-muted">
            <Package className="h-3.5 w-3.5 text-primary" />
            <span>{copy.starterPacksHeading}</span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {collections.slice(0, 6).map(col => (
              <button
                key={col.id}
                type="button"
                onClick={() => setActiveCollection(col)}
                className="flint-focus group flex flex-col gap-1 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/60 p-2.5 text-left transition-colors hover:border-primary/50"
              >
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
                  <p className="line-clamp-1 text-[11px] text-text-muted">{col.desc}</p>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {results?.sourceErrors.map((err, i) => {
        // Only show configured labels, never raw host errors, URLs or response bodies.
        const source = sources.find(s => err.startsWith(`${s.name}:`));
        return (
          <p key={i} role="status" className="text-xs text-warning">
            {source && `${source.name}: `}{copy.sourceFailed}
          </p>
        );
      })}
      {searchFailed && <p role="alert" className="text-xs text-danger">{copy.searchFailed}</p>}
      {error && <p role="alert" className="text-xs text-danger">{copy[error]}</p>}
      {uncertain && (
        <Button
          size="sm"
          onClick={() =>
            void onChanged()
              .then(() => {
                setUncertain(false);
                setError(null);
              })
              .catch(() => setError('refreshFailed'))
          }
        >
          {copy.verify}
        </Button>
      )}
      {(installing || batchInstalling) && (
        <div role="status" className="space-y-2 text-xs">
          <Progress value={null} aria-label={copy.installing} />
          <span>{copy.waiting}</span>
        </div>
      )}
      {notice && <p role="status" className="text-xs text-success">{copy.received(notice)}</p>}
      {batchNotice && <p role="status" className="text-xs text-success">{batchNotice}</p>}
      {!searching && (favoritesOnly ? visibleSkills.length === 0 : results && !results.sourceErrors.length && visibleSkills.length === 0) && (
        <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-text-muted">
          {favoritesOnly ? copy.emptyFavorites : activeSourceIsSkillhub ? copy.emptyFiltered : copy.empty}
        </div>
      )}

      {/* Ranked Skill Card Grid */}
      {visibleSkills.length > 0 && (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {visibleSkills.map((item, idx) => {
            const installed = isInstalledAt(item, level);
            const otherInstalled = !installed && isInstalledAt(item, otherLevel);
            const fav = favoriteIds.has(item.installId);
            const valid = qualifiedId(item.installId);
            const detailUrl = safeMarketUrl(item.url, item.installId);
            const sourceLabel = itemSourceLabel(item);
            const displayRank = item.boardRank ?? item.categoryRank ?? item.globalRank ?? idx + 1;
            const summaryText = item.oneLiner || item.description;
            const stars = item.stars ?? item.installs ?? 0;
            return (
              <article
                key={item.installId}
                data-market-item={valid ? item.installId : undefined}
                className="flex flex-col justify-between gap-2.5 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/60 p-3 transition-colors duration-[var(--flint-duration-fast)] hover:border-control-hover"
              >
                <div className="min-w-0 space-y-1.5">
                  <div className="flex items-start justify-between gap-2" title={valid ? item.installId : undefined}>
                    <div className="flex min-w-0 items-center gap-1.5">
                      {activeSourceIsSkillhub && (
                        isSearchMode && item.globalRank ? (
                          <span className="inline-flex h-5 shrink-0 items-center rounded border border-border bg-surface px-1.5 font-mono text-[10px] font-medium text-text-muted tabular-nums">
                            {copy.globalRankBadge(item.globalRank)}
                          </span>
                        ) : (
                          <span
                            className={`inline-flex h-5 shrink-0 items-center rounded border px-1.5 font-mono text-[10px] font-semibold tabular-nums ${rankBadgeClass(displayRank)}`}
                          >
                            #{displayRank}
                          </span>
                        )
                      )}
                      <button
                        type="button"
                        onClick={() => void openDetail(item)}
                        className="truncate text-left text-sm font-semibold hover:text-primary"
                      >
                        {item.name}
                      </button>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {item.featured && (
                        <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:border-amber-400/40 dark:text-amber-300">
                          {copy.featuredBadge}
                        </Badge>
                      )}
                      {stars > 0 && (
                        <span className="inline-flex items-center rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-muted tabular-nums">
                          ★ {formatStars(stars)}
                        </span>
                      )}
                      <Badge className="text-[10px]">{sourceLabel}</Badge>
                    </div>
                  </div>

                  {(item.author || item.primaryCategoryName) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-text-muted">
                      {item.author && <span className="font-mono">{item.author}</span>}
                      {item.author && item.primaryCategoryName && <span>·</span>}
                      {item.primaryCategoryName && (
                        <span className="text-primary">{item.primaryCategoryName}</span>
                      )}
                    </div>
                  )}

                  {summaryText ? (
                    <p className="line-clamp-2 break-words text-xs leading-relaxed text-text-muted">
                      {summaryText}
                    </p>
                  ) : null}

                  {item.useCaseTags && item.useCaseTags.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {item.useCaseTags.slice(0, 3).map(tg => (
                        <span
                          key={tg}
                          className="rounded border border-border/70 bg-surface px-1.5 py-0.5 text-[10px] text-text-muted"
                        >
                          {tg}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t-[length:var(--flint-hairline)] border-border/70 pt-2">
                  <div className="flex items-center gap-1">
                    {item.installId.startsWith('skillhub:') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 gap-1 px-2 text-xs"
                        onClick={() => void openDetail(item)}
                      >
                        <BookOpen className="h-3.5 w-3.5" />
                        {copy.useGuide}
                      </Button>
                    )}
                    <button
                      type="button"
                      aria-label={fav ? copy.unfavoriteLabel(item.name) : copy.favoriteLabel(item.name)}
                      title={fav ? copy.unfavoriteTitle : copy.favoriteTitle}
                      onClick={() => toggleFavorite(item)}
                      className={`flint-focus inline-flex h-7 w-7 items-center justify-center rounded-md border-[length:var(--flint-hairline)] transition-colors ${
                        fav
                          ? 'border-amber-500/45 bg-amber-500/15 text-amber-600 dark:text-amber-300'
                          : 'border-transparent text-text-muted hover:border-border hover:text-text'
                      }`}
                    >
                      <Bookmark className={`h-3.5 w-3.5 ${fav ? 'fill-current' : ''}`} />
                    </button>
                    {detailUrl && (
                      <a
                        href={detailUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={copy.detailLabel(item.name)}
                        className="flint-focus inline-flex h-7 items-center gap-1 rounded-md border-[length:var(--flint-hairline)] border-control-edge bg-surface-elevated px-2 text-label font-medium text-text-muted transition-colors duration-[var(--flint-duration-fast)] hover:border-control-hover hover:text-text"
                      >
                        <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                        <span>{copy.details}</span>
                      </a>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {otherInstalled && (
                      <span className="text-[10px] text-text-muted">
                        {otherLevel === 'user' ? copy.userInstalled : copy.projectInstalled}
                      </span>
                    )}
                    <Button
                      size="sm"
                      disabled={!inventory || installed || !!installing || batchInstalling || uncertain || !valid || (level === 'project' && !hasProject)}
                      onClick={() => void install(item)}
                    >
                      {installed ? copy.installed : !inventory ? copy.unverified : copy.install}
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Load More Pagination (works for ALL and single SkillHub source) */}
      {canLoadMore && results && (
        <div className="flex items-center justify-center pt-1">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={loadingMore || searching}
            onClick={() =>
              void runSearch(query, {
                sourceId: selectedSource,
                nextPage: (results.page ?? 0) + 1,
                append: true,
              })
            }
          >
            {loadingMore
              ? copy.loadingMore
              : copy.loadMoreProgress(
                  results.skills.length.toLocaleString(),
                  results.total ? results.total.toLocaleString() : undefined,
                )}
          </Button>
        </div>
      )}

      <SkillMarketDetailDialog
        copy={copy}
        activeItem={activeItem}
        activeDetail={activeDetail}
        detailLoading={detailLoading}
        detailError={detailError}
        inventory={inventory}
        level={level}
        hasProject={hasProject}
        installed={activeInstalled}
        installing={!!installing}
        batchInstalling={batchInstalling}
        uncertain={uncertain}
        favorited={activeFav}
        sourceLabel={activeItem ? itemSourceLabel(activeItem) : ''}
        onClose={closeDetail}
        onToggleFavorite={toggleFavorite}
        onInstall={item => void install(item)}
        onOpenRelated={openRelated}
      />

      <SkillMarketCollectionDialog
        copy={copy}
        activeCollection={activeCollection}
        skillhubAnchor={skillhubAnchor}
        inventory={inventory}
        level={level}
        hasProject={hasProject}
        installing={!!installing}
        batchInstalling={batchInstalling}
        uncertain={uncertain}
        sourceLabel={skillhubAnchor ? itemSourceLabel(skillhubAnchor) : ''}
        isInstalledAt={isInstalledAt}
        onClose={() => setActiveCollection(null)}
        onOpenDetail={item => void openDetail(item)}
        onInstallItem={item => void install(item)}
        onInstallMissing={col => void installCollectionMissing(col)}
      />
    </Card>
  );
}
