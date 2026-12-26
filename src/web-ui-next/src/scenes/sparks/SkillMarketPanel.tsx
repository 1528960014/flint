import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  BookOpen,
  Check,
  Copy,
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
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  NativeSelect,
  Progress,
  ToggleGroup,
  ToggleGroupItem,
} from '@/ui';
import {
  fetchMarketCategories,
  fetchMarketCollections,
  fetchMarketDetail,
  formatStars,
  installSkill,
  qualifiedId,
  readFavoriteSkillItems,
  safeGithubUrl,
  safeMarketUrl,
  searchMarket,
  writeFavoriteSkillItems,
  type InstallLevel,
  type Inventory,
  type MarketBoard,
  type MarketCategoriesResponse,
  type MarketCollection,
  type MarketItem,
  type MarketResults,
  type MarketSkillDetail,
  type MarketSource,
} from './skillMarket';
import { marketCopy } from './skillMarketCopy';

interface Props {
  scope: WorkspaceScopeInput;
  inventory: Inventory | null;
  onChanged: () => Promise<void>;
}

// Base UI auto-generates an id for an empty toggle value. Give every option
// a non-empty UI key, never a sentinel that could also be a configured id.
const ALL = '';
const ALL_CATEGORIES = 'all';
const toggleKey = (id: string) => `market:${id}`;
const HOT_TERMS = ['前端', 'PPT', '翻译', '爬虫', '代码审查', '数据库'];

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

function rankBadgeClass(rank: number): string {
  if (rank === 1) {
    return 'border-amber-500/45 bg-amber-500/15 text-amber-700 dark:border-amber-400/60 dark:bg-amber-400/15 dark:text-amber-300';
  }
  if (rank === 2) {
    return 'border-slate-400/50 bg-slate-500/10 text-slate-700 dark:border-slate-300/50 dark:bg-slate-300/15 dark:text-slate-200';
  }
  if (rank === 3) {
    return 'border-orange-500/45 bg-orange-500/15 text-orange-700 dark:border-orange-400/50 dark:bg-orange-400/15 dark:text-orange-300';
  }
  if (rank <= 10) {
    return 'border-primary/40 bg-primary/10 text-primary';
  }
  return 'border-border bg-surface-elevated text-text-muted';
}

