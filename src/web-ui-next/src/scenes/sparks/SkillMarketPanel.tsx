import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkspaceScopeInput } from '@/domains/stores/orchestrationStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Button, Card, Progress } from '@/ui';
import {
  fetchMarketCategories,
  fetchMarketCollections,
  fetchMarketDetail,
  installSkill,
  qualifiedId,
  readFavoriteSkillItems,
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
import { MarketSidebarRail } from './market/components/MarketSidebarRail';
import { MarketTopBar } from './market/components/MarketTopBar';
import { SkillCard } from './market/components/SkillCard';
import { SkillDetailPageView } from './market/components/SkillDetailPageView';
import { CategoryHubView } from './market/views/CategoryHubView';
import { DiscoverHomeView } from './market/views/DiscoverHomeView';
import { RankingsArenaView } from './market/views/RankingsArenaView';
import { StarterPacksView } from './market/views/StarterPacksView';
import {
  ALL_CATEGORIES,
  ALL_SOURCES,
  ALL_SUB_CATEGORIES,
  itemSourceLabel,
  relatedSkillToMarketItem,
  type MarketChannel,
  type PackItemStatus,
  type RankingsSubTab,
} from './market/types';

interface Props {
  scope: WorkspaceScopeInput;
  inventory: Inventory | null;
  onChanged: () => Promise<void>;
}

const SEARCH_DEBOUNCE_MS = 320;

function sourceOptions(rows: MarketResults): MarketSource[] {
  const names = new Map<string, string>();
  for (const source of rows.sources ?? []) {
    if (source.id.trim()) names.set(source.id.trim(), source.name.trim() || source.id);
  }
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

export function SkillMarketPanel({ scope, inventory, onChanged }: Props) {
  const locale = useSettingsConfigStore(s => s.locale);
  const copy = marketCopy[locale];
  const hotTerms = hotTermsByLocale[locale];

  const [channel, setChannel] = useState<MarketChannel>('discover');
  const [rankingsSubTab, setRankingsSubTab] = useState<RankingsSubTab>('hot');
  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [board, setBoard] = useState<MarketBoard>('hot');
  const [featuredOnly, setFeaturedOnly] = useState(false);
  const [hideInstalled, setHideInstalled] = useState(false);
  const [category, setCategory] = useState<string>(ALL_CATEGORIES);
  const [subCategory, setSubCategory] = useState<string>(ALL_SUB_CATEGORIES);
  const [tag, setTag] = useState<string>('');
  const [favorites, setFavorites] = useState<MarketItem[]>(() => readFavoriteSkillItems());
  const [categoriesMeta, setCategoriesMeta] = useState<MarketCategoriesResponse | null>(null);
  const [collections, setCollections] = useState<MarketCollection[]>([]);
  const [activeCollectionId, setActiveCollectionId] = useState<string>('');
  const [packItemStatuses, setPackItemStatuses] = useState<Record<string, PackItemStatus>>({});
  const [batchInstalling, setBatchInstalling] = useState(false);
  const [results, setResults] = useState<MarketResults | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sources, setSources] = useState<MarketSource[]>([]);
  const [selectedSource, setSelectedSource] = useState(ALL_SOURCES);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [level, setLevel] = useState<InstallLevel>('user');
  const [installing, setInstalling] = useState('');
  const [notice, setNotice] = useState('');
  const [batchNotice, setBatchNotice] = useState('');
  const [error, setError] = useState<
    'installFailed' | 'refreshFailed' | 'timeout' | 'invalidReceipt' | null
  >(null);
  const [uncertain, setUncertain] = useState(false);

  // Full-width Detail View navigation stack
  const [detailStack, setDetailStack] = useState<MarketItem[]>([]);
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
  const requestedSource = useRef(ALL_SOURCES);
  const firstMountRef = useRef(true);
  const alive = useRef(true);
  const composing = useRef(false);

  const favoritesOnly = channel === 'favorites';
  const activeItem = detailStack.length > 0 ? detailStack[detailStack.length - 1] : null;
  const previousItem = detailStack.length > 1 ? detailStack[detailStack.length - 2] : null;
  const busy = !!installing || batchInstalling;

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
      if (
        (force || collectionsSourceRef.current !== sourceId) &&
        collectionsFetchInFlight.current !== sourceId
      ) {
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
            if (collectionsFetchInFlight.current === sourceId) {
              collectionsFetchInFlight.current = null;
            }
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
        nextSubCat?: string;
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
      const targetSubCat = opts?.nextSubCat ?? subCategory;
      const targetTag = opts?.nextTag ?? tag;
      const targetFeatured = opts?.nextFeatured ?? (featuredOnly || targetBoard === 'featured');
      const targetPage = opts?.nextPage ?? 0;
      const append = opts?.append === true;
      const isKnownOtherSource =
        targetSource !== ALL_SOURCES && sourceKinds.current.get(targetSource) === 'other';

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
                subCategory: targetSubCat !== ALL_SUB_CATEGORIES ? targetSubCat : undefined,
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
            sourceKinds.current.set(
              sid,
              item.installId.startsWith('skillhub:') ? 'skillhub' : 'other',
            );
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
    [board, category, featuredOnly, loadSkillhubMetadata, selectedSource, subCategory, tag],
  );

  useEffect(() => {
    alive.current = true;
    void runSearch('', {
      sourceId: ALL_SOURCES,
      nextBoard: 'hot',
      nextCat: ALL_CATEGORIES,
      nextSubCat: ALL_SUB_CATEGORIES,
      nextTag: '',
      nextFeatured: false,
    });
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
      if (!composing.current) {
        if (channel === 'packs') setChannel('discover');
        void runSearch(query);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, favoritesOnly]);

  const loadDetailForItem = useCallback(async (item: MarketItem) => {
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

  const openDetail = useCallback(
    (item: MarketItem, push = false) => {
      setDetailStack(prev => (push ? [...prev, item] : [item]));
      void loadDetailForItem(item);
    },
    [loadDetailForItem],
  );

  const popDetail = useCallback(() => {
    detailReq.current?.abort();
    setDetailStack(prev => {
      if (prev.length <= 1) {
        setActiveDetail(null);
        setDetailError(false);
        setDetailLoading(false);
        return [];
      }
      const nextStack = prev.slice(0, -1);
      const nextTop = nextStack[nextStack.length - 1];
      if (nextTop) void loadDetailForItem(nextTop);
      return nextStack;
    });
  }, [loadDetailForItem]);

  const closeAllDetails = useCallback(() => {
    detailReq.current?.abort();
    setDetailStack([]);
    setActiveDetail(null);
    setDetailError(false);
    setDetailLoading(false);
  }, []);

  const chooseSource = (next: string) => {
    if (next === selectedSource) return;
    if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
    closeAllDetails();
    setSelectedSource(next);
    if (channel === 'favorites' || channel === 'packs') setChannel('discover');
    // Leaving a scoped, in-flight, or failed view must not replay draft or submitted terms to another provider.
    const mustClearQuery = Boolean(selectedSource || searching || searchFailed);
    const nextQuery = mustClearQuery ? '' : query;
    if (mustClearQuery) {
      setQuery('');
      setSubmittedQuery('');
    }
    const nextIsOther = next !== ALL_SOURCES && sourceKinds.current.get(next) === 'other';
    if (nextIsOther) {
      setChannel('discover');
      setBoard('hot');
      setRankingsSubTab('hot');
      setFeaturedOnly(false);
      setHideInstalled(false);
      setCategory(ALL_CATEGORIES);
      setSubCategory(ALL_SUB_CATEGORIES);
      setTag('');
      void runSearch(nextQuery, {
        sourceId: next,
        nextBoard: 'hot',
        nextCat: ALL_CATEGORIES,
        nextSubCat: ALL_SUB_CATEGORIES,
        nextTag: '',
        nextFeatured: false,
      });
    } else {
      void runSearch(nextQuery, { sourceId: next });
    }
  };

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
    subCategory !== ALL_SUB_CATEGORIES ||
    Boolean(tag) ||
    featuredOnly ||
    hideInstalled ||
    board === 'featured' ||
    favoritesOnly;

  const activeSourceIsSkillhub = useMemo(() => {
    if (selectedSource !== ALL_SOURCES) {
      if (results?.skills.some(s => s.installId.startsWith('skillhub:'))) return true;
      return sourceKinds.current.get(selectedSource) === 'skillhub';
    }
    if (results?.skills.some(s => s.installId.startsWith('skillhub:'))) return true;
    return hasActiveFilter && categoriesMeta !== null && metaSourceRef.current === ALL_SOURCES;
  }, [categoriesMeta, hasActiveFilter, results, selectedSource]);

  const isInstalledAt = useCallback(
    (item: MarketItem, targetLevel: InstallLevel) =>
      inventory?.skills.some(
        s => s.level === targetLevel && s.installationId === item.installId,
      ) ?? false,
    [inventory],
  );

  const visibleSkills = useMemo(() => {
    let base: MarketItem[];
    if (favoritesOnly) {
      const q = query.trim().toLowerCase();
      base = favorites.filter(item => {
        if (
          category !== ALL_CATEGORIES &&
          item.primaryCategory &&
          item.primaryCategory !== category
        ) {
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
    } else if (!results) {
      base = [];
    } else {
      base = results.skills.filter(
        item => !selectedSource || item.sourceId?.trim() === selectedSource,
      );
    }
    if (hideInstalled && inventory && !favoritesOnly) {
      return base.filter(item => !isInstalledAt(item, level));
    }
    return base;
  }, [
    category,
    favorites,
    favoritesOnly,
    hideInstalled,
    inventory,
    isInstalledAt,
    level,
    query,
    results,
    selectedSource,
    tag,
  ]);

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
      setError(
        acknowledged
          ? 'refreshFailed'
          : timedOut
            ? 'timeout'
            : invalidReceipt
              ? 'invalidReceipt'
              : 'installFailed',
      );
      return false;
    } finally {
      if (alive.current) setInstalling('');
    }
  };

  const installPackSelected = async (col: MarketCollection, targets: MarketItem[]) => {
    if (uncertain || !inventory || !targets.length) return;
    setBatchInstalling(true);
    setError(null);
    setNotice('');
    setBatchNotice('');
    setPackItemStatuses({});
    let okCount = 0;
    let failed = false;
    try {
      for (const it of targets) {
        if (!alive.current) break;
        setPackItemStatuses(prev => ({ ...prev, [it.installId]: 'installing' }));
        const ok = await install(it, false);
        if (!ok) {
          if (alive.current) {
            setPackItemStatuses(prev => ({ ...prev, [it.installId]: 'failed' }));
          }
          failed = true;
          break;
        }
        if (alive.current) {
          setPackItemStatuses(prev => ({ ...prev, [it.installId]: 'done' }));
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

  const selectChannel = (nextChannel: MarketChannel) => {
    closeAllDetails();
    setChannel(nextChannel);
    if (nextChannel === 'discover') {
      if (category !== ALL_CATEGORIES || subCategory !== ALL_SUB_CATEGORIES) {
        setCategory(ALL_CATEGORIES);
        setSubCategory(ALL_SUB_CATEGORIES);
        void runSearch(query, { nextCat: ALL_CATEGORIES, nextSubCat: ALL_SUB_CATEGORIES });
      }
    } else if (nextChannel === 'rankings') {
      const nextTab: RankingsSubTab =
        board === 'featured' ? 'featured' : board === 'stars' ? 'stars' : 'hot';
      setRankingsSubTab(nextTab);
      if (category !== ALL_CATEGORIES || subCategory !== ALL_SUB_CATEGORIES) {
        setCategory(ALL_CATEGORIES);
        setSubCategory(ALL_SUB_CATEGORIES);
        void runSearch(query, {
          nextBoard: board,
          nextCat: ALL_CATEGORIES,
          nextSubCat: ALL_SUB_CATEGORIES,
        });
      }
    } else if (nextChannel === 'packs' && !activeCollectionId && collections[0]) {
      setActiveCollectionId(collections[0].id);
    }
  };

  const selectBoard = (b: MarketBoard) => {
    closeAllDetails();
    const nextFeat =
      b === 'featured' ? true : featuredOnly && b !== 'hot' ? featuredOnly : false;
    setBoard(b);
    setFeaturedOnly(nextFeat);
    if (b === 'hot' || b === 'featured' || b === 'stars') {
      setRankingsSubTab(b);
    }
    if (channel === 'favorites' || channel === 'packs') {
      setChannel('rankings');
    } else if (channel === 'discover' && b !== 'hot') {
      setChannel('rankings');
    }
    void runSearch(query, { nextBoard: b, nextFeatured: nextFeat });
  };

  const selectRankingsSubTab = (tab: RankingsSubTab) => {
    setRankingsSubTab(tab);
    if (tab === 'leaders') return;
    const nextFeat =
      tab === 'featured' ? true : featuredOnly && tab !== 'hot' ? featuredOnly : false;
    setBoard(tab);
    setFeaturedOnly(nextFeat);
    void runSearch(query, { nextBoard: tab, nextFeatured: nextFeat });
  };

  const selectCategory = (code: string, subCode?: string) => {
    closeAllDetails();
    const nextSub = subCode ?? ALL_SUB_CATEGORIES;
    if (code === ALL_CATEGORIES) {
      setCategory(ALL_CATEGORIES);
      setSubCategory(ALL_SUB_CATEGORIES);
      setChannel('discover');
      if (!favoritesOnly) {
        void runSearch(query, { nextCat: ALL_CATEGORIES, nextSubCat: ALL_SUB_CATEGORIES });
      }
      return;
    }
    setCategory(code);
    setSubCategory(nextSub);
    setChannel('category');
    void runSearch(query, { nextCat: code, nextSubCat: nextSub });
  };

  const selectSubCategory = (subCode: string) => {
    setSubCategory(subCode);
    void runSearch(query, { nextSubCat: subCode });
  };

  const selectTag = (nextTag: string) => {
    closeAllDetails();
    setTag(nextTag);
    if (channel === 'packs') setChannel('discover');
    if (!favoritesOnly) void runSearch(query, { nextTag });
  };

  const resetAllFilters = () => {
    if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
    closeAllDetails();
    setQuery('');
    setSubmittedQuery('');
    setBoard('hot');
    setRankingsSubTab('hot');
    setFeaturedOnly(false);
    setHideInstalled(false);
    setCategory(ALL_CATEGORIES);
    setSubCategory(ALL_SUB_CATEGORIES);
    setTag('');
    setChannel('discover');
    setSelectedSource(ALL_SOURCES);
    void runSearch('', {
      sourceId: ALL_SOURCES,
      nextBoard: 'hot',
      nextCat: ALL_CATEGORIES,
      nextSubCat: ALL_SUB_CATEGORIES,
      nextTag: '',
      nextFeatured: false,
    });
  };

  const openRelated = (rel: MarketRelatedSkill) => {
    if (!activeItem) return;
    const synthetic = relatedSkillToMarketItem(rel, activeItem);
    if (!synthetic || !qualifiedId(synthetic.installId)) return;
    openDetail(synthetic, true);
  };

  const categories = categoriesMeta?.categories ?? [];
  const hotTags = categoriesMeta?.hotTags ?? [];
  const totalCount = activeSourceIsSkillhub ? categoriesMeta?.stats?.total : undefined;
  const featuredCount = activeSourceIsSkillhub ? categoriesMeta?.stats?.featured : undefined;
  const isSearchMode = Boolean(submittedQuery.trim());
  const currentCategoryObj =
    category === ALL_CATEGORIES ? null : categories.find(c => c.code === category) ?? null;
  const currentCategoryLabel =
    category === ALL_CATEGORIES ? '' : currentCategoryObj?.name ?? category;
  const currentSubCategoryLabel =
    subCategory === ALL_SUB_CATEGORIES
      ? ''
      : currentCategoryObj?.subCategories?.find(sc => sc.code === subCategory)?.name ?? subCategory;
  const canLoadMore =
    !favoritesOnly &&
    channel !== 'packs' &&
    !(channel === 'rankings' && rankingsSubTab === 'leaders') &&
    Boolean(results?.hasMore) &&
    activeSourceIsSkillhub;
  const activeInstalled = activeItem ? isInstalledAt(activeItem, level) : false;
  const activeOtherInstalled = activeItem ? !activeInstalled && isInstalledAt(activeItem, otherLevel) : false;
  const activeFav = activeItem ? favoriteIds.has(activeItem.installId) : false;

  const statusBanners = (
    <>
      {results?.sourceErrors.map((err, i) => {
        const source = sources.find(s => err.startsWith(`${s.name}:`));
        return (
          <p key={i} role="status" className="text-xs text-warning">
            {source && `${source.name}: `}
            {copy.sourceFailed}
          </p>
        );
      })}
      {searchFailed && (
        <p role="alert" className="text-xs text-danger">
          {copy.searchFailed}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-danger">
          {copy[error]}
        </p>
      )}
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
      {notice && (
        <p role="status" className="text-xs text-success">
          {copy.received(notice)}
        </p>
      )}
      {batchNotice && (
        <p role="status" className="text-xs text-success">
          {batchNotice}
        </p>
      )}
    </>
  );

  // Independent Full-Width Detail View
  if (activeItem) {
    return (
      <Card render={<section />} variant="outlined" className="space-y-3 p-4 lg:p-5">
        {statusBanners}
        <SkillDetailPageView
          copy={copy}
          activeItem={activeItem}
          previousItemName={previousItem?.name}
          activeDetail={activeDetail}
          detailLoading={detailLoading}
          detailError={detailError}
          inventory={inventory}
          level={level}
          hasProject={hasProject}
          installed={activeInstalled}
          otherInstalled={activeOtherInstalled}
          otherLevel={otherLevel}
          busy={busy}
          uncertain={uncertain}
          favorited={activeFav}
          sourceLabel={itemSourceLabel(activeItem)}
          onBack={popDetail}
          onSelectLevel={setLevel}
          onSelectCategory={activeSourceIsSkillhub ? code => selectCategory(code) : undefined}
          onSelectTag={activeSourceIsSkillhub ? selectTag : undefined}
          onToggleFavorite={toggleFavorite}
          onInstall={item => void install(item)}
          onOpenRelated={openRelated}
        />
      </Card>
    );
  }

  const showEmpty =
    !searching &&
    channel !== 'packs' &&
    !(channel === 'rankings' && rankingsSubTab === 'leaders') &&
    (favoritesOnly
      ? visibleSkills.length === 0
      : Boolean(results && !results.sourceErrors.length && visibleSkills.length === 0));

  return (
    <Card render={<section />} variant="outlined" className="p-4 lg:p-5">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        {/* Left Navigation Rail */}
        <MarketSidebarRail
          copy={copy}
          channel={channel}
          activeCategory={category}
          activeSourceIsSkillhub={activeSourceIsSkillhub}
          categories={categories}
          totalCount={totalCount}
          collectionsCount={collections.length}
          favoritesCount={favorites.length}
          disabled={busy}
          onSelectChannel={selectChannel}
          onSelectCategory={code => selectCategory(code)}
        />

        {/* Right Main Storefront Canvas */}
        <div className="min-w-0 flex-1 space-y-4">
          <MarketTopBar
            copy={copy}
            hotTerms={hotTerms}
            query={query}
            submittedQuery={submittedQuery}
            board={board}
            featuredOnly={featuredOnly}
            hideInstalled={hideInstalled}
            favoritesOnly={favoritesOnly}
            favoritesCount={favorites.length}
            activeSourceIsSkillhub={activeSourceIsSkillhub}
            sources={sources}
            selectedSource={selectedSource}
            level={level}
            hasProject={hasProject}
            totalCount={totalCount}
            featuredCount={featuredCount}
            currentCategoryLabel={currentCategoryLabel}
            currentSubCategoryLabel={currentSubCategoryLabel}
            tag={tag}
            hasActiveFilter={hasActiveFilter}
            matchedTotal={results?.total}
            searching={searching}
            loadingMore={loadingMore}
            busy={busy}
            composingRef={composing}
            onQueryChange={setQuery}
            onCompositionStart={() => {
              composing.current = true;
              if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
            }}
            onCompositionEnd={nextValue => {
              composing.current = false;
              if (nextValue !== query) setQuery(nextValue);
              if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
              if (!favoritesOnly && nextValue.trim() !== submittedQuery) {
                debounceTimer.current = window.setTimeout(() => {
                  if (!composing.current) {
                    if (channel === 'packs') setChannel('discover');
                    void runSearch(nextValue);
                  }
                }, SEARCH_DEBOUNCE_MS);
              }
            }}
            onClearQuery={() => {
              if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
              setQuery('');
              if (!favoritesOnly) void runSearch('', { sourceId: selectedSource });
            }}
            onSubmitSearch={() => {
              if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
              if (channel === 'favorites' || channel === 'packs') setChannel('discover');
              void runSearch(query, { sourceId: selectedSource });
            }}
            onSelectHotTerm={term => {
              if (debounceTimer.current !== null) window.clearTimeout(debounceTimer.current);
              setQuery(term);
              if (channel === 'favorites' || channel === 'packs') setChannel('discover');
              void runSearch(term, { sourceId: selectedSource });
            }}
            onSelectLevel={setLevel}
            onSelectBoard={selectBoard}
            onSelectFavoritesBoard={() => setChannel('favorites')}
            onToggleFeaturedOnly={() => {
              const nextFeat = !featuredOnly;
              setFeaturedOnly(nextFeat);
              void runSearch(query, { nextFeatured: nextFeat });
            }}
            onToggleHideInstalled={() => setHideInstalled(prev => !prev)}
            onChooseSource={chooseSource}
            onRefresh={() =>
              void runSearch(query, { sourceId: selectedSource, retryMeta: activeSourceIsSkillhub })
            }
            onResetFilters={resetAllFilters}
          />

          {statusBanners}

          {showEmpty && (
            <div className="rounded-lg border border-dashed border-border p-5 text-center text-xs text-text-muted">
              {favoritesOnly
                ? copy.emptyFavorites
                : activeSourceIsSkillhub
                  ? copy.emptyFiltered
                  : copy.empty}
            </div>
          )}

          {/* Active Channel View */}
          {channel === 'discover' && (
            <DiscoverHomeView
              copy={copy}
              activeSourceIsSkillhub={activeSourceIsSkillhub}
              hasActiveFilter={hasActiveFilter}
              isSearchMode={isSearchMode}
              boardIsHot={board === 'hot'}
              categories={categories}
              hotTags={hotTags}
              activeTag={tag}
              collections={collections}
              skillhubAnchor={skillhubAnchor}
              visibleSkills={visibleSkills}
              inventory={inventory}
              level={level}
              otherLevel={otherLevel}
              hasProject={hasProject}
              favoriteIds={favoriteIds}
              busy={busy}
              uncertain={uncertain}
              isInstalledAt={isInstalledAt}
              onSelectTag={selectTag}
              onSelectCategory={selectCategory}
              onOpenRankings={() => selectChannel('rankings')}
              onOpenPack={id => {
                setActiveCollectionId(id);
                setChannel('packs');
              }}
              onOpenAllPacks={() => selectChannel('packs')}
              onOpenDetail={item => openDetail(item)}
              onToggleFavorite={toggleFavorite}
              onInstall={item => void install(item)}
            />
          )}

          {channel === 'rankings' && (
            <RankingsArenaView
              copy={copy}
              subTab={rankingsSubTab}
              categories={categories}
              hotTags={hotTags}
              activeTag={tag}
              skillhubAnchor={skillhubAnchor}
              visibleSkills={visibleSkills}
              inventory={inventory}
              level={level}
              otherLevel={otherLevel}
              hasProject={hasProject}
              favoriteIds={favoriteIds}
              busy={busy}
              uncertain={uncertain}
              isSearchMode={isSearchMode}
              isInstalledAt={isInstalledAt}
              onSelectSubTab={selectRankingsSubTab}
              onSelectTag={selectTag}
              onSelectCategory={code => selectCategory(code)}
              onOpenDetail={item => openDetail(item)}
              onToggleFavorite={toggleFavorite}
              onInstall={item => void install(item)}
            />
          )}

          {channel === 'category' && (
            <CategoryHubView
              copy={copy}
              category={currentCategoryObj}
              activeSubCategory={subCategory}
              hotTags={hotTags}
              activeTag={tag}
              skillhubAnchor={skillhubAnchor}
              visibleSkills={visibleSkills}
              inventory={inventory}
              level={level}
              otherLevel={otherLevel}
              hasProject={hasProject}
              favoriteIds={favoriteIds}
              busy={busy}
              uncertain={uncertain}
              isSearchMode={isSearchMode}
              isInstalledAt={isInstalledAt}
              onSelectSubCategory={selectSubCategory}
              onSelectTag={selectTag}
              onOpenDetail={item => openDetail(item)}
              onToggleFavorite={toggleFavorite}
              onInstall={item => void install(item)}
            />
          )}

          {channel === 'packs' && (
            <StarterPacksView
              copy={copy}
              collections={collections}
              activeCollectionId={activeCollectionId}
              skillhubAnchor={skillhubAnchor}
              inventory={inventory}
              level={level}
              hasProject={hasProject}
              busy={busy}
              batchInstalling={batchInstalling}
              uncertain={uncertain}
              itemStatuses={packItemStatuses}
              isInstalledAt={isInstalledAt}
              onSelectCollection={setActiveCollectionId}
              onOpenDetail={item => openDetail(item)}
              onInstallItem={item => void install(item)}
              onInstallSelected={(col, items) => void installPackSelected(col, items)}
            />
          )}

          {channel === 'favorites' && visibleSkills.length > 0 && (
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
                    activeSourceIsSkillhub={activeSourceIsSkillhub}
                    isSearchMode={false}
                    inventory={inventory}
                    level={level}
                    hasProject={hasProject}
                    installed={installed}
                    otherInstalled={otherInstalled}
                    otherLevel={otherLevel}
                    favorited={favoriteIds.has(item.installId)}
                    busy={busy}
                    uncertain={uncertain}
                    onOpenDetail={it => openDetail(it)}
                    onToggleFavorite={toggleFavorite}
                    onInstall={it => void install(it)}
                  />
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
        </div>
      </div>
    </Card>
  );
}
