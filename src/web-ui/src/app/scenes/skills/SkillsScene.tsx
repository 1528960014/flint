import {
  captureConfirmationAnchor,
  Button,
  ConfirmDialog,
  Empty,
  Icon,
  IconButton,
  LoadingState,
  OverflowText,
  ScrollArea,
  Select,
  StatusPill,
  Switch,
  Tooltip,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
} from '@openbitfun/ui';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  FolderOpen,
  Languages,
  LayoutGrid,
  List,
  MessageSquarePlus,
  Pencil,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Store,
  X,
} from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

import type { SkillInfo, SkillMarketItem } from '@/infrastructure/config/types';
import { installedSkillMarketIds, isSkillMarketItemInstalled } from '@/infrastructure/config/skillMarketInstallation';
import {
  buildSkillCoverageSourceMap,
  canDeleteSkill,
  findSkillByKey,
  getSkillSourceLabel,
} from '@/infrastructure/config/skillSourcePresentation';
import { systemAPI, workspaceAPI } from '@/infrastructure/api';
import { usePeerDeviceModeOptional } from '@/infrastructure/peer-device/peerDeviceContextState';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { useNotification } from '@/shared/notification-system';
import { isRemoteWorkspace } from '@/shared/types';
import { createLogger } from '@/shared/utils/logger';
import { useInstalledSkills, type SkillSceneCategoryFilter } from './hooks/useInstalledSkills';
import { useSkillLocalization } from './hooks/useSkillLocalization';
import { trySkillInChat } from './trySkillInChat';
import { useSkillsPageLayout } from './hooks/useSkillsPageLayout';
import {
  isChineseLocale,
  SKILL_CATEGORIES,
  SKILL_CATEGORY_ORDER,
  useSkillPresentationStore,
  type SkillCategoryId,
} from '@/features/skill-presentation';
import { SkillScanDiagnostics } from './components/SkillScanDiagnostics';
import { SkillsPagination } from './components/SkillsPagination';
import { useSkillMarket } from './hooks/useSkillMarket';
import { SkillMarketSettings } from '@/infrastructure/config/components/SkillMarketSettings';
import SkillCard from './components/SkillCard';
import { SkillsGrid } from './components/SkillsGrid';
import { AddSkillDialog } from './components/AddSkillDialog';
import SkillGroupsView from './components/SkillGroupsView';
import { useUserSkillGroups } from '@/features/skill-groups/useUserSkillGroups';
import { resolveSkillGroups } from '@/features/skill-groups/skillGroups';
import './SkillsScene.scss';
import { useSkillsSceneStore, type SkillsView } from './skillsSceneStore';
import {
  getInstalledRankTone,
  type InstalledSortMode,
  type InstalledStatusFilter,
} from './installedRanking';
import { formatSkillDetailPath } from './skillDetailPath';
import { useGallerySceneAutoRefresh } from '@/app/hooks/useGallerySceneAutoRefresh';

const log = createLogger('SkillsScene');

const SHELF_PREVIEW_LIMIT = 8;
const RECENT_SPOTLIGHT_LIMIT = 4;

interface CategoryInfo {
  id: SkillsView;
  labelKey: string;
  sourceLabel?: string;
}

const CATEGORIES: CategoryInfo[] = [
  { id: 'all', labelKey: 'filters.all' },
  { id: 'builtin', labelKey: 'filters.builtin' },
  { id: 'user', labelKey: 'filters.user' },
  { id: 'project', labelKey: 'filters.project' },
  { id: 'groups', labelKey: 'filters.groups' },
];