function renderInlineCodeText(raw: string) {
  const parts = raw.split(/(`[^`]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith('`') && part.endsWith('`') && part.length > 2 ? (
      <code
        key={idx}
        className="rounded bg-surface-elevated px-1 py-0.5 font-mono text-[11px] text-primary"
      >
        {part.slice(1, -1)}
      </code>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

function baseInstallIdOf(item: MarketItem): string | null {
  const idx = item.installId.indexOf('#');
  return idx > 0 ? item.installId.slice(0, idx + 1) : null;
}

function collectionSkillToMarketItem(
  skill: MarketCollection['skills'][number],
  skillhubPrefix: string,
  marketName: string,
  sourceId?: string,
): MarketItem {
  const baseUrl = skillhubPrefix.replace(/^skillhub:/, '').replace(/#$/, '');
  return {
    installId: `${skillhubPrefix}${skill.slug}`,
    name: skill.displayName,
    source: baseUrl,
    description: skill.oneLiner || skill.summaryZh || skill.displayName,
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
    url: skill.detailUrl,
    marketName,
    sourceId,
  };
}

export function SkillMarketPanel({ scope, inventory, onChanged }: Props) {
  const copy = marketCopy[useSettingsConfigStore(s => s.locale)];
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
  const [detailFailed, setDetailFailed] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');
  const request = useRef<AbortController | null>(null);
  const detailReq = useRef<AbortController | null>(null);
  const requestedSource = useRef(ALL);
  const metaFetchInFlight = useRef(false);
  const collectionsFetchInFlight = useRef(false);
  const alive = useRef(true);
  const composing = useRef(false);

  const loadSkillhubMetadata = useCallback(
    (sourceId: string | undefined, force = false, signal?: AbortSignal) => {
      if ((force || !categoriesMeta) && !metaFetchInFlight.current) {
        metaFetchInFlight.current = true;
        void fetchMarketCategories(sourceId || undefined, signal)
          .then(meta => {
            if (meta && alive.current) setCategoriesMeta(meta);
          })
          .finally(() => {
            metaFetchInFlight.current = false;
          });
      }
      if ((force || collections.length === 0) && !collectionsFetchInFlight.current) {
        collectionsFetchInFlight.current = true;
        void fetchMarketCollections(sourceId || undefined, signal)
          .then(res => {
            if (res && alive.current && Array.isArray(res.collections)) {
              setCollections(res.collections);
            }
          })
          .finally(() => {
            collectionsFetchInFlight.current = false;
          });
      }
    },
    [categoriesMeta, collections.length],
  );

  const runSearch = useCallback(
    async (
      nextQuery: string,
      sourceId: string,
      opts?: {
        nextBoard?: MarketBoard;
        nextCat?: string;
        nextTag?: string;
        nextFeatured?: boolean;
        nextPage?: number;
        append?: boolean;
        retryMeta?: boolean;
      },
    ) => {
      const targetBoard = opts?.nextBoard ?? board;
      const targetCat = opts?.nextCat ?? category;
      const targetTag = opts?.nextTag ?? tag;
      const targetFeatured = opts?.nextFeatured ?? (featuredOnly || targetBoard === 'featured');
      const targetPage = opts?.nextPage ?? 0;
      const append = opts?.append === true;

      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      requestedSource.current = sourceId;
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
          sourceId: sourceId || undefined,
          category: targetCat,
          sort: targetBoard,
          tag: targetTag,
          featured: targetFeatured ? true : undefined,
          page: targetPage > 0 ? targetPage : undefined,
        });
        if (controller.signal.aborted) return;
        setSubmittedQuery(trimmed);
        setResults(prev => {
          if (!append || !prev) return rows;
          const seen = new Set(prev.skills.map(s => s.installId));
          const extra = rows.skills.filter(s => !seen.has(s.installId));
          return {
            ...rows,
            skills: [...prev.skills, ...extra],
            sourceErrors: rows.sourceErrors,
          };
        });
        if (!sourceId) setSources(sourceOptions(rows));
        if (rows.skills.some(s => s.installId.startsWith('skillhub:'))) {
          loadSkillhubMetadata(sourceId || undefined, opts?.retryMeta === true, controller.signal);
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
    [board, category, featuredOnly, loadSkillhubMetadata, tag],
  );

  useEffect(() => {
    alive.current = true;
    void runSearch('', ALL, { nextBoard: 'hot', nextCat: ALL_CATEGORIES, nextTag: '', nextFeatured: false });
    return () => {
      alive.current = false;
      request.current?.abort();
      detailReq.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const chooseSource = (next: string) => {
    if (next === selectedSource) return;
    setSelectedSource(next);
    // An all-source page can be filtered locally. Leaving a scoped page must
    // not replay submitted or draft terms to another provider on refresh.
    if (selectedSource || searching || searchFailed) {
      setQuery('');
      setSubmittedQuery('');
    }
    if (requestedSource.current || searching || searchFailed) {
      void runSearch('', next);
    }
  };

  const openDetail = useCallback(async (item: MarketItem) => {
    setActiveItem(item);
    setActiveDetail(null);
    setDetailFailed(false);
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
        else setDetailFailed(true);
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
    setDetailFailed(false);
    setDetailLoading(false);
  }, []);

  const copyText = useCallback((key: string, text: string) => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => undefined);
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey(prev => (prev === key ? '' : prev));
    }, 1800);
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
    () => results?.skills.find(s => s.installId.startsWith('skillhub:') && qualifiedId(s.installId)) ?? null,
    [results],
  );

  const activeSourceIsSkillhub = useMemo(() => {
    if (!selectedSource) return true;
    const match = results?.skills.find(s => s.sourceId?.trim() === selectedSource);
    return !match || match.installId.startsWith('skillhub:');
  }, [results, selectedSource]);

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
    return results?.skills.filter(item => !selectedSource || item.sourceId?.trim() === selectedSource) ?? [];
  }, [category, favorites, favoritesOnly, query, results, selectedSource, tag]);

  const hasProject = !!(scope.workspaceId || scope.workspacePath);
  const isInstalledAt = useCallback(
    (item: MarketItem, targetLevel: InstallLevel) =>
      inventory?.skills.some(s => s.level === targetLevel && s.installationId === item.installId) ?? false,
    [inventory],
  );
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
    if (!skillhubAnchor || !inventory) return;
    if (level === 'project' && !hasProject) return;
    const prefix = baseInstallIdOf(skillhubAnchor);
    if (!prefix) return;
    const targets = col.skills
      .map(s =>
        collectionSkillToMarketItem(
          s,
          prefix,
          skillhubAnchor.marketName?.trim() || skillhubAnchor.source,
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
    try {
      for (const it of targets) {
        if (!alive.current) break;
        const ok = await install(it, false);
        if (!ok) break;
        okCount += 1;
      }
      if (alive.current && okCount > 0) {
        await onChanged();
        setNotice('');
        setBatchNotice(`已完成合集「${col.name}」安装：成功 ${okCount} / ${targets.length}`);
      }
    } finally {
      if (alive.current) setBatchInstalling(false);
    }
  };

  const resetAllFilters = () => {
    setQuery('');
    setSubmittedQuery('');
    setBoard('hot');
    setFeaturedOnly(false);
    setCategory(ALL_CATEGORIES);
    setTag('');
    setFavoritesOnly(false);
    setSelectedSource(ALL);
    void runSearch('', ALL, { nextBoard: 'hot', nextCat: ALL_CATEGORIES, nextTag: '', nextFeatured: false });
  };

  const openRelated = (rel: NonNullable<MarketSkillDetail['relatedSkills']>[number]) => {
    if (!activeItem) return;
    const prefix = baseInstallIdOf(activeItem);
    if (!prefix) return;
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

  const totalCount = categoriesMeta?.stats?.total;
  const featuredCount = categoriesMeta?.stats?.featured;
  const hasRichCatalog = Boolean(categoriesMeta?.categories.length);
  const hasActiveFilter =
    Boolean(submittedQuery.trim()) ||
    category !== ALL_CATEGORIES ||
    Boolean(tag) ||
    featuredOnly ||
    board === 'featured' ||
    favoritesOnly;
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
  const canLoadMore = !favoritesOnly && Boolean(results?.hasMore) && !selectedSource;
  const activeInstalled = activeItem ? isInstalledAt(activeItem, level) : false;
  const activeFav = activeItem ? favoriteIds.has(activeItem.installId) : false;
  const boardOptions: Array<{ id: MarketBoard; label: string; icon: typeof Flame }> = [
    { id: 'hot', label: copy.boardHot, icon: Flame },
    { id: 'featured', label: copy.boardFeatured, icon: Sparkles },
    { id: 'stars', label: copy.boardStars, icon: Star },
  ];

  return (
    <Card render={<section />} variant="outlined" className="space-y-3 p-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold">{copy.title}</h2>
          {totalCount ? (
            <Badge className="text-[11px] tabular-nums">
              {totalCount.toLocaleString()} 技能 · {categoriesMeta?.categories.length || 10} 大分类
            </Badge>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={searching || loadingMore || !!installing || batchInstalling}
          onClick={() => void runSearch(query, selectedSource, { retryMeta: true })}
          aria-label={copy.refreshLabel}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${searching ? 'animate-spin' : ''}`} />
          {copy.refresh}
        </Button>
      </div>

      {/* Row 1: Search Form + Install Scope */}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={e => {
          e.preventDefault();
          if (!installing && !batchInstalling && !composing.current) {
            setFavoritesOnly(false);
            void runSearch(query, selectedSource);
          }
        }}
      >
        <div className="relative min-w-0 flex-1 basis-44">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
          <Input
            className="w-full pr-7 pl-8"
            aria-label={copy.keywords}
            value={query}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onChange={e => setQuery(e.target.value)}
            placeholder={copy.placeholder}
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索词"
              onClick={() => {
                setQuery('');
                if (!favoritesOnly) void runSearch('', selectedSource);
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
          <option value="project" disabled={!hasProject}>{copy.project}</option>
        </NativeSelect>
        <Button type="submit" size="sm" disabled={!!installing || batchInstalling}>
          {searching ? copy.searching : copy.search}
        </Button>
      </form>

      {/* Row 2: Ranking Boards + Favorites + Source Filter */}
      <div className="flex flex-wrap items-center gap-2">
        {(hasRichCatalog || favorites.length > 0) && activeSourceIsSkillhub && (
          <ToggleGroup
            aria-label="排行榜维度"
            value={[favoritesOnly ? '__fav__' : board]}
            className="flex-wrap"
            disabled={!!installing || batchInstalling}
            onValueChange={([next]) => {
              if (!next) return;
              if (next === '__fav__') {
                setFavoritesOnly(true);
                return;
              }
              const b = next as MarketBoard;
              setFavoritesOnly(false);
              setBoard(b);
              const nextFeat = b === 'featured';
              setFeaturedOnly(nextFeat);
              void runSearch(query, selectedSource, { nextBoard: b, nextFeatured: nextFeat });
            }}
          >
            {boardOptions.map(opt => {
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
              <ToggleGroupItem value="__fav__" className="gap-1 text-xs">
                <Bookmark className="h-3.5 w-3.5" />
                <span>{copy.favorites}</span>
                <span className="ml-0.5 text-[10px] opacity-70 tabular-nums">
                  {favorites.length}
                </span>
              </ToggleGroupItem>
            )}
          </ToggleGroup>
        )}

        {hasRichCatalog && isSearchMode && !favoritesOnly && board !== 'featured' && activeSourceIsSkillhub && (
          <button
            type="button"
            onClick={() => {
              const nextFeat = !featuredOnly;
              setFeaturedOnly(nextFeat);
              void runSearch(query, selectedSource, { nextFeatured: nextFeat });
            }}
            className={`flint-focus inline-flex h-7 items-center gap-1 rounded-full border-[length:var(--flint-hairline)] px-2.5 text-xs font-medium transition-colors ${
              featuredOnly
                ? 'border-amber-500/50 bg-amber-500/15 text-amber-700 dark:border-amber-400/50 dark:text-amber-300'
                : 'border-border bg-surface-elevated text-text-muted hover:text-text'
            }`}
          >
            <Sparkles className="h-3 w-3" />
            <span>{copy.onlyFeatured}</span>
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
            <ToggleGroupItem value={toggleKey(ALL)} className="text-xs">{copy.all}</ToggleGroupItem>
            {sources.map(src => (
              <ToggleGroupItem key={src.id} value={toggleKey(src.id)} className="text-xs">{src.name}</ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
      </div>

      {/* Hot Search Chips */}
      {hasRichCatalog && !query.trim() && !favoritesOnly && activeSourceIsSkillhub && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-text-muted">热搜：</span>
          {HOT_TERMS.map(term => (
            <button
              key={term}
              type="button"
              onClick={() => {
                setQuery(term);
                void runSearch(term, selectedSource);
              }}
              className="rounded-md border border-border/70 bg-surface-elevated/60 px-2 py-0.5 text-text-muted transition-colors hover:border-primary/40 hover:text-primary"
            >
              {term}
            </button>
          ))}
        </div>
      )}

      {/* Row 3: 10 Primary Categories Strip */}
      {activeSourceIsSkillhub && categoriesMeta && categoriesMeta.categories.length > 0 && (
        <div
          aria-label="按分类筛选"
          className="flex items-center gap-1.5 overflow-x-auto pb-1"
        >
          <button
            type="button"
            onClick={() => {
              setCategory(ALL_CATEGORIES);
              if (!favoritesOnly) void runSearch(query, selectedSource, { nextCat: ALL_CATEGORIES });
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
                  if (!favoritesOnly) void runSearch(query, selectedSource, { nextCat });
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
        <div
          aria-label="场景标签筛选"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
        >
          <span className="shrink-0 text-[11px] text-text-muted">场景：</span>
          {categoriesMeta.hotTags.slice(0, 12).map(t => {
            const active = tag === t.tag;
            return (
              <button
                key={t.tag}
                type="button"
                onClick={() => {
                  const nextTag = active ? '' : t.tag;
                  setTag(nextTag);
                  if (!favoritesOnly) void runSearch(query, selectedSource, { nextTag });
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
      {hasActiveFilter && hasRichCatalog && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface-elevated/50 px-3 py-1.5 text-[11px] text-text-muted">
          <div className="flex flex-wrap items-center gap-1.5">
            <span>当前筛选：</span>
            {favoritesOnly && <Badge className="text-[10px]">我的收藏</Badge>}
            {submittedQuery.trim() && <Badge className="text-[10px]">关键词“{submittedQuery.trim()}”</Badge>}
            {currentCategoryLabel && <Badge className="text-[10px]">{currentCategoryLabel}</Badge>}
            {tag && <Badge className="text-[10px]">#{tag}</Badge>}
            {(featuredOnly || board === 'featured') && (
              <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300">
                仅官方精选
              </Badge>
            )}
            {!favoritesOnly && typeof results?.total === 'number' && (
              <span className="tabular-nums">· 共 {results.total.toLocaleString()} 个匹配</span>
            )}
          </div>
          <button
            type="button"
            onClick={resetAllFilters}
            className="font-medium text-primary hover:underline"
          >
            重置筛选
          </button>
        </div>
      )}

      {/* Curated Starter Packs */}
      {showCollectionsStrip && (
        <div className="space-y-2 pt-0.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-text-muted">
            <Package className="h-3.5 w-3.5 text-primary" />
            <span>{copy.starterPacks}</span>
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
                    {col.count} 项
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

      {/* Sanitized Diagnostics & Status Banners */}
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
              .then(() => { setUncertain(false); setError(null); })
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
      {!searching && results && !results.sourceErrors.length && !visibleSkills.length && (
        <p className="text-xs text-text-muted">{copy.empty}</p>
      )}

      {/* Ranked Skill Card Grid */}
      {visibleSkills.length > 0 && (
        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {visibleSkills.map((item, idx) => {
            const installed = isInstalledAt(item, level);
            const otherInstalled = !installed && isInstalledAt(item, otherLevel);
            const valid = qualifiedId(item.installId);
            const fav = favoriteIds.has(item.installId);
            const detailUrl = safeMarketUrl(item.url, item.installId);
            const sourceLabel = item.marketName?.trim() || item.source;
            const displayRank = item.boardRank ?? item.categoryRank ?? item.globalRank ?? idx + 1;
            const summaryText = item.oneLiner || item.description;
            const stars = item.stars ?? item.installs ?? 0;
            const isSkillhub = item.installId.startsWith('skillhub:') && valid;
            return (
              <article
                key={item.installId}
                data-market-item={valid ? item.installId : undefined}
                className="flex flex-col justify-between gap-2.5 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated/60 p-3 transition-colors duration-[var(--flint-duration-fast)] hover:border-control-hover"
              >
                <div className="min-w-0 space-y-1.5">
                  <div className="flex items-start justify-between gap-2" title={valid ? item.installId : undefined}>
                    <div className="flex min-w-0 items-center gap-1.5">
                      {(item.boardRank || item.categoryRank || item.globalRank) ? (
                        isSearchMode && item.globalRank ? (
                          <span className="inline-flex h-5 shrink-0 items-center rounded border border-border bg-surface px-1.5 font-mono text-[10px] font-medium text-text-muted tabular-nums">
                            全站 #{item.globalRank}
                          </span>
                        ) : (
                          <span
                            className={`inline-flex h-5 shrink-0 items-center rounded border px-1.5 font-mono text-[10px] font-semibold tabular-nums ${rankBadgeClass(displayRank)}`}
                          >
                            #{displayRank}
                          </span>
                        )
                      ) : null}
                      {isSkillhub ? (
                        <button
                          type="button"
                          onClick={() => void openDetail(item)}
                          className="truncate text-left text-sm font-semibold hover:text-primary"
                        >
                          {item.name}
                        </button>
                      ) : (
                        <strong className="truncate text-sm">{item.name}</strong>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {item.featured && (
                        <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:border-amber-400/40 dark:text-amber-300">
                          精选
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
                    {isSkillhub && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 gap-1 px-2 text-xs"
                        onClick={() => void openDetail(item)}
                      >
                        <BookOpen className="h-3.5 w-3.5" />
                        {copy.usageGuide}
                      </Button>
                    )}
                    {valid && (
                      <button
                        type="button"
                        aria-label={fav ? copy.unfavoriteLabel(item.name) : copy.favoriteLabel(item.name)}
                        onClick={() => toggleFavorite(item)}
                        className={`flint-focus inline-flex h-7 w-7 items-center justify-center rounded-md border-[length:var(--flint-hairline)] transition-colors ${
                          fav
                            ? 'border-amber-500/45 bg-amber-500/15 text-amber-600 dark:text-amber-300'
                            : 'border-transparent text-text-muted hover:border-border hover:text-text'
                        }`}
                      >
                        <Bookmark className={`h-3.5 w-3.5 ${fav ? 'fill-current' : ''}`} />
                      </button>
                    )}
                    {detailUrl && (
                      <a
                        href={detailUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={copy.detailLabel(item.name)}
                        className="flint-focus inline-flex h-7 items-center gap-1 rounded-md border-[length:var(--flint-hairline)] border-control-edge bg-surface-elevated px-2 text-label font-medium text-text-muted hover:border-control-hover hover:text-text"
                      >
                        <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                        <span>{copy.details}</span>
                      </a>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {otherInstalled && (
                      <span className="text-[10px] text-text-muted">
                        {otherLevel === 'user' ? '用户级已装' : '项目级已装'}
                      </span>
                    )}
                    <Button
                      size="sm"
                      disabled={
                        !inventory ||
                        installed ||
                        !!installing ||
                        batchInstalling ||
                        uncertain ||
                        !valid ||
                        (level === 'project' && !hasProject)
                      }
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

      {/* Load More Pagination */}
      {canLoadMore && results && (
        <div className="flex items-center justify-center pt-1">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={loadingMore || searching}
            onClick={() =>
              void runSearch(query, selectedSource, {
                nextPage: (results.page ?? 0) + 1,
                append: true,
              })
            }
          >
            {loadingMore
              ? copy.loadingMore
              : `${copy.loadMore}（${results.skills.length.toLocaleString()}${
                  results.total ? ` / ${results.total.toLocaleString()}` : ''
                }）`}
          </Button>
        </div>
      )}

      {/* Rich Usage Guide Modal */}
      <Dialog open={Boolean(activeItem)} onOpenChange={open => { if (!open) closeDetail(); }}>
        <DialogContent className="max-h-[88vh] w-full max-w-2xl overflow-y-auto p-5">
          {activeItem && (() => {
            const safeDetailPage = safeMarketUrl(activeDetail?.detailUrl || activeItem.url, activeItem.installId);
            const safeRepoUrl = safeGithubUrl(activeDetail?.githubUrl);
            const activeValid = qualifiedId(activeItem.installId);
            return (
              <>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(activeDetail?.globalRank ?? activeItem.globalRank) ? (
                        <span
                          className={`inline-flex h-5 items-center rounded border px-1.5 font-mono text-[10px] font-semibold tabular-nums ${rankBadgeClass(
                            activeDetail?.globalRank ?? activeItem.globalRank ?? 999,
                          )}`}
                        >
                          全站 #{activeDetail?.globalRank ?? activeItem.globalRank}
                        </span>
                      ) : null}
                      {(activeDetail?.categoryRank ?? activeItem.categoryRank) &&
                      (activeDetail?.primaryCategoryName ?? activeItem.primaryCategoryName) ? (
                        <Badge className="text-[10px]">
                          {activeDetail?.primaryCategoryName ?? activeItem.primaryCategoryName} #
                          {activeDetail?.categoryRank ?? activeItem.categoryRank}
                        </Badge>
                      ) : null}
                      {(activeDetail?.featured ?? activeItem.featured) && (
                        <Badge className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:border-amber-400/40 dark:text-amber-300">
                          官方精选
                        </Badge>
                      )}
                      {(activeDetail?.stars ?? activeItem.stars ?? 0) > 0 && (
                        <Badge className="font-mono text-[10px] tabular-nums">
                          ★ {formatStars(activeDetail?.stars ?? activeItem.stars)}
                        </Badge>
                      )}
                    </div>
                    <DialogTitle className="text-lg font-bold break-words">
                      {activeDetail?.displayName ?? activeItem.name}
                    </DialogTitle>
                    <DialogDescription className="font-mono text-xs text-text-muted">
                      {activeDetail?.author ?? activeItem.author ?? (activeItem.marketName?.trim() || activeItem.source)}
                      {activeDetail?.repo || activeItem.repo
                        ? ` · ${activeDetail?.repo ?? activeItem.repo}`
                        : ''}
                    </DialogDescription>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label="关闭使用介绍"
                    onClick={closeDetail}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>

                <div className="mt-4 space-y-3 text-sm">
                  {(activeDetail?.oneLiner || activeItem.oneLiner) && (
                    <p className="font-medium text-primary">
                      {activeDetail?.oneLiner || activeItem.oneLiner}
                    </p>
                  )}
                  <p className="text-xs leading-relaxed text-text-muted">
                    {activeDetail?.summaryZh || activeItem.summaryZh || activeItem.description}
                  </p>

                  {(activeDetail?.useCaseTags ?? activeItem.useCaseTags)?.length ? (
                    <div className="flex flex-wrap gap-1.5">
                      {(activeDetail?.useCaseTags ?? activeItem.useCaseTags ?? []).map(tg => (
                        <span
                          key={tg}
                          className="rounded-full border border-border bg-surface-elevated px-2 py-0.5 text-[11px] text-text-muted"
                        >
                          {tg}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {detailLoading && (
                    <div className="rounded-lg border border-border bg-surface-elevated/60 p-3 text-xs text-text-muted">
                      正在加载完整使用指南与示例提问词…
                    </div>
                  )}

                  {detailFailed && !detailLoading && (
                    <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning">
                      {copy.detailLoadFailed}
                    </div>
                  )}

                  {activeDetail?.guide && (
                    <div className="space-y-2.5">
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        {activeDetail.guide.whenToUse?.length ? (
                          <div className="rounded-xl border border-border bg-surface-elevated/60 p-3">
                            <h4 className="mb-1.5 text-xs font-semibold">什么时候用它</h4>
                            <ul className="list-disc space-y-1 pl-4 text-xs text-text-muted">
                              {activeDetail.guide.whenToUse.map((s, i) => (
                                <li key={i}>{s}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {activeDetail.guide.highlights?.length ? (
                          <div className="rounded-xl border border-border bg-surface-elevated/60 p-3">
                            <h4 className="mb-1.5 text-xs font-semibold">核心亮点</h4>
                            <ul className="list-disc space-y-1 pl-4 text-xs text-text-muted">
                              {activeDetail.guide.highlights.map((s, i) => (
                                <li key={i}>{renderInlineCodeText(s)}</li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                      </div>
                      {activeDetail.guide.quickStart?.length ? (
                        <div className="rounded-xl border border-border bg-surface-elevated/60 p-3">
                          <h4 className="mb-1.5 text-xs font-semibold">3 步快速上手</h4>
                          <ol className="list-decimal space-y-1 pl-4 text-xs text-text-muted">
                            {activeDetail.guide.quickStart.map((s, i) => (
                              <li key={i}>{renderInlineCodeText(s)}</li>
                            ))}
                          </ol>
                        </div>
                      ) : null}
                      {activeDetail.guide.samplePrompt && (
                        <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3">
                          <div className="mb-1.5 flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
                              示例提问词（复制即用）
                            </span>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-6 gap-1 px-2 text-[11px]"
                              onClick={() =>
                                copyText('prompt', activeDetail.guide?.samplePrompt ?? '')
                              }
                            >
                              {copiedKey === 'prompt' ? (
                                <Check className="h-3 w-3 text-success" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              {copiedKey === 'prompt' ? '已复制' : '复制提问词'}
                            </Button>
                          </div>
                          <p className="text-xs leading-relaxed">{activeDetail.guide.samplePrompt}</p>
                        </div>
                      )}
                    </div>
                  )}

                  {(activeDetail?.installCmd || activeItem.installCmd) && (
                    <div className="rounded-xl border border-border bg-surface-elevated p-3">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-text-muted">
                          CLI 一键安装命令
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-6 gap-1 px-2 text-[11px]"
                          onClick={() =>
                            copyText('cmd', activeDetail?.installCmd || activeItem.installCmd || '')
                          }
                        >
                          {copiedKey === 'cmd' ? (
                            <Check className="h-3 w-3 text-success" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          {copiedKey === 'cmd' ? '已复制' : '复制命令'}
                        </Button>
                      </div>
                      <code className="block overflow-x-auto font-mono text-xs text-primary">
                        {activeDetail?.installCmd || activeItem.installCmd}
                      </code>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="h-8 gap-1"
                        onClick={() => toggleFavorite(activeItem)}
                      >
                        <Bookmark className={`h-3.5 w-3.5 ${activeFav ? 'fill-current text-amber-500' : ''}`} />
                        {activeFav ? '已收藏' : copy.favorites}
                      </Button>
                      {safeDetailPage && (
                        <a
                          href={safeDetailPage}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flint-focus inline-flex h-8 items-center gap-1 rounded-md border border-control-edge bg-surface-elevated px-3 text-xs font-medium text-text-muted hover:text-text"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          网页完整详情
                        </a>
                      )}
                      {safeRepoUrl && (
                        <a
                          href={safeRepoUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flint-focus inline-flex h-8 items-center gap-1 rounded-md border border-control-edge bg-surface-elevated px-3 text-xs font-medium text-text-muted hover:text-text"
                        >
                          GitHub 源码 ↗
                        </a>
                      )}
                    </div>
                    <Button
                      size="sm"
                      disabled={
                        !inventory ||
                        activeInstalled ||
                        !!installing ||
                        batchInstalling ||
                        uncertain ||
                        !activeValid ||
                        (level === 'project' && !hasProject)
                      }
                      onClick={() => void install(activeItem)}
                    >
                      {activeInstalled
                        ? copy.installed
                        : !inventory
                          ? copy.unverified
                          : `${copy.install}（${level === 'project' ? copy.project : copy.user}）`}
                    </Button>
                  </div>

                  {activeDetail?.relatedSkills && activeDetail.relatedSkills.length > 0 && (
                    <div className="border-t border-border pt-3">
                      <h4 className="mb-2 text-xs font-semibold text-text-muted">同类 Top 推荐</h4>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {activeDetail.relatedSkills.map(rel => (
                          <button
                            key={rel.slug}
                            type="button"
                            onClick={() => openRelated(rel)}
                            className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-elevated/60 px-2.5 py-2 text-left text-xs transition-colors hover:border-control-hover"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              {rel.categoryRank ? (
                                <span
                                  className={`inline-flex h-4 shrink-0 items-center rounded border px-1 font-mono text-[10px] ${rankBadgeClass(rel.categoryRank)}`}
                                >
                                  #{rel.categoryRank}
                                </span>
                              ) : null}
                              <span className="truncate font-medium">{rel.displayName}</span>
                            </div>
                            {rel.stars ? (
                              <span className="shrink-0 font-mono text-[10px] text-text-muted tabular-nums">
                                ★ {formatStars(rel.stars)}
                              </span>
                            ) : null}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {/* Starter Pack / Collection Preview Dialog */}
      <Dialog
        open={Boolean(activeCollection)}
        onOpenChange={open => { if (!open && !batchInstalling) setActiveCollection(null); }}
      >
        <DialogContent className="max-h-[85vh] w-full max-w-xl overflow-y-auto p-5">
          {activeCollection && skillhubAnchor && (() => {
            const prefix = baseInstallIdOf(skillhubAnchor);
            const items = prefix
              ? activeCollection.skills.map(s =>
                  collectionSkillToMarketItem(
                    s,
                    prefix,
                    skillhubAnchor.marketName?.trim() || skillhubAnchor.source,
                    skillhubAnchor.sourceId,
                  ),
                )
              : [];
            const missingCount = items.filter(it => !isInstalledAt(it, level)).length;
            return (
              <>
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="h-3 w-3 rounded-full"
                        style={{ backgroundColor: activeCollection.color || '#8ac5c0' }}
                      />
                      <DialogTitle className="text-base font-bold">{activeCollection.name}</DialogTitle>
                      {activeCollection.badge && (
                        <Badge className="text-[10px]">{activeCollection.badge}</Badge>
                      )}
                    </div>
                    {activeCollection.desc && (
                      <DialogDescription className="text-xs text-text-muted">
                        {activeCollection.desc}
                      </DialogDescription>
                    )}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label="关闭合集"
                    disabled={batchInstalling}
                    onClick={() => setActiveCollection(null)}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>

                <div className="mt-4 space-y-2">
                  {items.map(it => {
                    const inst = isInstalledAt(it, level);
                    return (
                      <div
                        key={it.installId}
                        className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-elevated/60 p-2.5"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setActiveCollection(null);
                                void openDetail(it);
                              }}
                              className="truncate text-xs font-semibold hover:text-primary"
                            >
                              {it.name}
                            </button>
                            {it.stars ? (
                              <span className="shrink-0 font-mono text-[10px] text-text-muted tabular-nums">
                                ★ {formatStars(it.stars)}
                              </span>
                            ) : null}
                          </div>
                          <p className="line-clamp-1 text-[11px] text-text-muted">
                            {it.oneLiner || it.description}
                          </p>
                        </div>
                        <Button
                          size="sm"
                          disabled={!inventory || inst || !!installing || batchInstalling || uncertain || (level === 'project' && !hasProject)}
                          onClick={() => void install(it)}
                        >
                          {inst ? copy.installed : copy.install}
                        </Button>
                      </div>
                    );
                  })}
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                  <span className="text-[11px] text-text-muted">
                    目标位置：{level === 'project' ? copy.project : copy.user}
                  </span>
                  <Button
                    size="sm"
                    disabled={!inventory || missingCount === 0 || !!installing || batchInstalling || uncertain || (level === 'project' && !hasProject)}
                    onClick={() => void installCollectionMissing(activeCollection)}
                  >
                    {batchInstalling
                      ? '批量安装中…'
                      : missingCount === 0
                        ? '已全部安装'
                        : `一键安装未装技能 (${missingCount})`}
                  </Button>
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
