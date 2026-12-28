import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { configAPI } from '@/infrastructure/api';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { isSkillMarketItemInstalled } from '@/infrastructure/config/skillMarketInstallation';
import { useWorkspaceManagerSync } from '@/infrastructure/hooks/useWorkspaceManagerSync';
import type {
  SkillLevel,
  SkillMarketBoard,
  SkillMarketCategory,
  SkillMarketCollection,
  SkillMarketDetail,
  SkillMarketHotTag,
  SkillMarketItem,
  SkillMarketSourceLabel,
} from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import {
  ALL_CATEGORIES,
  ALL_SOURCES,
  ALL_SUB_CATEGORIES,
  baseInstallIdOf,
  collectionSkillToMarketItem,
  isSkillHubQualifiedId,
  itemSourceLabel,
  readFavoriteSkillItems,
  writeFavoriteSkillItems,
  type MarketChannel,
  type PackItemStatus,
  type RankingsSubTab,
} from './marketHelpers';

const PAGE_LIMIT = 36;
const BATCH_ITEM_TIMEOUT_MS = 60_000;

interface UseSkillStoreOptions {
  installedMarketIds: Set<string>;
  onInstalledChanged?: () => Promise<void> | void;
  enabled?: boolean;
}

export function useSkillStore({
  installedMarketIds,
  onInstalledChanged,
  enabled = true,
}: UseSkillStoreOptions) {
  const { t } = useI18n('scenes/skills');
  const notification = useNotification();
  const tRef = useRef(t);
  tRef.current = t;
  const notificationRef = useRef(notification);
  notificationRef.current = notification;
  const { workspace, hasWorkspace, isRemoteWorkspace } = useWorkspaceManagerSync();

  const [channel, setChannel] = useState<MarketChannel>('discover');
  const [rankingsTab, setRankingsTab] = useState<RankingsSubTab>('hot');
  const [sourceId, setSourceId] = useState<string>(ALL_SOURCES);
  const [category, setCategory] = useState<string>(ALL_CATEGORIES);
  const [subCategory, setSubCategory] = useState<string>(ALL_SUB_CATEGORIES);
  const [tag, setTag] = useState<string>('');
  const [featuredOnly, setFeaturedOnly] = useState(false);
  const [hideInstalled, setHideInstalled] = useState(false);

  const [searchDraft, setSearchDraft] = useState('');
  const [committedQuery, setCommittedQuery] = useState('');
  const composingRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);

  const [items, setItems] = useState<SkillMarketItem[]>([]);
  const [sources, setSources] = useState<SkillMarketSourceLabel[]>([]);
  const [sourceErrors, setSourceErrors] = useState<string[]>([]);
  const [total, setTotal] = useState<number | undefined>(undefined);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [categories, setCategories] = useState<SkillMarketCategory[]>([]);
  const [totalCatalogSkills, setTotalCatalogSkills] = useState<number | undefined>(undefined);
  const [hotTags, setHotTags] = useState<SkillMarketHotTag[]>([]);
  const [collections, setCollections] = useState<SkillMarketCollection[]>([]);
  const [activePackId, setActivePackId] = useState<string>('');
  const [metadataLoaded, setMetadataLoaded] = useState(false);

  const [favorites, setFavorites] = useState<SkillMarketItem[]>(() => readFavoriteSkillItems());
  const favoriteIds = useMemo(() => new Set(favorites.map((item) => item.installId)), [favorites]);

  const [installingId, setInstallingId] = useState<string | null>(null);
  const [batchInstalling, setBatchInstalling] = useState(false);
  const [packStatuses, setPackStatuses] = useState<Record<string, PackItemStatus>>({});
  const [batchNotice, setBatchNotice] = useState<string>('');

  const [detailStack, setDetailStack] = useState<SkillMarketItem[]>([]);
  const [detailData, setDetailData] = useState<SkillMarketDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);

  const requestSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const skipFirstDebounceRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    };
  }, []);

  const activeDetailItem = detailStack[detailStack.length - 1] ?? null;

  // 计算传给后端的 sort 参数
  const effectiveSort: SkillMarketBoard = useMemo(() => {
    if (channel === 'rankings') {
      if (rankingsTab === 'featured') return 'featured';
      if (rankingsTab === 'stars') return 'stars';
      return 'hot';
    }
    if (featuredOnly) return 'featured';
    return 'hot';
  }, [channel, featuredOnly, rankingsTab]);

  const loadMetadata = useCallback(async (targetSourceId: string) => {
    if (!enabled) return;
    const reqSource = targetSourceId || undefined;
    const [catRes, colRes] = await Promise.all([
      configAPI.getSkillMarketCategories(reqSource),
      configAPI.getSkillMarketCollections(reqSource),
    ]);
    if (!mountedRef.current) return;
    if (catRes) {
      setCategories(catRes.categories);
      setHotTags(catRes.hotTags);
      setTotalCatalogSkills(catRes.stats?.total);
    } else {
      setCategories([]);
      setHotTags([]);
      setTotalCatalogSkills(undefined);
    }
    if (colRes) {
      setCollections(colRes.collections);
      setActivePackId((prev) => (
        colRes.collections.some((c) => c.id === prev) ? prev : (colRes.collections[0]?.id ?? '')
      ));
    } else {
      setCollections([]);
      setActivePackId('');
    }
    setMetadataLoaded(true);
  }, [enabled]);

  const fetchList = useCallback(async (options?: {
    query?: string;
    sourceId?: string;
    category?: string;
    subCategory?: string;
    sort?: SkillMarketBoard;
    tag?: string;
    featured?: boolean;
    targetPage?: number;
    append?: boolean;
  }) => {
    if (!enabled) return;
    const reqId = ++requestSeqRef.current;
    // Align with backend skill_market_bridge / skillhub 0-based pagination.
    const targetPage = options?.targetPage ?? 0;
    const append = Boolean(options?.append);
    if (append) {
      setLoadingMore(true);
    } else {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await configAPI.querySkillMarketsFiltered({
        query: options?.query,
        limit: PAGE_LIMIT,
        sourceId: options?.sourceId || undefined,
        category: options?.category && options.category !== ALL_CATEGORIES ? options.category : undefined,
        subCategory: options?.subCategory && options.subCategory !== ALL_SUB_CATEGORIES ? options.subCategory : undefined,
        sort: options?.sort,
        tag: options?.tag || undefined,
        featured: options?.featured || undefined,
        page: targetPage,
      });
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      setSourceErrors(res.sourceErrors);
      if (Array.isArray(res.sources)) setSources(res.sources);
      setItems((prev) => {
        if (!append) return res.skills;
        const seen = new Set(prev.map((s) => s.installId));
        return [...prev, ...res.skills.filter((s) => !seen.has(s.installId))];
      });
      setPage(targetPage);
      setTotal(res.total);
      setHasMore(Boolean(res.hasMore));
    } catch (err) {
      if (!mountedRef.current || reqId !== requestSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (!append) setError(msg);
      else notificationRef.current.error(tRef.current('market.errorPrefix') + msg);
    } finally {
      if (mountedRef.current && reqId === requestSeqRef.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [enabled]);

  // 加载元数据（切换源或初始化）
  useEffect(() => {
    if (!enabled) return;
    void loadMetadata(sourceId);
  }, [enabled, loadMetadata, sourceId]);

  // 配置变更时刷新
  useEffect(() => configManager.onConfigChange((path) => {
    if (path === 'app.skill_market' || path.startsWith('app.skill_market.')) {
      void loadMetadata(sourceId);
      void fetchList({
        query: committedQuery,
        sourceId,
        category,
        subCategory,
        sort: effectiveSort,
        tag,
        featured: featuredOnly || (channel === 'rankings' && rankingsTab === 'featured'),
        targetPage: 0,
      });
    }
  }), [category, channel, committedQuery, effectiveSort, featuredOnly, fetchList, loadMetadata, rankingsTab, sourceId, subCategory, tag]);

  // 筛选条件变化时重新请求目录
  useEffect(() => {
    if (!enabled) return;
    void fetchList({
      query: committedQuery,
      sourceId,
      category: channel === 'category' ? category : ALL_CATEGORIES,
      subCategory: channel === 'category' ? subCategory : ALL_SUB_CATEGORIES,
      sort: effectiveSort,
      tag,
      featured: featuredOnly || (channel === 'rankings' && rankingsTab === 'featured'),
      targetPage: 0,
    });
  }, [category, channel, committedQuery, effectiveSort, enabled, featuredOnly, fetchList, rankingsTab, sourceId, subCategory, tag]);

  // 输入防抖（IME 组合输入期间跳过）
  useEffect(() => {
    if (skipFirstDebounceRef.current) {
      skipFirstDebounceRef.current = false;
      return;
    }
    if (composingRef.current) return;
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = window.setTimeout(() => {
      setCommittedQuery(searchDraft.trim());
    }, 320);
    return () => {
      if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    };
  }, [searchDraft]);

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
  }, []);

  const handleCompositionEnd = useCallback((value: string) => {
    composingRef.current = false;
    setSearchDraft(value);
    setCommittedQuery(value.trim());
  }, []);

  const submitSearch = useCallback(() => {
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    setCommittedQuery(searchDraft.trim());
  }, [searchDraft]);

  const clearSearch = useCallback(() => {
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    setSearchDraft('');
    setCommittedQuery('');
  }, []);

  const resetFilters = useCallback(() => {
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    setSearchDraft('');
    setCommittedQuery('');
    setCategory(ALL_CATEGORIES);
    setSubCategory(ALL_SUB_CATEGORIES);
    setTag('');
    setFeaturedOnly(false);
    setHideInstalled(false);
  }, []);

  const selectChannel = useCallback((next: MarketChannel) => {
    setDetailStack([]);
    setChannel(next);
    if (next !== 'category') {
      setCategory(ALL_CATEGORIES);
      setSubCategory(ALL_SUB_CATEGORIES);
    }
  }, []);

  const openCategory = useCallback((categoryCode: string, nextSubCategory = ALL_SUB_CATEGORIES) => {
    setDetailStack([]);
    setCategory(categoryCode);
    setSubCategory(nextSubCategory);
    setChannel('category');
  }, []);

  const loadMore = useCallback(() => {
    if (loading || loadingMore || !hasMore) return;
    void fetchList({
      query: committedQuery,
      sourceId,
      category: channel === 'category' ? category : ALL_CATEGORIES,
      subCategory: channel === 'category' ? subCategory : ALL_SUB_CATEGORIES,
      sort: effectiveSort,
      tag,
      featured: featuredOnly || (channel === 'rankings' && rankingsTab === 'featured'),
      targetPage: page + 1,
      append: true,
    });
  }, [category, channel, committedQuery, effectiveSort, featuredOnly, fetchList, hasMore, loading, loadingMore, page, rankingsTab, sourceId, subCategory, tag]);

  const refresh = useCallback(async () => {
    await Promise.all([
      loadMetadata(sourceId),
      fetchList({
        query: committedQuery,
        sourceId,
        category: channel === 'category' ? category : ALL_CATEGORIES,
        subCategory: channel === 'category' ? subCategory : ALL_SUB_CATEGORIES,
        sort: effectiveSort,
        tag,
        featured: featuredOnly || (channel === 'rankings' && rankingsTab === 'featured'),
        targetPage: 0,
      }),
    ]);
  }, [category, channel, committedQuery, effectiveSort, featuredOnly, fetchList, loadMetadata, rankingsTab, sourceId, subCategory, tag]);

  // 收藏切换
  const toggleFavorite = useCallback((item: SkillMarketItem) => {
    setFavorites((prev) => {
      const exists = prev.some((x) => x.installId === item.installId);
      const next = exists
        ? prev.filter((x) => x.installId !== item.installId)
        : [item, ...prev];
      writeFavoriteSkillItems(next);
      return next;
    });
  }, []);

  // 详情栈
  const loadDetailForItem = useCallback(async (item: SkillMarketItem) => {
    const seq = ++detailSeqRef.current;
    setDetailData(null);
    setDetailError(false);
    if (!isSkillHubQualifiedId(item.installId)) {
      setDetailLoading(false);
      return;
    }
    setDetailLoading(true);
    const res = await configAPI.getSkillMarketDetail(item.installId);
    if (!mountedRef.current || seq !== detailSeqRef.current) return;
    if (res) {
      setDetailData(res);
    } else {
      setDetailError(true);
    }
    setDetailLoading(false);
  }, []);

  const openDetail = useCallback((item: SkillMarketItem) => {
    setDetailStack((prev) => {
      if (prev[prev.length - 1]?.installId === item.installId) return prev;
      return [...prev, item];
    });
    void loadDetailForItem(item);
  }, [loadDetailForItem]);

  const popDetail = useCallback(() => {
    setDetailStack((prev) => {
      if (prev.length <= 1) {
        detailSeqRef.current += 1;
        setDetailData(null);
        setDetailLoading(false);
        setDetailError(false);
        return [];
      }
      const next = prev.slice(0, -1);
      const top = next[next.length - 1];
      if (top) void loadDetailForItem(top);
      return next;
    });
  }, [loadDetailForItem]);

  const closeAllDetails = useCallback(() => {
    detailSeqRef.current += 1;
    setDetailStack([]);
    setDetailData(null);
    setDetailLoading(false);
    setDetailError(false);
  }, []);

  // 单个技能安装
  const installItem = useCallback(async (
    item: SkillMarketItem,
    targetLevel: SkillLevel = 'project',
  ): Promise<'ok' | 'failed' | 'timeout'> => {
    const resolvedLevel: SkillLevel = isRemoteWorkspace ? 'user' : targetLevel;
    if (resolvedLevel === 'project' && !hasWorkspace) {
      notificationRef.current.warning(tRef.current('messages.noWorkspace'));
      return 'failed';
    }
    setInstallingId(item.installId);
    let timerId: number | undefined;
    try {
      const downloadPromise = configAPI.downloadSkillMarket({
        packageId: item.installId,
        level: resolvedLevel,
        workspaceId: resolvedLevel === 'project' ? workspace?.id : undefined,
      });
      const timeoutPromise = new Promise<'__timeout__'>((resolve) => {
        timerId = window.setTimeout(() => resolve('__timeout__'), BATCH_ITEM_TIMEOUT_MS);
      });
      const result = await Promise.race([downloadPromise, timeoutPromise]);
      if (result === '__timeout__') {
        notificationRef.current.warning(tRef.current('market.store.packBatchTimeout'));
        return 'timeout';
      }
      const installedName = result.installedSkills[0] ?? item.name;
      notificationRef.current.success(tRef.current('messages.marketDownloadSuccess', { name: installedName }));
      await onInstalledChanged?.();
      return 'ok';
    } catch (err) {
      notificationRef.current.error(
        tRef.current('messages.marketDownloadFailed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return 'failed';
    } finally {
      if (timerId !== undefined) window.clearTimeout(timerId);
      if (mountedRef.current) setInstallingId(null);
    }
  }, [hasWorkspace, isRemoteWorkspace, onInstalledChanged, workspace?.id]);

  // 锚点 item（用于把合集或类目冠军转换为可安装的 SkillMarketItem）
  const skillHubAnchor = useMemo(
    () => items.find((item) => item.installId.startsWith('skillhub:') && baseInstallIdOf(item) !== null) ?? null,
    [items],
  );

  // 批量顺序安装合集选中项（带安全超时与逐项状态更新）
  const installPackSelection = useCallback(async (
    collection: SkillMarketCollection,
    slugs: string[],
    targetLevel: SkillLevel = 'project',
  ) => {
    if (batchInstalling || slugs.length === 0) return;
    const prefix = skillHubAnchor ? baseInstallIdOf(skillHubAnchor) : null;
    if (!prefix) {
      notificationRef.current.warning(tRef.current('market.store.missingSource'));
      return;
    }
    const sourceLabel = skillHubAnchor ? itemSourceLabel(skillHubAnchor) : 'SkillHub';
    const targets = collection.skills
      .filter((s) => slugs.includes(s.slug))
      .map((s) => collectionSkillToMarketItem(s, prefix, sourceLabel, skillHubAnchor?.sourceId))
      .filter((item) => !isSkillMarketItemInstalled(item, installedMarketIds));

    if (targets.length === 0) return;

    setBatchInstalling(true);
    setBatchNotice('');
    let okCount = 0;
    let failedCount = 0;
    let hadTimeout = false;

    for (const target of targets) {
      setPackStatuses((prev) => ({ ...prev, [target.installId]: 'installing' }));
      const outcome = await installItem(target, targetLevel);
      if (!mountedRef.current) return;
      if (outcome === 'ok') {
        okCount += 1;
        setPackStatuses((prev) => ({ ...prev, [target.installId]: 'done' }));
      } else {
        failedCount += 1;
        if (outcome === 'timeout') hadTimeout = true;
        setPackStatuses((prev) => ({ ...prev, [target.installId]: 'failed' }));
        if (outcome === 'timeout') break;
      }
    }

    if (!mountedRef.current) return;
    const summary = hadTimeout
      ? tRef.current('market.store.packBatchTimeout')
      : failedCount > 0
        ? tRef.current('market.store.packBatchPartial', {
            name: collection.name,
            ok: okCount,
            total: targets.length,
            failed: failedCount,
          })
        : tRef.current('market.store.packBatchDone', {
            name: collection.name,
            ok: okCount,
            total: targets.length,
          });
    setBatchNotice(summary);
    setBatchInstalling(false);
  }, [batchInstalling, installItem, installedMarketIds, skillHubAnchor]);

  // 过滤「仅看未装」后的当前列表
  const visibleItems = useMemo(() => {
    const base = channel === 'favorites' ? favorites : items;
    let list = base;
    if (channel === 'favorites' && committedQuery) {
      const kw = committedQuery.toLowerCase();
      list = list.filter((item) => (
        item.name.toLowerCase().includes(kw)
        || item.description.toLowerCase().includes(kw)
        || (item.oneLiner?.toLowerCase().includes(kw) ?? false)
        || (item.author?.toLowerCase().includes(kw) ?? false)
      ));
    }
    if (hideInstalled) {
      list = list.filter((item) => !isSkillMarketItemInstalled(item, installedMarketIds));
    }
    return list;
  }, [channel, committedQuery, favorites, hideInstalled, installedMarketIds, items]);

  const activeCategoryObj = useMemo(
    () => categories.find((c) => c.code === category) ?? null,
    [categories, category],
  );

  const hasActiveFilters = Boolean(
    committedQuery || tag || featuredOnly || hideInstalled || (channel === 'category' && subCategory !== ALL_SUB_CATEGORIES),
  );

  return {
    channel,
    selectChannel,
    rankingsTab,
    setRankingsTab,
    sourceId,
    setSourceId,
    sources,
    category,
    activeCategoryObj,
    openCategory,
    subCategory,
    setSubCategory,
    tag,
    setTag,
    featuredOnly,
    setFeaturedOnly,
    hideInstalled,
    setHideInstalled,
    searchDraft,
    setSearchDraft,
    committedQuery,
    submitSearch,
    clearSearch,
    handleCompositionStart,
    handleCompositionEnd,
    resetFilters,
    hasActiveFilters,
    items,
    visibleItems,
    sourceErrors,
    total,
    totalCatalogSkills,
    hasMore,
    loading,
    loadingMore,
    error,
    loadMore,
    refresh,
    categories,
    hotTags,
    collections,
    activePackId,
    setActivePackId,
    metadataLoaded,
    favorites,
    favoriteIds,
    toggleFavorite,
    installingId,
    batchInstalling,
    packStatuses,
    batchNotice,
    installItem,
    installPackSelection,
    skillHubAnchor,
    detailStack,
    activeDetailItem,
    detailData,
    detailLoading,
    detailError,
    openDetail,
    popDetail,
    closeAllDetails,
    hasWorkspace,
    isRemoteWorkspace,
  };
}