const SkillsScene: React.FC = () => {
  const { t, formatNumber, currentLanguage } = useI18n('scenes/skills');
  const { t: tComponents } = useI18n('components');
  const { t: tSettings } = useI18n('settings/skills');
  const { t: tCommon } = useI18n('common');
  const isZhLocale = isChineseLocale(currentLanguage);
  const notification = useNotification();
  const peerDevice = usePeerDeviceModeOptional();
  const remoteConnectionActive = peerDevice?.peerMode.active === true;
  const desktopConfigAvailable = isDesktopRuntime() && !remoteConnectionActive;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const marketListRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [marketPageSize, setMarketPageSize] = useState(12);
  const focusPage = useRef(false);
  const {
    activeTab,
    setActiveTab,
    nativeNavigationRequest,
    nativeNavigationTarget,
    searchDraft,
    marketQuery,
    installedView,
    displayMode,
    isAddFormOpen,
    setSearchDraft,
    submitMarketQuery,
    setInstalledView,
    setDisplayMode,
    setAddFormOpen,
    toggleAddForm,
  } = useSkillsSceneStore();

  const [marketSettingsOpen, setMarketSettingsOpen] = useState(false);
  useEffect(() => { if (!desktopConfigAvailable) setMarketSettingsOpen(false); }, [desktopConfigAvailable]);
  const [deleteAnchor, setDeleteAnchor] = useState<ReturnType<typeof captureConfirmationAnchor>>(undefined);
  const [deleteTarget, setDeleteTarget] = useState<SkillInfo | null>(null);
  const [installedSearch, setInstalledSearch] = useState('');
  const [groupSearch, setGroupSearch] = useState('');
  const [sceneCategory, setSceneCategory] = useState<SkillSceneCategoryFilter>('all');
  const [installedSort, setInstalledSort] = useState<InstalledSortMode>('comprehensive');
  const [installedStatus, setInstalledStatus] = useState<InstalledStatusFilter>('all');
  const [expandedShelves, setExpandedShelves] = useState<Partial<Record<SkillCategoryId, boolean>>>({});
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false);
  const [editingPresentation, setEditingPresentation] = useState(false);
  const [editTitleDraft, setEditTitleDraft] = useState('');
  const [editSummaryDraft, setEditSummaryDraft] = useState('');
  const [tryingSkill, setTryingSkill] = useState(false);
  const [selectedDetail, setSelectedDetail] = useState<
    | { type: 'installed'; skillKey: string }
    | { type: 'market'; skill: SkillMarketItem }
    | null
  >(null);
  const skillLocalization = useSkillLocalization();
  const setUserSkillOverride = useSkillPresentationStore((state) => state.setUserOverride);
  const clearUserSkillOverride = useSkillPresentationStore((state) => state.clearUserOverride);

  useEffect(() => {
    if (!nativeNavigationRequest) return;
    setActiveTab(desktopConfigAvailable ? nativeNavigationTarget : 'installed');
    setInstalledSearch('');
    setSelectedDetail(null);
  }, [nativeNavigationRequest, nativeNavigationTarget, desktopConfigAvailable, setActiveTab]);

  const installed = useInstalledSkills({
    searchQuery: installedSearch,
    activeFilter: installedView === 'groups' ? 'all' : installedView,
    sceneCategory,
    sortMode: installedSort,
    statusFilter: installedStatus,
    locale: currentLanguage,
    enabled: desktopConfigAvailable,
  });

  useEffect(() => {
    setGroupSearch('');
  }, [activeTab, installedView, installed.catalogContextKey]);

  useEffect(() => {
    setEditingPresentation(false);
  }, [selectedDetail]);

  const skillGroups = useUserSkillGroups(desktopConfigAvailable);
  const groupSkills = useMemo(() => installed.catalogReady ? installed.skills.map(skill => ({
    ...skill,
    sourceLabel: getSkillSourceLabel(skill, t('list.item.unknownSource')),
    runtimeStatus: installed.globallyDisabledSkillKeys.has(skill.key)
      ? t('groups.globalDisabled')
      : skill.isShadowed ? t('list.item.shadowed') : undefined,
  })) : [], [installed.catalogReady, installed.skills, installed.globallyDisabledSkillKeys, t]);
  const skillGroupCount = useMemo(() => resolveSkillGroups(groupSkills, skillGroups.groups, {
    builtin: key => key, other: '',
  }).length, [groupSkills, skillGroups.groups]);

  const installedMarketIds = useMemo(
    () => installedSkillMarketIds(installed.skills),
    [installed.skills],
  );
  const coverageSourceBySkillKey = useMemo(
    () => buildSkillCoverageSourceMap(installed.skills, t('list.item.unknownSource')),
    [installed.skills, t],
  );
  const selectedInstalledSkill = useMemo(
    () => findSkillByKey(
      installed.skills,
      selectedDetail?.type === 'installed' ? selectedDetail.skillKey : null,
    ),
    [installed.skills, selectedDetail],
  );
  const selectedInstalledPresentation = selectedInstalledSkill
    ? installed.presentationByKey.get(selectedInstalledSkill.key) ?? null
    : null;
  const selectedMarketSkill = selectedDetail?.type === 'market' ? selectedDetail.skill : null;
  const detailDescription = (
    selectedInstalledPresentation?.summary
    ?? selectedInstalledSkill?.description
    ?? selectedMarketSkill?.description
  )?.trim();
  const isSelectedMarketSkillInstalled = selectedMarketSkill
    ? isSkillMarketItemInstalled(selectedMarketSkill, installedMarketIds)
    : false;
  const selectedSkillPathSegments = formatSkillDetailPath(selectedInstalledSkill?.path ?? '')
    .split(/(?<=[\\/])/);

  useEffect(() => {
    if (selectedDetail?.type === 'installed' && !installed.loading && !selectedInstalledSkill) {
      setSelectedDetail(null);
    }
  }, [installed.loading, selectedDetail, selectedInstalledSkill]);

  useEffect(() => {
    if (desktopConfigAvailable) {
      return;
    }
    setActiveTab('installed');
    setAddFormOpen(false);
    setDeleteTarget(null);
    setSelectedDetail(null);
  }, [desktopConfigAvailable, setAddFormOpen, setActiveTab]);

  const market = useSkillMarket({
    searchQuery: marketQuery,
    installedMarketIds,
    pageSize: marketPageSize,
    enabled: desktopConfigAvailable,
    onInstalledChanged: async () => {
      await installed.loadSkills(true);
    },
  });

  const installedSkillSourceBadge = useCallback((skill: SkillInfo) => {
    if (skill.isBuiltin) return t('list.item.builtin');
    const source = getSkillSourceLabel(skill, '');
    if (source && source.toLowerCase() !== 'openbitfun' && source.toLowerCase() !== 'flint') {
      return source;
    }
    return skill.level === 'project' ? t('list.item.project') : t('list.item.user');
  }, [t]);

  const installedSkillAriaLabel = useCallback((skill: SkillInfo) => {
    const source = getSkillSourceLabel(skill, t('list.item.unknownSource'));
    const scope = market.isRemoteWorkspace
      ? skill.level === 'user'
        ? t('list.item.localUser')
        : t('list.item.remoteProject')
      : skill.level === 'user'
        ? t('list.item.user')
        : t('list.item.project');
    return [
      installed.presentationByKey.get(skill.key)?.title ?? skill.name,
      source,
      scope,
      installed.canToggleSkill(skill)
        ? installed.globallyDisabledSkillKeys.has(skill.key)
          ? t('list.item.globalDisabled')
          : t('list.item.globalEnabled')
        : null,
      skill.isShadowed
        ? t('list.item.shadowedTooltip', {
            source: coverageSourceBySkillKey.get(skill.key) ?? t('list.item.unknownSource'),
          })
        : null,
    ].filter(Boolean).join('. ');
  }, [coverageSourceBySkillKey, installed, market.isRemoteWorkspace, t]);

  const refetchSkillsScene = useCallback(async () => {
    await Promise.all([
      installed.loadSkills(true, { background: true }),
      market.refresh({ background: true }),
      skillGroups.reload(),
    ]);
  }, [installed, market, skillGroups]);

  useGallerySceneAutoRefresh({
    sceneId: 'skills',
    refetch: refetchSkillsScene,
  });

  const canRevealSkillPath = !isRemoteWorkspace(workspaceManager.getState().currentWorkspace);

  const handleRevealSkillPath = useCallback(
    async (path: string) => {
      if (!canRevealSkillPath || !path.trim()) {
        return;
      }
      try {
        await workspaceAPI.revealInExplorer(path);
      } catch (error) {
        log.error('Failed to reveal skill path in explorer', { path, error });
        notification.error(t('messages.revealPathFailed', { error: String(error) }));
      }
    },
    [canRevealSkillPath, notification, t],
  );

  const handleCopySkillPath = useCallback(async (path: string) => {
    try {
      await systemAPI.setClipboard(path);
      notification.success(tCommon('contextMenu.status.copyPathSuccess'));
    } catch (error) {
      log.error('Failed to copy skill path', { path, error });
      notification.error(t('messages.copyPathFailed', { error: String(error) }));
    }
  }, [notification, t, tCommon]);

  const installedFiltered = installed.filteredSkills;
  const installedLoadFailed = Boolean(installed.error)
    || (installed.skills.length === 0 && installed.diagnostics.length > 0);

  const marketPageLayout = useSkillsPageLayout({
    viewportRef: scrollRef,
    contentRef,
    gridRef: marketListRef,
    total: market.totalLoaded,
    hasMore: market.hasMore,
    enabled: desktopConfigAvailable && activeTab === 'discover' && !market.marketLoading && !market.marketError,
  });
  useLayoutEffect(() => {
    setMarketPageSize(marketPageLayout.pageSize);
  }, [marketPageLayout.pageSize]);

  const visibleMarketPage = activeTab === 'discover' ? market.currentPage : 0;
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    if (focusPage.current && activeTab === 'discover') {
      marketListRef.current?.focus({ preventScroll: true });
      focusPage.current = false;
    }
  }, [activeTab, installedView, nativeNavigationRequest, visibleMarketPage]);

  const sourceCategories: CategoryInfo[] = installed.sourceGroups.map((group) => ({
    id: group.id,
    labelKey: 'filters.source',
    sourceLabel: group.label,
  }));
  const installedCategories = [...CATEGORIES, ...sourceCategories];
  const categorySections = [
    { title: t('nav.categories.installed'), categories: CATEGORIES },
    { title: t('list.columns.source'), categories: sourceCategories },
  ];
  const searchValue = activeTab === 'discover'
    ? searchDraft
    : installedView === 'groups' ? groupSearch : installedSearch;
  const handleSearchChange = activeTab === 'discover'
    ? setSearchDraft
    : installedView === 'groups' ? setGroupSearch : setInstalledSearch;
  const searchPlaceholder = t(activeTab === 'discover'
    ? 'market.searchPlaceholder'
    : installedView === 'groups' ? 'groups.search' : 'toolbar.searchPlaceholder');

  useEffect(() => {
    if (!installed.loading && !installed.error && installedView.startsWith('source:')
      && !installed.sourceGroups.some((group) => group.id === installedView)) {
      setInstalledView('all');
    }
  }, [installed.loading, installed.error, installed.sourceGroups, installedView, setInstalledView]);

  useEffect(() => {
    if (sceneCategory === 'recent' && installed.recentCount === 0) {
      setSceneCategory('all');
    } else if (
      sceneCategory !== 'all'
      && sceneCategory !== 'ranked'
      && sceneCategory !== 'recent'
      && !(installed.sceneCategoryCounts[sceneCategory] ?? 0)
    ) {
      setSceneCategory('all');
    }
  }, [installed.recentCount, installed.sceneCategoryCounts, sceneCategory]);

  const activeSceneCategories = useMemo(
    () => SKILL_CATEGORY_ORDER.filter((catId) => (installed.sceneCategoryCounts[catId] ?? 0) > 0),
    [installed.sceneCategoryCounts],
  );

  const hasDiagnostics = installed.diagnostics.length > 0 || !installed.diagnosticsAvailable;
  const isDiagnosticsNoticeOnly = installed.diagnosticsAvailable
    && installed.diagnostics.length > 0
    && installed.diagnostics.every((item) => Boolean(item.compatibilityNotice));

  useEffect(() => {
    if (!hasDiagnostics) {
      setDiagnosticsExpanded(false);
    } else if (!isDiagnosticsNoticeOnly) {
      setDiagnosticsExpanded(true);
    }
  }, [hasDiagnostics, isDiagnosticsNoticeOnly]);

  const isGroupedShelfMode =
    sceneCategory === 'all'
    && installedSearch.trim().length === 0
    && installedStatus === 'all';

  const recentSpotlightSkills = useMemo(() => {
    if (!isGroupedShelfMode) return [];
    const activeEnabled = installedFiltered.filter(
      (skill) => !installed.globallyDisabledSkillKeys.has(skill.key),
    );
    const used = activeEnabled.filter((skill) => {
      const usage = installed.presentationByKey.get(skill.key)?.usage;
      return Boolean(usage && usage.count > 0);
    });
    const source = used.length > 0 ? used : activeEnabled;
    return source.slice(0, RECENT_SPOTLIGHT_LIMIT);
  }, [installed.globallyDisabledSkillKeys, installed.presentationByKey, installedFiltered, isGroupedShelfMode]);
  const spotlightHasUsage = useMemo(
    () => recentSpotlightSkills.some((skill) => (installed.presentationByKey.get(skill.key)?.usage?.count ?? 0) > 0),
    [installed.presentationByKey, recentSpotlightSkills],
  );

  const groupedShelves = useMemo(() => {
    if (!isGroupedShelfMode) return [];
    const byCategory = new Map<SkillCategoryId, SkillInfo[]>();
    for (const skill of installedFiltered) {
      const cat = installed.presentationByKey.get(skill.key)?.category ?? 'general';
      const bucket = byCategory.get(cat);
      if (bucket) {
        bucket.push(skill);
      } else {
        byCategory.set(cat, [skill]);
      }
    }
    return SKILL_CATEGORY_ORDER
      .map((categoryId) => ({
        categoryId,
        definition: SKILL_CATEGORIES[categoryId],
        skills: byCategory.get(categoryId) ?? [],
      }))
      .filter((shelf) => shelf.skills.length > 0);
  }, [installed.presentationByKey, installedFiltered, isGroupedShelfMode]);

  const handleToggleShelf = useCallback((categoryId: SkillCategoryId) => {
    setExpandedShelves((prev) => ({
      ...prev,
      [categoryId]: !prev[categoryId],
    }));
  }, []);

  const handleBatchLocalize = useCallback(async (force = false) => {
    const result = await skillLocalization.localizeSkills(installed.skills, currentLanguage, { force });
    if (result.cancelled) {
      return;
    }
    if (result.error && result.localizedCount === 0) {
      notification.error(t('localize.failed', { error: result.error }));
      return;
    }
    if (result.localizedCount > 0) {
      notification.success(t('localize.success', { count: result.localizedCount }));
    }
  }, [currentLanguage, installed.skills, notification, skillLocalization, t]);

  const handleTrySkillInChat = useCallback(async (skillName: string, prompt?: string) => {
    if (tryingSkill) return;
    setTryingSkill(true);
    try {
      const opened = await trySkillInChat({ skillName, prompt });
      if (opened) {
        setSelectedDetail(null);
      } else {
        notification.warning(t('detail.tryUnavailable'));
      }
    } catch (error) {
      log.error('Failed to open chat with skill prompt', { skillName, error });
      notification.error(t('detail.tryFailed'));
    } finally {
      setTryingSkill(false);
    }
  }, [notification, t, tryingSkill]);

  const handleStartEditPresentation = useCallback(() => {
    if (!selectedInstalledSkill || !selectedInstalledPresentation) return;
    setEditTitleDraft(selectedInstalledPresentation.title);
    setEditSummaryDraft(selectedInstalledPresentation.summary);
    setEditingPresentation(true);
  }, [selectedInstalledPresentation, selectedInstalledSkill]);

  const handleSaveEditPresentation = useCallback(() => {
    if (!selectedInstalledSkill || !selectedInstalledPresentation) return;
    const nextTitle = editTitleDraft.trim() || selectedInstalledSkill.name;
    const nextSummary = editSummaryDraft.trim();
    setUserSkillOverride(selectedInstalledPresentation.identity, {
      displayName: nextTitle,
      summary: nextSummary,
      whenToUse: selectedInstalledPresentation.whenToUse,
      examplePrompts: selectedInstalledPresentation.examplePrompts,
      category: selectedInstalledPresentation.category,
      locale: currentLanguage,
      sourceHash: selectedInstalledPresentation.sourceHash,
    });
    setEditingPresentation(false);
    notification.success(t('detail.customSaved'));
  }, [
    currentLanguage,
    editSummaryDraft,
    editTitleDraft,
    notification,
    selectedInstalledPresentation,
    selectedInstalledSkill,
    setUserSkillOverride,
    t,
  ]);

  const handleResetPresentation = useCallback(() => {
    if (!selectedInstalledPresentation) return;
    clearUserSkillOverride(selectedInstalledPresentation.identity);
    setEditingPresentation(false);
    notification.success(t('detail.customReset'));
  }, [clearUserSkillOverride, notification, selectedInstalledPresentation, t]);

  useEffect(() => {
    if (!desktopConfigAvailable || Boolean(selectedDetail) || isAddFormOpen || marketSettingsOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target
        && (
          target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.isContentEditable
        )
      ) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [desktopConfigAvailable, isAddFormOpen, marketSettingsOpen, selectedDetail]);

  const renderInstalledCard = useCallback((skill: SkillInfo) => {
    const presentation = installed.presentationByKey.get(skill.key);
    const rankMeta = installed.rankByKey.get(skill.key);
    const isDisabled = installed.globallyDisabledSkillKeys.has(skill.key);
    const canToggle = installed.canToggleSkill(skill);
    const usageCount = presentation?.usage?.count ?? 0;
    const cardRank = isGroupedShelfMode
      ? rankMeta?.categoryRank
      : rankMeta?.globalRank;

    return (
      <SkillCard
        key={skill.key}
        name={presentation?.title ?? skill.name}
        subtitleSlug={presentation?.subtitleSlug}
        description={presentation?.summary || skill.description}
        category={presentation?.category}
        rank={cardRank}
        sourceLabel={installedSkillSourceBadge(skill)}
        usageBadge={usageCount > 0 ? t('list.item.usedCount', { count: usageCount }) : undefined}
        ariaLabel={installedSkillAriaLabel(skill)}
        layout={displayMode}
        onOpenDetails={() => setSelectedDetail({ type: 'installed', skillKey: skill.key })}
        onTrySkill={() => void handleTrySkillInChat(skill.name, presentation?.examplePrompts[0])}
        trying={tryingSkill}
        toggle={canToggle ? {
          enabled: !isDisabled,
          disabled: installed.savingGlobalSkillKey !== null,
          busy: installed.savingGlobalSkillKey === skill.key,
          label: t('list.item.globalToggleLabel', { name: skill.name }),
          onToggle: (nextEnabled) => {
            void installed.handleGlobalSkillToggle(skill, nextEnabled);
          },
        } : undefined}
        level={skill.level}
        shadowed={skill.isShadowed}
        builtin={skill.isBuiltin}
        globallyDisabled={isDisabled}
        data-testid="skill-list-item"
        data-skill-key={skill.key}
        data-skill-id={skill.key}
        data-skill-name={skill.name}
        data-skill-level={skill.level}
        data-skill-builtin={skill.isBuiltin ? 'true' : 'false'}
      />
    );
  }, [
    displayMode,
    handleTrySkillInChat,
    installed,
    installedSkillAriaLabel,
    installedSkillSourceBadge,
    isGroupedShelfMode,
    t,
    tryingSkill,
  ]);

  const activeCategoryHeading = useMemo(() => {
    if (installedSearch.trim()) {
      return t('shelf.searchResults');
    }
    if (sceneCategory === 'ranked') {
      return t('categories.scene.ranked');
    }
    if (sceneCategory === 'recent') {
      return t('categories.scene.recent');
    }
    if (sceneCategory !== 'all') {
      return t(SKILL_CATEGORIES[sceneCategory].labelKey);
    }
    return t('nav.title');
  }, [installedSearch, sceneCategory, t]);

  return (
    <div
      className="openbitfun-skills-scene"
      data-testid="agent-skill-panel"
      data-openbitfun-scene="skills"
      data-openbitfun-part="root"
      data-openbitfun-tab={activeTab}
    >
      <ScrollArea className="skills-scene__scroll" ref={scrollRef}>
        <div className="skills-scene__content" ref={contentRef}>
          <header className="skills-hero" data-openbitfun-scene="skills" data-openbitfun-part="header">
            <div className="skills-hero__brand">
              <div className="skills-hero__wordmark">
                <span className="skills-hero__hairline skills-hero__hairline--left" aria-hidden="true" />
                <h1 className="skills-scene__title">
                  {t(activeTab === 'installed' ? 'nav.title' : 'market.title')}
                </h1>
                <span className="skills-hero__hairline skills-hero__hairline--right" aria-hidden="true" />
              </div>

              {activeTab === 'installed' && (
                installed.catalogReady
                || (desktopConfigAvailable && hasDiagnostics)
                || (desktopConfigAvailable && installedView !== 'groups' && isZhLocale && (installed.unlocalizedCount > 0 || skillLocalization.translating))
              ) && (
                <div className="skills-hero__meta-row">
                  {installed.catalogReady && (
                    <span className="skills-hero__count">
                      {t('shelf.countShort', {
                        count: formatNumber(
                          installedView === 'groups'
                            ? installed.counts.all
                            : (installed.counts[installedView] ?? installed.skills.length),
                        ),
                      })}
                    </span>
                  )}

                  {desktopConfigAvailable && hasDiagnostics && (
                    <button
                      type="button"
                      className={`skills-hero__meta-action skills-hero__diag-trigger${isDiagnosticsNoticeOnly ? '' : ' is-warning'}${diagnosticsExpanded ? ' is-open' : ''}`}
                      aria-expanded={diagnosticsExpanded}
                      onClick={() => setDiagnosticsExpanded((prev) => !prev)}
                    >
                      <span className="skills-hero__meta-dot" aria-hidden="true" />
                      <span>
                        {installed.diagnostics.length > 0
                          ? t('shelf.noticeChip', { count: formatNumber(installed.diagnostics.length) })
                          : t('list.diagnosticsUnavailable')}
                      </span>
                    </button>
                  )}

                  {desktopConfigAvailable
                    && installedView !== 'groups'
                    && isZhLocale
                    && (installed.unlocalizedCount > 0 || skillLocalization.translating) && (
                      skillLocalization.translating ? (
                        <button
                          type="button"
                          className="skills-hero__meta-action is-active"
                          onClick={skillLocalization.cancelLocalization}
                          data-testid="skills-localize-cancel-btn"
                        >
                          <Icon glyph={X} size="2xs" />
                          <span>
                            {t('localize.progress', {
                              completed: skillLocalization.progress?.completed ?? 0,
                              total: skillLocalization.progress?.total ?? 0,
                            })}
                          </span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="skills-hero__meta-action"
                          onClick={() => void handleBatchLocalize(false)}
                          data-testid="skills-localize-btn"
                        >
                          <Icon glyph={Languages} size="2xs" />
                          <span>{t('localize.compactAction', { count: installed.unlocalizedCount })}</span>
                        </button>
                      )
                  )}
                </div>
              )}
            </div>

            <div
              className="skills-hero__actions"
              data-openbitfun-reading-surface="before"
              data-openbitfun-scene="skills"
              data-openbitfun-part="pageActions"
            >
              {desktopConfigAvailable && (
                <div className="skills-hero__search-box" data-openbitfun-scene="skills" data-openbitfun-part="controls">
                  <Search size={14} className="skills-hero__search-icon" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    className="skills-hero__search-input"
                    value={searchValue}
                    onChange={(event) => handleSearchChange(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && activeTab === 'discover') {
                        submitMarketQuery();
                      }
                    }}
                    placeholder={searchPlaceholder}
                    aria-label={searchPlaceholder}
                  />
                  {searchValue ? (
                    <button
                      type="button"
                      className="skills-hero__search-clear"
                      aria-label={tComponents('search.clear')}
                      onClick={() => {
                        handleSearchChange('');
                        if (activeTab === 'discover') submitMarketQuery();
                        searchInputRef.current?.focus();
                      }}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  ) : (
                    <span className="skills-hero__kbd-hint" aria-hidden="true">/</span>
                  )}
                </div>
              )}

              <Button
                className="skills-scene__market-button"
                data-openbitfun-reading-surface="self"
                variant="outline"
                size="sm"
                leadingIcon={activeTab === 'installed' ? <Icon glyph={Store} size="sm" /> : <Icon name="arrow-left" size="sm" />}
                disabled={!desktopConfigAvailable}
                onClick={() => setActiveTab(activeTab === 'installed' ? 'discover' : 'installed')}
                data-testid="skills-market-button"
              >
                {t(activeTab === 'installed' ? 'nav.anchors.market' : 'nav.anchors.installed')}
              </Button>

              {desktopConfigAvailable && (
                activeTab === 'installed' ? (
                  <Button
                    className="skills-controls__add"
                    variant="primary"
                    size="sm"
                    leadingIcon={<Icon name="plus" size="sm" />}
                    onClick={toggleAddForm}
                    data-testid="skills-add-skill-btn"
                  >
                    {t('toolbar.addTooltip')}
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => setMarketSettingsOpen(true)}>
                    {tSettings('market.settings.title')}
                  </Button>
                )
              )}
            </div>
          </header>

          {desktopConfigAvailable && activeTab === 'installed' && (
            <section
              className="skills-toolbar"
              aria-label={t('categories.sceneLabel')}
              data-openbitfun-reading-surface="before"
              data-openbitfun-scene="skills"
              data-openbitfun-part="sceneStrip"
            >
              <div className="skills-toolbar__categories">
                {installedView === 'groups' ? (
                  <span className="skills-toolbar__groups-label">{t('groups.title')}</span>
                ) : !installed.loading && !installedLoadFailed && installed.skills.length > 0 ? (
                  <div className="skills-toolbar__pills" role="tablist" aria-label={t('categories.sceneLabel')}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sceneCategory === 'all'}
                      className={`skills-toolbar__pill${sceneCategory === 'all' ? ' is-active' : ''}`}
                      onClick={() => setSceneCategory('all')}
                    >
                      <span>{t('filters.all')}</span>
                      <span className="skills-toolbar__pill-count">
                        {formatNumber(installed.counts[installedView] ?? installed.skills.length)}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={sceneCategory === 'ranked'}
                      className={`skills-toolbar__pill${sceneCategory === 'ranked' ? ' is-active' : ''}`}
                      onClick={() => setSceneCategory('ranked')}
                    >
                      <span>{t('categories.scene.ranked')}</span>
                      <span className="skills-toolbar__pill-count">
                        {formatNumber(installed.counts[installedView] ?? installed.skills.length)}
                      </span>
                    </button>
                    {installed.recentCount > 0 && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={sceneCategory === 'recent'}
                        className={`skills-toolbar__pill${sceneCategory === 'recent' ? ' is-active' : ''}`}
                        onClick={() => setSceneCategory('recent')}
                      >
                        <span>{t('categories.scene.recent')}</span>
                        <span className="skills-toolbar__pill-count">{formatNumber(installed.recentCount)}</span>
                      </button>
                    )}
                    {activeSceneCategories.map((catId) => {
                      const def = SKILL_CATEGORIES[catId];
                      const count = installed.sceneCategoryCounts[catId] ?? 0;
                      const label = t(def.labelKey);
                      return (
                        <button
                          key={catId}
                          type="button"
                          role="tab"
                          aria-selected={sceneCategory === catId}
                          className={`skills-toolbar__pill${sceneCategory === catId ? ' is-active' : ''}`}
                          onClick={() => setSceneCategory(catId)}
                        >
                          <span>{label}</span>
                          <span className="skills-toolbar__pill-count">{formatNumber(count)}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              <div className="skills-toolbar__tools">
                {installedView !== 'groups' && (
                  <>
                    <Select
                      className="skills-toolbar__sort"
                      size="sm"
                      value={installedSort}
                      aria-label={t('toolbar.sortLabel')}
                      options={[
                        { value: 'comprehensive', label: t('toolbar.sort.comprehensive') },
                        { value: 'usage', label: t('toolbar.sort.usage') },
                        { value: 'recent', label: t('toolbar.sort.recent') },
                        { value: 'status', label: t('toolbar.sort.status') },
                        { value: 'name', label: t('toolbar.sort.name') },
                      ]}
                      onValueChange={(value) => setInstalledSort(value as InstalledSortMode)}
                    />
                    <Select
                      className="skills-toolbar__status"
                      size="sm"
                      value={installedStatus}
                      aria-label={t('toolbar.statusLabel')}
                      options={[
                        { value: 'all', label: t('toolbar.status.all') },
                        {
                          value: 'enabled',
                          label: `${t('toolbar.status.enabled')} · ${formatNumber(installed.enabledCount)}`,
                        },
                        {
                          value: 'disabled',
                          label: `${t('toolbar.status.disabled')} · ${formatNumber(installed.disabledCount)}`,
                        },
                      ]}
                      onValueChange={(value) => setInstalledStatus(value as InstalledStatusFilter)}
                    />
                  </>
                )}

                <Select
                  className="skills-toolbar__source"
                  size="sm"
                  value={installedView}
                  aria-label={t('nav.categories.installed')}
                  options={categorySections.flatMap((section) => section.categories.map((category) => {
                    const count = category.id === 'groups' ? skillGroupCount : installed.counts[category.id] ?? 0;
                    const countAvailable = category.id === 'groups'
                      ? skillGroups.ready && installed.catalogReady
                      : installed.catalogReady;
                    const label = category.id === 'all'
                      ? t('filters.allSources')
                      : t(category.labelKey, { source: category.sourceLabel });
                    return {
                      value: category.id,
                      label: category.id === 'all' || !countAvailable
                        ? label
                        : `${label} · ${formatNumber(count)}`,
                      group: section.title,
                    };
                  }))}
                  onValueChange={(value) => {
                    const category = installedCategories.find((candidate) => candidate.id === value);
                    if (category) setInstalledView(category.id);
                  }}
                />

                {installedView !== 'groups' && (
                  <div
                    className="skills-toolbar__view-switch"
                    role="group"
                    aria-label={`${t('toolbar.viewGrid')} / ${t('toolbar.viewList')}`}
                  >
                    <button
                      type="button"
                      className={`skills-toolbar__view-btn${displayMode === 'grid' ? ' is-active' : ''}`}
                      aria-label={t('toolbar.viewGrid')}
                      aria-pressed={displayMode === 'grid'}
                      title={t('toolbar.viewGrid')}
                      onClick={() => setDisplayMode('grid')}
                    >
                      <LayoutGrid size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={`skills-toolbar__view-btn${displayMode === 'list' ? ' is-active' : ''}`}
                      aria-label={t('toolbar.viewList')}
                      aria-pressed={displayMode === 'list'}
                      title={t('toolbar.viewList')}
                      onClick={() => setDisplayMode('list')}
                    >
                      <List size={14} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            </section>
          )}

          <main
            className="skills-page"
            id="skills-page"
            data-openbitfun-scene="skills"
            data-openbitfun-part="content"
            data-openbitfun-tab={activeTab}
            data-openbitfun-category={activeTab === 'installed' ? installedView : undefined}
          >
            {activeTab === 'installed' && (
              <div className="skills-installed" id="skills-panel-installed" role="region" aria-label={t('installed.titleAll')} data-openbitfun-scene="skills" data-openbitfun-part="installed">
                <div className="skills-main" data-openbitfun-scene="skills" data-openbitfun-part="main">
                  {desktopConfigAvailable && hasDiagnostics && diagnosticsExpanded && (
                    <SkillScanDiagnostics
                      key={installed.catalogContextKey}
                      diagnostics={installed.diagnostics}
                      diagnosticsAvailable={installed.diagnosticsAvailable}
                      loading={installed.loading}
                      canRevealPath={canRevealSkillPath}
                      defaultOpen={isDiagnosticsNoticeOnly}
                      onRetry={() => { void installed.loadSkills(true); }}
                      onCopyPath={handleCopySkillPath}
                      onRevealPath={handleRevealSkillPath}
                    />
                  )}
                  {!desktopConfigAvailable ? (
                    <div className="skills-main__empty" data-openbitfun-reading-surface="before" data-testid="skills-management-unavailable" data-openbitfun-scene="skills" data-openbitfun-part="empty">
                      <Icon name="book-open" size="lg" />
                      <span>{t(remoteConnectionActive ? 'list.remoteUnavailable' : 'list.desktopUnavailable')}</span>
                    </div>
                  ) : installedView === 'groups' ? (
                    <SkillGroupsView
                      key={installed.catalogContextKey}
                      searchQuery={groupSearch}
                      skills={groupSkills}
                      collection={skillGroups}
                      catalogReady={installed.catalogReady}
                      catalogLoading={installed.loading}
                      catalogIncomplete={installed.diagnostics.length > 0 || !installed.diagnosticsAvailable}
                      onRefresh={() => { void installed.loadSkills(true); void skillGroups.reload(); }}
                    />
                  ) : (
                    <div className="skills-main__list-shell">
                      {installed.loading && (
                        <div className="skills-main__table" role="group" aria-busy="true" aria-label={t('list.loading')} data-openbitfun-scene="skills" data-openbitfun-part="installedTable">
                          <div className="skills-main__loading" role="list">
                            {Array.from({ length: 8 }).map((_, i) => (
                              <div
                                key={`ins-sk-${i}`}
                                className="skills-card-skeleton"
                                style={{ '--surface-stagger-index': i } as React.CSSProperties}
                                aria-hidden="true"
                                data-openbitfun-scene="skills"
                                data-openbitfun-part="skeleton"
                              >
                                <span className="skills-card-skeleton__line skills-card-skeleton__line--title" />
                                <span className="skills-card-skeleton__line" />
                                <span className="skills-card-skeleton__line skills-card-skeleton__line--short" />
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {!installed.loading && installedLoadFailed && (
                        <div className="skills-main__empty skills-main__empty--error" data-openbitfun-reading-surface="before" data-openbitfun-scene="skills" data-openbitfun-part="error">
                          <Icon name="book-open" size="lg" />
                          <span>{t('list.loadFailed')}</span>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void installed.loadSkills(true)}
                          >
                            {t('list.retry')}
                          </Button>
                        </div>
                      )}

                      {!installed.loading && !installedLoadFailed && installedFiltered.length === 0 && (
                        <div className="skills-main__empty" data-openbitfun-reading-surface="before" data-testid="skill-list-empty" data-openbitfun-scene="skills" data-openbitfun-part="empty">
                          <Icon name="book-open" size="lg" />
                          <span>
                            {installed.skills.length === 0
                              ? t('list.empty.noSkills')
                              : t('list.empty.noMatch')}
                          </span>
                        </div>
                      )}

                      {!installed.loading && !installedLoadFailed && installedFiltered.length > 0 && (
                        <div
                          className="skills-main__table"
                          role="group"
                          aria-label={t('nav.title')}
                          data-openbitfun-scene="skills"
                          data-openbitfun-part="installedTable"
                        >
                          {isGroupedShelfMode ? (
                            <div className="skills-shelves" id="skills-installed-list" data-testid="skill-list">
                              {recentSpotlightSkills.length > 0 && (
                                <section
                                  className="skills-shelf skills-shelf--recent"
                                  aria-label={t(spotlightHasUsage ? 'shelf.recentTitle' : 'shelf.topRankedTitle')}
                                >
                                  <div className="skills-shelf__head">
                                    <h2 className="skills-shelf__title">
                                      {t(spotlightHasUsage ? 'shelf.recentTitle' : 'shelf.topRankedTitle')}
                                    </h2>
                                    <div className="skills-shelf__aside">
                                      <span className="skills-shelf__count">
                                        {t('shelf.countShort', { count: formatNumber(recentSpotlightSkills.length) })}
                                      </span>
                                      <button
                                        type="button"
                                        className="skills-shelf__toggle"
                                        onClick={() => setSceneCategory('ranked')}
                                      >
                                        <span>{t('shelf.viewFullRanking')}</span>
                                      </button>
                                    </div>
                                  </div>
                                  <div className="skills-recent-strip" role="list">
                                    {recentSpotlightSkills.map((skill, idx) => {
                                      const presentation = installed.presentationByKey.get(skill.key);
                                      const category = presentation?.category ?? 'general';
                                      const count = presentation?.usage?.count ?? 0;
                                      const rankNum = idx + 1;
                                      const categoryLabel = t(SKILL_CATEGORIES[category].labelKey);
                                      return (
                                        <div
                                          key={`recent-${skill.key}`}
                                          className="skills-recent-tile"
                                          role="listitem"
                                          data-openbitfun-reading-surface="self"
                                          data-skill-category={category}
                                        >
                                          <button
                                            type="button"
                                            className="skills-recent-tile__open"
                                            aria-label={installedSkillAriaLabel(skill)}
                                            onClick={() => setSelectedDetail({ type: 'installed', skillKey: skill.key })}
                                          />
                                          <span
                                            className={`skills-recent-tile__rank skills-card__rank skills-card__rank--${getInstalledRankTone(rankNum)}`}
                                          >
                                            #{rankNum}
                                          </span>
                                          <span className="skills-recent-tile__copy">
                                            <span className="skills-recent-tile__name">{presentation?.title ?? skill.name}</span>
                                            <span className="skills-recent-tile__meta">
                                              {count > 0
                                                ? `${categoryLabel} · ${t('list.item.usedCount', { count })}`
                                                : categoryLabel}
                                            </span>
                                          </span>
                                          <button
                                            type="button"
                                            className="skills-recent-tile__try"
                                            disabled={tryingSkill}
                                            title={t('shelf.quickTry')}
                                            aria-label={t('shelf.quickTry')}
                                            onClick={(event) => {
                                              event.stopPropagation();
                                              void handleTrySkillInChat(skill.name, presentation?.examplePrompts[0]);
                                            }}
                                          >
                                            <Icon glyph={ArrowUpRight} size="2xs" />
                                          </button>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </section>
                              )}

                              {groupedShelves.map(({ categoryId, definition, skills: shelfSkills }) => {
                                const isExpanded = Boolean(expandedShelves[categoryId]);
                                const hasOverflow = shelfSkills.length > SHELF_PREVIEW_LIMIT;
                                const visibleSkills = isExpanded
                                  ? shelfSkills
                                  : shelfSkills.slice(0, SHELF_PREVIEW_LIMIT);

                                return (
                                  <section
                                    key={categoryId}
                                    className="skills-shelf"
                                    data-skill-category={categoryId}
                                  >
                                    <div className="skills-shelf__head">
                                      <h2 className="skills-shelf__title">{t(definition.labelKey)}</h2>
                                      <div className="skills-shelf__aside">
                                        <span className="skills-shelf__count">
                                          {t('shelf.countShort', { count: formatNumber(shelfSkills.length) })}
                                        </span>
                                        {hasOverflow && (
                                          <button
                                            type="button"
                                            className="skills-shelf__toggle"
                                            onClick={() => handleToggleShelf(categoryId)}
                                          >
                                            <span>
                                              {isExpanded
                                                ? t('shelf.collapse')
                                                : t('shelf.expandAll')}
                                            </span>
                                            <Icon glyph={isExpanded ? ChevronUp : ChevronDown} size="2xs" />
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                    <div
                                      className={`skills-main__grid${displayMode === 'list' ? ' skills-main__grid--list' : ''}`}
                                      role="list"
                                    >
                                      {visibleSkills.map(renderInstalledCard)}
                                    </div>
                                  </section>
                                );
                              })}
                            </div>
                          ) : (
                            <section className="skills-shelf skills-shelf--focused">
                              <div className="skills-shelf__head">
                                <h2 className="skills-shelf__title">{activeCategoryHeading}</h2>
                                <span className="skills-shelf__count">
                                  {t('shelf.countShort', { count: formatNumber(installedFiltered.length) })}
                                </span>
                              </div>
                              <div
                                className={`skills-main__grid${displayMode === 'list' ? ' skills-main__grid--list' : ''}`}
                                id="skills-installed-list"
                                role="list"
                                data-testid="skill-list"
                              >
                                {installedFiltered.map(renderInstalledCard)}
                              </div>
                            </section>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {desktopConfigAvailable && activeTab === 'discover' && (
              <div className="skills-discover" id="skills-panel-discover" role="region" aria-label={t('market.title')} data-openbitfun-scene="skills" data-openbitfun-part="discover">
                <div className="skills-discover__content">
                  {!market.marketLoading && market.sourceErrors.length > 0 && (
                    <div className="skills-discover__state" data-openbitfun-reading-surface="before" role="alert">
                      {market.sourceErrors.map(error => <p key={error}>{error}</p>)}
                    </div>
                  )}
                  {!market.marketLoading && !market.marketError && marketQuery && market.totalLoaded > 0 && (
                    <div className="skills-discover__results-info" data-openbitfun-reading-surface="before" data-openbitfun-scene="skills" data-openbitfun-part="resultsInfo" role="status">
                      <OverflowText>{t('market.resultsInfo', { query: marketQuery, count: market.totalLoaded })}</OverflowText>
                    </div>
                  )}
                  {market.marketLoading && (
                    <LoadingState className="skills-discover__state" data-openbitfun-reading-surface="before" role="status" size="sm" data-openbitfun-scene="skills" data-openbitfun-part="loading">
                      {t('market.loading')}
                    </LoadingState>
                  )}

                  {!market.marketLoading && market.marketError && (
                    <Empty
                      className="skills-discover__state"
                      data-openbitfun-reading-surface="before"
                      role="alert"
                      icon={<Icon name="book-open" />}
                      description={market.marketError}
                      actions={<Button variant="outline" size="sm" onClick={() => void market.refresh()}>{t('list.retry')}</Button>}
                      data-openbitfun-scene="skills"
                      data-openbitfun-part="error"
                    />
                  )}

                  {!market.marketLoading && !market.marketError && !market.loadingMore && market.marketSkills.length === 0 && (
                    <Empty
                      className="skills-discover__state"
                      data-openbitfun-reading-surface="before"
                      icon={<Icon name="book-open" />}
                      description={marketQuery ? t('market.empty.noMatch') : t('market.empty.noSkills')}
                      data-testid="skill-list-empty"
                      data-openbitfun-scene="skills"
                      data-openbitfun-part="empty"
                    />
                  )}

                  {!market.marketLoading && !market.marketError && market.marketSkills.length > 0 && (
                    <SkillsGrid
                      rows={marketPageLayout.rows}
                      paginated={market.totalPages > 1 || market.hasMore}
                      id="skills-market-list"
                      ref={marketListRef}
                      aria-label={t('pagination.page', { page: formatNumber(market.currentPage + 1) })}
                      aria-busy={market.loadingMore || undefined}
                    >
                      {market.marketSkills.map(skill => {
                        const isInstalled = isSkillMarketItemInstalled(skill, installedMarketIds);
                        const isDownloading = market.downloadingPackage === skill.installId;
                        return (
                          <SkillCard
                            key={skill.installId}
                            data-testid="skills-market-card"
                            data-skill-install-id={skill.installId}
                            data-skill-id={skill.installId}
                            data-skill-name={skill.name}
                            data-skill-installed={isInstalled ? 'true' : 'false'}
                            name={skill.name}
                            sourceLabel={skill.marketName || skill.source}
                            description={skill.description}
                            ariaLabel={[skill.name, skill.marketName, skill.source, isInstalled && t('market.item.installed')].filter(Boolean).join(', ')}
                            iconKind="market"
                            action={{
                              icon: <Icon name={isInstalled ? 'check-circle' : 'arrow-down'} size="sm" />,
                              label: isDownloading ? t('market.item.downloading') : isInstalled ? t('market.item.installed') : t('market.item.downloadProject'),
                              title: isInstalled ? t('market.item.installedTooltip') : t('market.item.downloadProject'),
                              loading: isDownloading,
                              disabled: isDownloading || !market.hasWorkspace || market.isRemoteWorkspace || isInstalled,
                              onClick: () => void market.handleDownload(skill, 'project'),
                            }}
                            onOpenDetails={() => setSelectedDetail({ type: 'market', skill })}
                          />
                        );
                      })}
                    </SkillsGrid>
                  )}
                  {!market.marketLoading && !market.marketError && market.marketSkills.length > 0 && (
                    <SkillsPagination
                      listId="skills-market-list"
                      pagination={{
                        page: market.currentPage + 1,
                        totalPages: market.totalPages,
                        start: market.currentPage * marketPageSize + 1,
                        end: Math.min((market.currentPage + 1) * marketPageSize, market.totalLoaded),
                      }}
                      total={market.totalLoaded}
                      hasMore={market.hasMore}
                      loading={market.loadingMore}
                      onPageChange={page => {
                        if (page === market.currentPage + 1) return;
                        focusPage.current = true;
                        void market.goToPage(page - 1);
                      }}
                    />
                  )}
                  {!market.marketLoading && !market.marketError && market.pageError !== null && (
                    <div className="skills-pagination__controls" data-openbitfun-reading-surface="before" role="alert">
                      <span>{t('market.errorPrefix')}{market.pageError}</span>
                      <Button variant="outline" size="sm" onClick={() => {
                        focusPage.current = true;
                        void market.retryPage();
                      }}>
                        {t('list.retry')}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </main>
        </div>
      </ScrollArea>

      <Dialog open={marketSettingsOpen && desktopConfigAvailable} onOpenChange={setMarketSettingsOpen} size="md">
        <DialogHeader>
          <DialogHeading><DialogTitle>{tSettings('market.settings.title')}</DialogTitle></DialogHeading>
          <DialogClose />
        </DialogHeader>
        <DialogBody>
          {marketSettingsOpen && desktopConfigAvailable && <SkillMarketSettings onSaved={() => setMarketSettingsOpen(false)} />}
        </DialogBody>
      </Dialog>

      <Dialog
        open={desktopConfigAvailable && Boolean(selectedDetail)}
        onOpenChange={(nextOpen) => { if (!nextOpen) setSelectedDetail(null); }}
        size="md"
        data-testid="skill-detail-panel"
      >
        <DialogHeader>
          <DialogHeading>
            <div className="skills-detail__title-group">
              <DialogTitle data-testid="skill-detail-title">
                {selectedInstalledPresentation?.title ?? selectedInstalledSkill?.name ?? selectedMarketSkill?.name ?? ''}
              </DialogTitle>
              {selectedInstalledPresentation?.subtitleSlug ? (
                <span className="skills-detail__slug">{selectedInstalledPresentation.subtitleSlug}</span>
              ) : null}
              {selectedInstalledSkill && !editingPresentation ? (
                <Tooltip content={t('detail.editCustom')} trigger="hover-focus">
                  <IconButton
                    size="xs"
                    variant="quiet"
                    icon={<Icon glyph={Pencil} size="2xs" />}
                    aria-label={t('detail.editCustom')}
                    onClick={handleStartEditPresentation}
                  />
                </Tooltip>
              ) : null}
            </div>
            {selectedInstalledSkill || isSelectedMarketSkillInstalled ? (
              <div
                className="skills-detail__badges"
                data-openbitfun-scene="skills"
                data-openbitfun-part="detailBadges"
              >
                {selectedInstalledSkill ? (
                  <>
                    {selectedInstalledPresentation ? (
                      <StatusPill
                        tone="neutral"
                        leading={<Icon glyph={SKILL_CATEGORIES[selectedInstalledPresentation.category].icon} size="2xs" />}
                      >
                        {t(SKILL_CATEGORIES[selectedInstalledPresentation.category].labelKey)}
                      </StatusPill>
                    ) : null}
                    <StatusPill tone="neutral">
                      {selectedInstalledSkill.isBuiltin
                        ? t('list.item.builtin')
                        : installedSkillSourceBadge(selectedInstalledSkill)}
                    </StatusPill>
                    <StatusPill tone="neutral">
                      {market.isRemoteWorkspace
                        ? selectedInstalledSkill.level === 'user'
                          ? t('list.item.localUser')
                          : t('list.item.remoteProject')
                        : selectedInstalledSkill.level === 'user'
                          ? t('list.item.user')
                          : t('list.item.project')}
                    </StatusPill>
                    {selectedInstalledPresentation?.usage?.count ? (
                      <StatusPill tone="success" leading={<Icon glyph={Clock} size="2xs" />}>
                        {t('list.item.usedCount', { count: selectedInstalledPresentation.usage.count })}
                      </StatusPill>
                    ) : null}
                    {selectedInstalledSkill.isShadowed && (
                      <StatusPill tone="warning" leading={<Icon glyph={ShieldAlert} />}>
                        {t('list.item.shadowed')}
                      </StatusPill>
                    )}
                  </>
                ) : (
                  <StatusPill tone="success" leading={<Icon name="check-circle" size="2xs" />}>
                    {t('market.item.installed')}
                  </StatusPill>
                )}
              </div>
            ) : null}
          </DialogHeading>
          <DialogClose data-testid="skill-detail-close" />
        </DialogHeader>
        <DialogBody>
          <div className="skills-detail" data-openbitfun-scene="skills" data-openbitfun-part="detail">
            {selectedInstalledSkill && editingPresentation ? (
              <div className="skills-detail__editor">
                <label className="skills-detail__editor-field">
                  <span>{t('detail.customNameLabel')}</span>
                  <input
                    type="text"
                    className="skills-detail__input"
                    value={editTitleDraft}
                    onChange={(event) => setEditTitleDraft(event.target.value)}
                    placeholder={selectedInstalledSkill.name}
                  />
                </label>
                <label className="skills-detail__editor-field">
                  <span>{t('detail.customSummaryLabel')}</span>
                  <textarea
                    className="skills-detail__textarea"
                    rows={2}
                    value={editSummaryDraft}
                    onChange={(event) => setEditSummaryDraft(event.target.value)}
                    placeholder={selectedInstalledSkill.description}
                  />
                </label>
                <div className="skills-detail__editor-actions">
                  {selectedInstalledPresentation?.localizationSource === 'user' ? (
                    <Button
                      size="xs"
                      variant="text"
                      leadingIcon={<Icon glyph={RotateCcw} size="2xs" />}
                      onClick={handleResetPresentation}
                    >
                      {t('detail.resetCustom')}
                    </Button>
                  ) : null}
                  <Button size="xs" variant="outline" onClick={() => setEditingPresentation(false)}>
                    {t('deleteModal.cancel')}
                  </Button>
                  <Button size="xs" variant="primary" onClick={handleSaveEditPresentation}>
                    {t('detail.saveCustom')}
                  </Button>
                </div>
              </div>
            ) : detailDescription ? (
              <ScrollArea
                className="skills-detail__description-scroll"
                tabIndex={0}
                data-openbitfun-scene="skills"
                data-openbitfun-part="detailDescriptionViewport"
              >
                <p
                  className="skills-detail__description"
                  data-openbitfun-scene="skills"
                  data-openbitfun-part="detailDescription"
                  data-testid="skill-detail-description"
                >
                  {detailDescription}
                </p>
                {selectedInstalledPresentation?.isLocalized
                  && selectedInstalledPresentation.originalDescription
                  && selectedInstalledPresentation.originalDescription !== detailDescription ? (
                    <p className="skills-detail__original-desc">
                      {selectedInstalledPresentation.originalDescription}
                    </p>
                  ) : null}
              </ScrollArea>
            ) : null}

            {selectedInstalledSkill && selectedInstalledPresentation && !editingPresentation ? (
              <div className="skills-detail__guide">
                {selectedInstalledPresentation.whenToUse ? (
                  <div className="skills-detail__guide-block">
                    <div className="skills-detail__guide-label">
                      <Icon glyph={Sparkles} size="2xs" />
                      <span>{t('detail.whenToUseLabel')}</span>
                    </div>
                    <p className="skills-detail__guide-text">{selectedInstalledPresentation.whenToUse}</p>
                  </div>
                ) : null}

                <div className="skills-detail__guide-block">
                  <div className="skills-detail__guide-label">
                    <Icon glyph={MessageSquarePlus} size="2xs" />
                    <span>{t('detail.trySectionLabel')}</span>
                  </div>
                  {selectedInstalledPresentation.examplePrompts.length > 0 ? (
                    <div className="skills-detail__examples">
                      {selectedInstalledPresentation.examplePrompts.map((promptText) => (
                        <button
                          key={promptText}
                          type="button"
                          className="skills-detail__example-chip"
                          disabled={tryingSkill || installed.globallyDisabledSkillKeys.has(selectedInstalledSkill.key)}
                          onClick={() => void handleTrySkillInChat(selectedInstalledSkill.name, promptText)}
                        >
                          <span>“{promptText}”</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <div className="skills-detail__try-row">
                    <Button
                      size="sm"
                      variant="primary"
                      leadingIcon={<Icon glyph={MessageSquarePlus} size="sm" />}
                      loading={tryingSkill}
                      disabled={installed.globallyDisabledSkillKeys.has(selectedInstalledSkill.key)}
                      onClick={() => void handleTrySkillInChat(
                        selectedInstalledSkill.name,
                        selectedInstalledPresentation.examplePrompts[0],
                      )}
                      data-testid="skills-detail-try-btn"
                    >
                      {t('detail.tryInChat')}
                    </Button>
                    {isZhLocale && selectedInstalledPresentation.needsLocalization && !skillLocalization.translating ? (
                      <Button
                        size="sm"
                        variant="outline"
                        leadingIcon={<Icon glyph={Languages} size="sm" />}
                        onClick={() => void skillLocalization.localizeSkills([selectedInstalledSkill], currentLanguage)}
                      >
                        {t('localize.singleAction')}
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}

            <dl className="skills-detail__fields" data-openbitfun-scene="skills" data-openbitfun-part="detailMetadata">
              {selectedInstalledSkill ? (
                <>
                  {installed.canToggleSkill(selectedInstalledSkill) && (
                    <div className="skills-detail__field" data-openbitfun-scene="skills" data-openbitfun-part="detailStatus">
                      <dt>{t('list.columns.status')}</dt>
                      <dd className="skills-detail__availability">
                        <Switch
                          checked={!installed.globallyDisabledSkillKeys.has(selectedInstalledSkill.key)}
                          disabled={installed.savingGlobalSkillKey !== null}
                          aria-busy={installed.savingGlobalSkillKey === selectedInstalledSkill.key}
                          aria-label={t('list.item.globalToggleLabel', { name: selectedInstalledSkill.name })}
                          onChange={(event) => {
                            void installed.handleGlobalSkillToggle(selectedInstalledSkill, event.target.checked);
                          }}
                        />
                        <span>{t(installed.globallyDisabledSkillKeys.has(selectedInstalledSkill.key) ? 'list.item.globalDisabled' : 'list.item.globalEnabled')}</span>
                      </dd>
                    </div>
                  )}
                  <details className="skills-detail__technical" open={selectedInstalledSkill.isShadowed || undefined}>
                    <summary>{t('detail.technicalInfo')}</summary>
                    <div className="skills-detail__technical-body">
                      <div className="skills-detail__field">
                        <dt>{t('list.columns.source')}</dt>
                        <dd>
                          {(() => {
                            const primarySource = getSkillSourceLabel(selectedInstalledSkill, t('list.item.unknownSource'));
                            const otherSources = installed.duplicateSourcesByKey.get(selectedInstalledSkill.key);
                            if (!otherSources?.length) return primarySource;
                            return t('list.item.sourceWithDuplicates', {
                              source: primarySource,
                              others: otherSources.join(', '),
                            });
                          })()}
                        </dd>
                      </div>
                      {selectedInstalledSkill.isShadowed && (
                        <div className="skills-detail__field">
                          <dt>{t('list.item.shadowedLabel')}</dt>
                          <dd>
                            {t('list.item.shadowedDetail', {
                              source: coverageSourceBySkillKey.get(selectedInstalledSkill.key)
                                ?? t('list.item.unknownSource'),
                            })}
                          </dd>
                        </div>
                      )}
                      <div className="skills-detail__field" data-testid="skill-detail-capabilities-section">
                        <dt>{t('list.item.pathLabel')}</dt>
                        <dd className="skills-detail__location">
                          <Tooltip content={selectedInstalledSkill.path} trigger="hover-focus" interactive>
                            <span className="skills-detail__path" tabIndex={0}>
                              {selectedSkillPathSegments.map((segment, index) => (
                                <React.Fragment key={`${index}-${segment}`}>
                                  {segment}<wbr />
                                </React.Fragment>
                              ))}
                            </span>
                          </Tooltip>
                          <Tooltip content={tCommon('file.copyPath')} trigger="hover-focus">
                            <IconButton
                              variant="quiet"
                              size="sm"
                              icon={<Icon glyph={Copy} size="sm" />}
                              aria-label={tCommon('file.copyPath')}
                              onClick={() => void handleCopySkillPath(selectedInstalledSkill.path)}
                              data-testid="skills-detail-copy-path-btn"
                            />
                          </Tooltip>
                          {canRevealSkillPath ? (
                            <Tooltip content={t('list.item.openPathInExplorer')} trigger="hover-focus">
                              <IconButton
                                variant="quiet"
                                size="sm"
                                icon={<Icon glyph={FolderOpen} size="sm" />}
                                aria-label={t('list.item.openPathInExplorer')}
                                onClick={() => void handleRevealSkillPath(selectedInstalledSkill.path)}
                                data-testid="skills-detail-path-btn"
                              />
                            </Tooltip>
                          ) : null}
                        </dd>
                      </div>
                    </div>
                  </details>
                </>
              ) : null}
              {selectedMarketSkill?.source ? (
                <div className="skills-detail__field" data-testid="skill-detail-capabilities-section">
                  <dt>{t('list.columns.source')}</dt>
                  <dd>{selectedMarketSkill.marketName ? `${selectedMarketSkill.marketName} · ${selectedMarketSkill.source}` : selectedMarketSkill.source}</dd>
                </div>
              ) : null}
              {selectedMarketSkill ? (
                <div className="skills-detail__field">
                  <dt>{t('market.detail.installsLabel')}</dt>
                  <dd>{formatNumber(selectedMarketSkill.installs ?? 0)}</dd>
                </div>
              ) : null}
              {selectedMarketSkill?.url ? (
                <div className="skills-detail__field">
                  <dt>{t('market.detail.linkLabel')}</dt>
                  <dd>
                    <a
                      href={selectedMarketSkill.url}
                      target="_blank"
                      rel="noreferrer"
                      className="skills-detail__link"
                      data-testid="skills-detail-external-link"
                    >
                      {selectedMarketSkill.url}
                    </a>
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>
        </DialogBody>
        {selectedInstalledSkill && canDeleteSkill(selectedInstalledSkill) ? (
          <DialogFooter separator>
            <Button
              variant="text"
              tone="danger"
              size="sm"
              onClick={event => {
                setDeleteAnchor(captureConfirmationAnchor(event.currentTarget));
                setDeleteTarget(selectedInstalledSkill);
              }}
              leadingIcon={<Icon name="delete" size="sm" />}
            >
              {t('deleteModal.delete')}
            </Button>
          </DialogFooter>
        ) : selectedMarketSkill && !isSelectedMarketSkillInstalled ? (
          <DialogFooter separator>
            <div className="skills-detail__actions">
              {!market.isRemoteWorkspace && (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void market.handleDownload(selectedMarketSkill, 'project')}
                  disabled={market.downloadingPackage === selectedMarketSkill.installId || !market.hasWorkspace}
                >
                  {t('market.item.downloadProject')}
                </Button>
              )}
              <Button
                variant={market.isRemoteWorkspace ? 'primary' : 'outline'}
                size="sm"
                onClick={() => void market.handleDownload(selectedMarketSkill, 'user')}
                disabled={market.downloadingPackage === selectedMarketSkill.installId}
              >
                {t('market.item.downloadUser')}
              </Button>
            </div>
          </DialogFooter>
        ) : null}
      </Dialog>

      <AddSkillDialog
        open={desktopConfigAvailable && isAddFormOpen}
        onOpenChange={setAddFormOpen}
        installed={installed}
        onAdded={market.refresh}
      />

      <ConfirmDialog
        anchor={deleteAnchor}
        open={desktopConfigAvailable && Boolean(deleteTarget)}
        onOpenChange={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!desktopConfigAvailable || !deleteTarget || !canDeleteSkill(deleteTarget)) {
            setDeleteTarget(null);
            return;
          }
          const deleted = await installed.handleDelete(deleteTarget);
          if (deleted) {
            setDeleteTarget(null);
            setSelectedDetail(null);
          }
        }}
        title={t('deleteModal.title')}
        message={t('deleteModal.message', { name: deleteTarget?.name ?? '' })}
        type="warning"
        confirmDanger
        confirmText={t('deleteModal.delete')}
        cancelText={t('deleteModal.cancel')}
      />
    </div>
  );
};

export default SkillsScene;
