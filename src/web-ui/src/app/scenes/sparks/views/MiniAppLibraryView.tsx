import {
  captureConfirmationAnchor,
  createOverlayPortal,
  subscribeOverlayInteraction,
  ConfirmDialog,
  Menu,
  MenuItem,
} from '@openbitfun/ui';
import { openDesktopDialog } from '@/infrastructure/desktop-host';
import {
  ArrowUpDown,
  ChevronDown,
  Download,
  FolderPlus,
  LayoutGrid,
  List,
  PackageCheck,
  Plus,
  Search,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import {
  GalleryEmpty,
  GalleryLayout,
  GallerySkeleton,
} from '@/app/components/GalleryLayout';
import { useGallerySceneAutoRefresh } from '@/app/hooks/useGallerySceneAutoRefresh';
import { useSceneManager } from '@/app/hooks/useSceneManager';
import type { SparkMeta, SparkPermissions } from '@/infrastructure/api/service-api/SparkAPI';
import { sparkAPI } from '@/infrastructure/api/service-api/SparkAPI';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useNotification } from '@/shared/notification-system';
import { isRemoteWorkspace } from '@/shared/types';
import { isImeOwnedKeyboardEvent } from '@/shared/utils/ime';
import { createLogger } from '@/shared/utils/logger';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import {
  sparkRuntimeApi,
  type SparkBundleInspectResponse,
} from '@/features/sparks-runtime/sparkRuntimeApi';
import { MiniAppInstalledDetailPage } from '../components/MiniAppDetailModal';
import { MiniAppDetailBackButton } from '../components/MiniAppDetailPage';
import MiniAppInstalledCard, { type MiniAppLibraryStatus } from '../components/MiniAppInstalledCard';
import { SparkBundleImportDialog } from '../components/SparkBundleImportDialog';
import { SparkIconPickerDialog } from '../components/SparkIconPickerDialog';
import { MiniAppLaunchActions } from '../components/MiniAppLaunchActions';
import { SparkPinnedDock } from '../components/SparkPinnedDock';
import { SparkRecentStrip } from '../components/SparkRecentStrip';
import { useMiniAppActivity } from '../hooks/useMiniAppActivity';
import { useMiniAppCreation } from '../hooks/useMiniAppCreation';
import { useMiniAppIconChange } from '../hooks/useMiniAppIconChange';
import { useMiniAppLaunch } from '../hooks/useMiniAppLaunch';
import { useMiniAppRename } from '../hooks/useMiniAppRename';
import { getMiniAppSceneId, stopMiniAppActivity } from '../miniAppActivity';
import { useMiniAppNavigationStore } from '../miniAppNavigationStore';
import { useMiniAppStore } from '../miniAppStore';
import { useSparkSurfaceStore } from '../sparkSurfaceStore';
import { closeSparkPipWindow } from '../sparkPipClient';
import { openSparkInTile } from '../sparkSurfaceLauncher';
import {
  useSparkLibraryPrefsStore,
  type SparkSortMode,
} from '../sparkLibraryPrefsStore';
import {
  normalizeSparkCategory,
  SPARK_CATEGORIES,
  type SparkCategory,
} from '../utils/miniAppIcons';
import { pickDefaultMiniAppName, pickLocalizedString, pickLocalizedTags } from '../utils/pickLocalizedString';
import './MiniAppLibraryView.scss';

const log = createLogger('MiniAppLibraryView');
type MiniAppCategory = SparkCategory;
type Translate = (key: string, params?: Record<string, unknown>) => string;
const EMPTY_OPENED: Record<string, number> = {};
const MAX_CONTINUE_APPS = 4;

interface MiniAppLibraryViewProps {
  initialDetailApp?: SparkMeta;
  onDetailBack?: () => void;
  detailBackLabel?: string;
}

const MiniAppLibraryContent: React.FC<MiniAppLibraryViewProps> = ({
  initialDetailApp, onDetailBack, detailBackLabel,
}) => {
  const [surfaceScope] = useState(getActiveSurfaceScope);
  const canImportSparkBundle = isDesktopRuntime() && surfaceScope.surfaceId === LOCAL_SURFACE_ID;
  const catalogApps = useMiniAppStore((state) => state.apps);
  const apps = useMemo(() => catalogApps.map(normalizeLibraryApp), [catalogApps]);
  const catalogSurfaceId = useMiniAppStore((state) => state.catalogSurfaceId);
  const loading = useMiniAppStore((state) => state.loading);
  const customizingAppIds = useMiniAppStore((state) => state.customizingAppIds);
  const setApps = useMiniAppStore((state) => state.setApps);
  const upsertApp = useMiniAppStore((state) => state.upsertApp);
  const setLoading = useMiniAppStore((state) => state.setLoading);
  const setRunningWorkerIds = useMiniAppStore((state) => state.setRunningWorkerIds);
  const markWorkerStopped = useMiniAppStore((state) => state.markWorkerStopped);
  const pinnedIds = useMiniAppNavigationStore((state) => state.pinnedAppIdsBySurface[surfaceScope.surfaceId]);
  const lastOpenedMap = useSparkLibraryPrefsStore(
    (state) => state.lastOpenedAtBySurface[surfaceScope.surfaceId] ?? EMPTY_OPENED,
  );
  const sortBy = useSparkLibraryPrefsStore((state) => state.sortBy);
  const viewMode = useSparkLibraryPrefsStore((state) => state.viewMode);
  const recentCollapsed = useSparkLibraryPrefsStore((state) => state.recentCollapsed);
  const setSortBy = useSparkLibraryPrefsStore((state) => state.setSortBy);
  const setViewMode = useSparkLibraryPrefsStore((state) => state.setViewMode);
  const setRecentCollapsed = useSparkLibraryPrefsStore((state) => state.setRecentCollapsed);

  const { workspace, workspacePath } = useCurrentWorkspace();
  const notification = useNotification();
  const { closeScene, openTabs } = useSceneManager();
  const { t, currentLanguage } = useI18n('scenes/spark');
  const miniAppActivities = useMiniAppActivity();
  const launch = useMiniAppLaunch();

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<MiniAppCategory>('all');
  const [deleteAnchor, setDeleteAnchor] = useState<ReturnType<typeof captureConfirmationAnchor>>(undefined);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [selectedEntry, setSelectedApp] = useState<SparkMeta | null>(initialDetailApp ?? null);
  const selectedApp = useMemo(() => selectedEntry && normalizeLibraryApp(selectedEntry), [selectedEntry]);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [importInspection, setImportInspection] = useState<SparkBundleInspectResponse | null>(null);
  const [importingBundle, setImportingBundle] = useState(false);
  const [iconPickerApp, setIconPickerApp] = useState<SparkMeta | null>(null);
  const { creating, createMiniApp } = useMiniAppCreation();
  const syncSelectedApp = useCallback((updated: SparkMeta) => {
    setSelectedApp((current) => (current?.id === updated.id ? updated : current));
  }, []);
  const { renameApp } = useMiniAppRename(syncSelectedApp);
  const { changeIcon, updatingIds: iconUpdatingIds } = useMiniAppIconChange(syncSelectedApp);

  const importTriggerRef = useRef<HTMLButtonElement>(null);
  const importMenuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const catalogContentRef = useRef<HTMLDivElement>(null);
  const catalogScrollTop = useRef(0);
  const catalogFocus = useRef<HTMLElement | null>(null);
  const showingDetail = Boolean(selectedApp);

  const rememberCatalogPosition = useCallback(() => {
    if (!catalogContentRef.current || catalogContentRef.current.hidden) return;
    catalogScrollTop.current = catalogContentRef.current.closest('.gallery-layout__body')?.scrollTop ?? 0;
    catalogFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, []);

  useLayoutEffect(() => {
    const scrollArea = catalogContentRef.current?.closest('.gallery-layout__body');
    if (scrollArea) scrollArea.scrollTop = showingDetail ? 0 : catalogScrollTop.current;
    if (!showingDetail && catalogFocus.current?.isConnected) {
      catalogFocus.current.focus({ preventScroll: true });
    }
  }, [showingDetail]);

  useEffect(() => {
    if (showingDetail) return;
    const handleSlashShortcut = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || isImeOwnedKeyboardEvent(event)) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (!catalogContentRef.current || catalogContentRef.current.offsetParent === null) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', handleSlashShortcut);
    return () => window.removeEventListener('keydown', handleSlashShortcut);
  }, [showingDetail]);

  const closeDetail = () => {
    setSelectedApp(null);
    onDetailBack?.();
  };

  const openInstalledDetail = (app: SparkMeta) => {
    rememberCatalogPosition();
    setSelectedApp(app);
  };

  const importMenuLayout = useAnchoredPopoverPosition({
    open: importMenuOpen,
    anchorRef: importTriggerRef,
    popoverRef: importMenuRef,
    preferredPlacement: 'bottom',
    alignment: 'end',
    gap: 6,
    layoutRevision: currentLanguage,
  });

  const closeImportMenu = useCallback(() => setImportMenuOpen(false), []);

  useEffect(() => {
    if (!importMenuOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target
        && (importTriggerRef.current?.contains(target) || importMenuRef.current?.contains(target))
      ) {
        return;
      }
      closeImportMenu();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeOwnedKeyboardEvent(event)) return;
      closeImportMenu();
      requestAnimationFrame(() => importTriggerRef.current?.focus());
    };

    const removeOverlayMousedown0 = subscribeOverlayInteraction(importMenuRef, 'mousedown', handlePointerDown);
    const removeOverlayKeydown1 = subscribeOverlayInteraction(importMenuRef, 'keydown', handleEscape);
    return () => {
      removeOverlayMousedown0?.();
      removeOverlayKeydown1?.();
    };
  }, [closeImportMenu, importMenuOpen]);

  const openTabIds = useMemo(() => new Set(openTabs.map((tab) => tab.id)), [openTabs]);
  const activityById = useMemo(
    () => new Map(miniAppActivities.map((activity) => [activity.app.id, activity])),
    [miniAppActivities],
  );
  const activeIdSet = useMemo(() => new Set(activityById.keys()), [activityById]);
  const customizingIdSet = useMemo(() => new Set(customizingAppIds), [customizingAppIds]);

  const handleOpenApp = (appId: string, kind: 'tab' | 'window' = 'tab', trigger?: HTMLElement) => {
    const icon = useMiniAppStore.getState().apps.find((app) => app.id === appId)?.icon
      ?? (selectedApp?.id === appId ? selectedApp.icon : undefined);
    void launch.openApp(appId, kind, icon, captureConfirmationAnchor(trigger));
  };

  const renderLaunchActions = (appId: string, disabled = false, presentation: 'buttons' | 'menu' = 'buttons') => (
    <MiniAppLaunchActions
      presentation={presentation}
      disabled={disabled}
      busy={launch.busyAppIds.includes(appId)}
      windowSupported={false}
      onOpenTab={(trigger) => handleOpenApp(appId, 'tab', trigger)}
      onOpenTile={() => openSparkInTile(appId)}
      onOpenWindow={(trigger) => handleOpenApp(appId, 'tab', trigger)}
    />
  );

  const refetchMiniAppLibrary = useCallback(async () => {
    if (!surfaceScope.isCurrent()) return;
    try {
      const [refreshed, running] = await Promise.all([
        sparkAPI.listMiniApps(),
        sparkAPI.workerListRunning(),
      ]);
      if (!surfaceScope.isCurrent()) return;
      setApps(refreshed);
      setRunningWorkerIds(running);
    } catch (error) {
      log.error('Failed to refresh Spark library', error);
    }
  }, [setApps, setRunningWorkerIds, surfaceScope]);

  useEffect(() => {
    if (catalogSurfaceId === surfaceScope.surfaceId || useMiniAppStore.getState().loading) return;
    let cancelled = false;
    setLoading(true);
    void Promise.all([
      sparkAPI.listMiniApps(),
      sparkAPI.workerListRunning(),
    ])
      .then(([refreshed, running]) => {
        if (cancelled || !surfaceScope.isCurrent()) return;
        setApps(refreshed);
        setRunningWorkerIds(running);
      })
      .catch((error) => {
        if (!cancelled) log.error('Failed to load Spark library on mount', error);
      })
      .finally(() => {
        if (!cancelled && surfaceScope.isCurrent()) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [catalogSurfaceId, setApps, setLoading, setRunningWorkerIds, surfaceScope]);

  useGallerySceneAutoRefresh({
    sceneId: 'sparks',
    refetch: refetchMiniAppLibrary,
  });

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { all: apps.length };
    for (const app of apps) {
      const key = normalizeSparkCategory(app.category);
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }, [apps]);

  const visibleCategoryPills = useMemo(
    () => SPARK_CATEGORIES.filter(
      (value) => value === 'all' || value === category || (categoryCounts[value] ?? 0) > 0,
    ),
    [category, categoryCounts],
  );

  const filteredApps = useMemo(
    () => apps
      .filter((app) => category === 'all' || normalizeSparkCategory(app.category) === category)
      .filter((app) => matchesQuery(app, query, currentLanguage)),
    [apps, category, currentLanguage, query],
  );

  const sortedApps = useMemo(
    () => sortApps(filteredApps, sortBy, lastOpenedMap, currentLanguage),
    [filteredApps, sortBy, lastOpenedMap, currentLanguage],
  );

  const pinnedApps = useMemo(() => {
    if (!pinnedIds?.length) return [];
    const byId = new Map(apps.map((app) => [app.id, app]));
    return pinnedIds
      .map((id) => byId.get(id))
      .filter((app) => app !== undefined);
  }, [apps, pinnedIds]);

  const continueApps = useMemo(() => {
    const running = apps.filter((app) => activeIdSet.has(app.id));
    const recent = apps
      .filter((app) => !activeIdSet.has(app.id) && (lastOpenedMap[app.id] ?? 0) > 0)
      .sort((a, b) => (lastOpenedMap[b.id] ?? 0) - (lastOpenedMap[a.id] ?? 0));
    return [...running, ...recent].slice(0, MAX_CONTINUE_APPS);
  }, [activeIdSet, apps, lastOpenedMap]);

  const runningCount = useMemo(
    () => apps.filter((app) => activeIdSet.has(app.id)).length,
    [activeIdSet, apps],
  );

  const isFiltered = Boolean(query.trim()) || category !== 'all';

  const handleStopRunning = useCallback(async (appId: string) => {
    const activity = activityById.get(appId);
    if (!activity) return;

    try {
      await stopMiniAppActivity(activity, {
        stopWorker: (id) => sparkAPI.workerStop(id),
        markWorkerStopped,
        closeScene,
      });
    } catch (error) {
      log.warn('Failed to stop Spark worker', { appId, error });
      notification.error(t('stopFailed', {
        name: pickLocalizedString(normalizeLibraryApp(activity.app), currentLanguage, 'name'),
        error: String(error),
      }));
    }
  }, [activityById, closeScene, currentLanguage, markWorkerStopped, notification, t]);

  const handleDeleteConfirm = async () => {
    if (!pendingDeleteId) return;
    const appId = pendingDeleteId;
    setPendingDeleteId(null);
    try {
      await sparkAPI.deleteMiniApp(appId);
      if (!surfaceScope.isCurrent()) return;
      useMiniAppNavigationStore.getState().setPinned(surfaceScope.surfaceId, appId, false);
      if (selectedApp?.id === appId) closeDetail();
      setApps(useMiniAppStore.getState().apps.filter((app) => app.id !== appId));
      markWorkerStopped(appId);
      const surfaceStore = useSparkSurfaceStore.getState();
      const shouldClosePip = surfaceStore.pip?.appId === appId;
      surfaceStore.clearAppSurfaces(appId);
      if (shouldClosePip) void closeSparkPipWindow().catch(() => {});
      const tabId = getMiniAppSceneId(appId);
      if (openTabIds.has(tabId)) closeScene(tabId);
    } catch (error) {
      log.error('Delete failed', error);
      notification.error(t('library.deleteFailed', { error: String(error) }));
    }
  };

  const handleAddFromFolder = async () => {
    try {
      const selected = await openDesktopDialog({
        directory: true,
        multiple: false,
        title: t('selectFolderTitle'),
      });
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (!path) return;

      setLoading(true);
      const app = await sparkAPI.importFromPath(path, workspacePath || undefined);
      upsertApp(app);
      handleOpenApp(app.id);
    } catch (error) {
      log.error('Import from folder failed', error);
      notification.error(t('library.importFailed', { error: String(error) }));
    } finally {
      setLoading(false);
    }
  };

  const handleInspectSparkBundle = async () => {
    if (!canImportSparkBundle || importingBundle) return;
    try {
      const selected = await openDesktopDialog({
        multiple: false,
        title: t('bundleImport.selectTitle'),
        filters: [{ name: t('bundleImport.fileFilter'), extensions: ['spark'] }],
      });
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (!path) return;

      const inspection = await sparkRuntimeApi.inspectBundle(path);
      if (!surfaceScope.isCurrent()) return;
      setImportInspection(inspection);
    } catch (error) {
      log.error('Inspect Spark bundle failed', error);
      notification.error(t('bundleImport.inspectFailed', { error: String(error) }));
    }
  };

  const handleConfirmSparkBundleImport = async () => {
    if (!canImportSparkBundle || !importInspection) return;
    const { reviewId, review } = importInspection;
    setImportingBundle(true);
    try {
      const result = await sparkRuntimeApi.importBundle(
        reviewId,
        review.permissions.map((permission) => permission.permission),
      );
      setImportInspection(null);
      if (!surfaceScope.isCurrent()) return;
      notification.success(t('bundleImport.imported', {
        name: review.manifest.name,
        path: result.installPath,
      }));
      await refetchMiniAppLibrary();
      if (!surfaceScope.isCurrent()) return;
      const imported = useMiniAppStore.getState().apps.find((app) => app.id === result.sparkId);
      if (imported) setSelectedApp(imported);
    } catch (error) {
      setImportInspection(null);
      log.error('Import Spark bundle failed', error);
      notification.error(t('bundleImport.importFailed', { error: String(error) }));
    } finally {
      setImportingBundle(false);
    }
  };

  const handleCreate = useCallback(() => {
    closeImportMenu();
    return createMiniApp();
  }, [closeImportMenu, createMiniApp]);

  const pendingDeleteApp = pendingDeleteId ? apps.find((app) => app.id === pendingDeleteId) : undefined;
  const pendingDeleteName = pendingDeleteApp
    ? pickLocalizedString(pendingDeleteApp, currentLanguage, 'name')
    : pendingDeleteId ?? '';

  const renderLibrary = (entries: SparkMeta[]) => {
    const initialLoading = loading && entries.length === 0;
    if (initialLoading) {
      return (
        <GallerySkeleton
          count={6}
          className="miniapp-gallery__list miniapp-gallery__list--installed"
        />
      );
    }

    if (entries.length === 0) {
      return (
        <GalleryEmpty
          icon={{ glyph: PackageCheck }}
          message={query || category !== 'all' ? t('empty.noMatch') : t('library.empty')}
        />
      );
    }

    return (
      <div
        className={`miniapp-gallery__list miniapp-gallery__list--installed${viewMode === 'list' ? ' miniapp-gallery__list--list' : ''}`}
        role="list"
        aria-busy={loading || undefined}
      >
        {entries.map((app) => {
          const workspaceUnsupported = Boolean(
            workspace && isRemoteWorkspace(workspace) && requiresWorkspace(app.permissions),
          );
          const isRunning = activeIdSet.has(app.id);
          return (
            <MiniAppInstalledCard
              key={app.id}
              itemKey={app.id}
              app={app}
              viewMode={viewMode}
              lastOpenedAt={lastOpenedMap[app.id]}
              isRunning={isRunning}
              statuses={libraryStatuses(app, activeIdSet, customizingIdSet, workspaceUnsupported, t)}
              onOpenDetails={() => openInstalledDetail(app)}
              onLaunch={(trigger) => handleOpenApp(app.id, 'tab', trigger)}
              onLaunchWindow={(trigger) => handleOpenApp(app.id, 'window', trigger)}
              onRename={async (nextName) => { await renameApp(app.id, nextName); }}
              onChangeIcon={() => setIconPickerApp(app)}
              onDelete={(trigger) => {
                setDeleteAnchor(captureConfirmationAnchor(trigger));
                setPendingDeleteId(app.id);
              }}
              systemAppSupported={false}
              busy={launch.busyAppIds.includes(app.id)}
              launchDisabled={workspaceUnsupported}
              launchDisabledReason={workspaceUnsupported ? t('library.remoteUnsupported') : undefined}
            />
          );
        })}
      </div>
    );
  };

  return (
    <GalleryLayout
      data-openbitfun-component="miniapp-gallery-view"
      data-openbitfun-part="root"
      className="miniapp-gallery-pane miniapp-gallery spark-home"
      header={showingDetail ? (
        <nav className="miniapp-gallery-pane__detail-toolbar" aria-label={t('detail.navigation')}>
          <MiniAppDetailBackButton onBack={closeDetail} label={detailBackLabel} />
        </nav>
      ) : undefined}
    >
      <div ref={catalogContentRef} hidden={showingDetail} className="spark-home__frame">
        <header className="spark-home__hero">
          <div className="spark-home__brand">
            <div className="spark-home__wordmark">
              <span className="spark-home__hairline spark-home__hairline--left" aria-hidden="true" />
              <h1 className="spark-home__title">{t('title')}</h1>
              <span className="spark-home__hairline spark-home__hairline--right" aria-hidden="true" />
            </div>
            <div className="spark-home__meta-row">
              <span className="spark-home__count-badge">{t('count', { count: apps.length })}</span>
              {runningCount > 0 ? (
                <span className="spark-home__running-stat">
                  <span className="spark-home__running-dot" aria-hidden="true" />
                  <span>{t('library.runningCount', { count: runningCount })}</span>
                </span>
              ) : null}
            </div>
          </div>

          <div className="spark-home__header-actions">
            <div className="spark-home__search-box">
              <Search size={14} strokeWidth={1.9} className="spark-home__search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="search"
                className="spark-home__search-input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onInput={(event) => setQuery((event.target as HTMLInputElement).value)}
                placeholder={t('searchPlaceholder')}
                aria-label={t('searchPlaceholder')}
              />
              {query ? (
                <button
                  type="button"
                  className="spark-home__search-clear"
                  onClick={() => {
                    setQuery('');
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                >
                  <X size={12} aria-hidden="true" />
                </button>
              ) : (
                <span className="spark-home__kbd-hint" aria-hidden="true">/</span>
              )}
            </div>

            <span className="miniapp-gallery__import-anchor">
              <button
                ref={importTriggerRef}
                type="button"
                className="spark-home__btn"
                onClick={() => setImportMenuOpen((current) => !current)}
                disabled={loading}
                title={t('importAction')}
                aria-label={t('importAction')}
                aria-haspopup="menu"
                aria-expanded={importMenuOpen}
                data-testid="miniapp-import-action"
              >
                <Download size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{t('library.importShort')}</span>
                <ChevronDown size={13} strokeWidth={2} className="spark-home__btn-chevron" aria-hidden="true" />
              </button>
              {importMenuOpen ? createOverlayPortal(
                <Menu
                  ref={importMenuRef}
                  className="miniapp-gallery__import-menu"
                  aria-label={t('importMenuLabel')}
                  data-testid="miniapp-import-menu"
                  style={{
                    top: `${importMenuLayout?.top ?? 0}px`,
                    left: `${importMenuLayout?.left ?? 0}px`,
                    visibility: importMenuLayout ? 'visible' : 'hidden',
                  }}
                >
                  {canImportSparkBundle && (
                    <MenuItem
                      leading={<PackageCheck size={15} aria-hidden="true" />}
                      onClick={() => {
                        closeImportMenu();
                        void handleInspectSparkBundle();
                      }}
                      data-testid="miniapp-import-spark-action"
                    >
                      {t('bundleImport.menuLabel')}
                    </MenuItem>
                  )}
                  <MenuItem
                    leading={<FolderPlus size={15} aria-hidden="true" />}
                    onClick={() => {
                      closeImportMenu();
                      void handleAddFromFolder();
                    }}
                    data-testid="miniapp-import-folder-action"
                  >
                    {t('importFromFolder')}
                  </MenuItem>
                </Menu>,
                getAppearanceOverlayHost(),
              ) : null}
            </span>

            <button
              type="button"
              className="spark-home__btn spark-home__btn--primary"
              onClick={() => void handleCreate()}
              disabled={creating}
              title={t('creationMode.action')}
              aria-label={t('creationMode.action')}
              data-testid="miniapp-create-action"
            >
              <Plus size={15} strokeWidth={2.2} aria-hidden="true" />
              <span>{t('library.createShort')}</span>
            </button>
          </div>
        </header>

        <div
          data-openbitfun-component="miniapp-gallery-view"
          data-openbitfun-part="content"
          className="spark-home__content"
        >
          <section
            className="spark-home__toolbar"
            aria-label={t('allApps')}
            data-openbitfun-reading-surface="before"
            data-openbitfun-component="miniapp-gallery-view"
            data-openbitfun-part="tools"
          >
            <div
              className="spark-home__category-pills"
              role="group"
              aria-label={t('library.catalog')}
              data-openbitfun-component="miniapp-gallery-view"
              data-openbitfun-part="categoryFilters"
            >
              {visibleCategoryPills.map((value) => {
                const active = category === value;
                return (
                  <button
                    key={value}
                    type="button"
                    className={`spark-home__pill${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => setCategory(value)}
                  >
                    <span>{categoryLabel(value, t)}</span>
                    <span className="spark-home__pill-count">{categoryCounts[value] ?? 0}</span>
                  </button>
                );
              })}
            </div>

            <div className="spark-home__view-controls">
              <label className="spark-home__sort-wrap">
                <ArrowUpDown size={12} strokeWidth={2} className="spark-home__sort-icon" aria-hidden="true" />
                <select
                  className="spark-home__sort-select"
                  value={sortBy}
                  aria-label={t('library.sortLabel')}
                  onChange={(event) => setSortBy(event.target.value as SparkSortMode)}
                >
                  <option value="recent">{t('library.sortRecent')}</option>
                  <option value="name">{t('library.sortName')}</option>
                  <option value="installed">{t('library.sortInstalled')}</option>
                </select>
              </label>

              <div className="spark-home__view-switch" role="group" aria-label={`${t('library.viewGrid')} / ${t('library.viewList')}`}>
                <button
                  type="button"
                  className={`spark-home__view-btn${viewMode === 'grid' ? ' is-active' : ''}`}
                  aria-label={t('library.viewGrid')}
                  aria-pressed={viewMode === 'grid'}
                  title={t('library.viewGrid')}
                  onClick={() => setViewMode('grid')}
                >
                  <LayoutGrid size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={`spark-home__view-btn${viewMode === 'list' ? ' is-active' : ''}`}
                  aria-label={t('library.viewList')}
                  aria-pressed={viewMode === 'list'}
                  title={t('library.viewList')}
                  onClick={() => setViewMode('list')}
                >
                  <List size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          </section>

          {!isFiltered && apps.length > 0 && (
            <SparkPinnedDock
              apps={pinnedApps}
              activeIdSet={activeIdSet}
              busyAppIds={launch.busyAppIds}
              onLaunch={(appId, trigger) => handleOpenApp(appId, 'tab', trigger)}
              onUnpin={(appId) => useMiniAppNavigationStore.getState().setPinned(surfaceScope.surfaceId, appId, false)}
              onReorder={(fromId, toId) => useMiniAppNavigationStore.getState().reorderPinned(surfaceScope.surfaceId, fromId, toId)}
            />
          )}

          {!isFiltered && continueApps.length > 0 && (
            <SparkRecentStrip
              apps={continueApps}
              activeIdSet={activeIdSet}
              lastOpenedMap={lastOpenedMap}
              busyAppIds={launch.busyAppIds}
              collapsed={recentCollapsed}
              onToggleCollapse={() => setRecentCollapsed(!recentCollapsed)}
              onLaunch={(appId, trigger) => handleOpenApp(appId, 'tab', trigger)}
              onStop={handleStopRunning}
            />
          )}

          <section className="spark-home__section" aria-label={t('allApps')}>
            <div className="spark-home__section-head">
              <h2 className="spark-home__section-title">{t('allApps')}</h2>
              {sortedApps.length > 0 ? (
                <span className="spark-home__section-hint">
                  {t('count', { count: sortedApps.length })}
                </span>
              ) : null}
            </div>
            {renderLibrary(sortedApps)}
          </section>
        </div>
      </div>

      <MiniAppInstalledDetailPage
        app={selectedApp}
        isActive={selectedApp ? activeIdSet.has(selectedApp.id) : false}
        isCustomizing={selectedApp ? customizingIdSet.has(selectedApp.id) : false}
        onClose={closeDetail}
        onOpen={(id, trigger) => handleOpenApp(id, 'tab', trigger)}
        launchActions={selectedApp ? renderLaunchActions(selectedApp.id, Boolean(workspace && isRemoteWorkspace(workspace) && requiresWorkspace(selectedApp.permissions)), 'menu') : undefined}
        onDelete={(id, trigger) => {
          setDeleteAnchor(captureConfirmationAnchor(trigger));
          setPendingDeleteId(id);
        }}
        onStop={handleStopRunning}
        onRename={(id, nextName) => { void renameApp(id, nextName); }}
        onChangeIcon={(app) => setIconPickerApp(app)}
      />

      <SparkIconPickerDialog
        app={iconPickerApp}
        saving={Boolean(iconPickerApp && iconUpdatingIds.includes(iconPickerApp.id))}
        onClose={() => setIconPickerApp(null)}
        onConfirm={async (appId, nextIcon) => {
          const updated = await changeIcon(appId, nextIcon);
          if (updated) setIconPickerApp(null);
        }}
      />

      <SparkBundleImportDialog
        inspection={importInspection}
        importing={importingBundle}
        onCancel={() => setImportInspection(null)}
        onConfirm={() => void handleConfirmSparkBundleImport()}
      />

      <ConfirmDialog
        open={pendingDeleteId !== null}
        anchor={deleteAnchor}
        title={t('confirmDelete.title', { name: pendingDeleteName })}
        message={t('confirmDelete.message')}
        confirmText={t('confirmDelete.confirm')}
        cancelText={t('confirmDelete.cancel')}
        onOpenChange={(open) => { if (!open) setPendingDeleteId(null); }}
        onConfirm={() => void handleDeleteConfirm()}
      />
    </GalleryLayout>
  );
};

function sortApps(
  entries: SparkMeta[],
  mode: SparkSortMode,
  lastOpenedMap: Record<string, number>,
  language: string,
): SparkMeta[] {
  const list = [...entries];
  if (mode === 'name') {
    list.sort((a, b) => pickLocalizedString(a, language, 'name').localeCompare(
      pickLocalizedString(b, language, 'name'),
      language,
    ));
    return list;
  }
  if (mode === 'installed') {
    list.sort((a, b) => (b.updated_at ?? b.created_at ?? 0) - (a.updated_at ?? a.created_at ?? 0));
    return list;
  }
  list.sort((a, b) => {
    const timeA = lastOpenedMap[a.id] ?? 0;
    const timeB = lastOpenedMap[b.id] ?? 0;
    if (timeA !== timeB) return timeB - timeA;
    return (b.updated_at ?? b.created_at ?? 0) - (a.updated_at ?? a.created_at ?? 0);
  });
  return list;
}

function libraryStatuses(
  app: SparkMeta,
  activeIdSet: Set<string>,
  customizingIdSet: Set<string>,
  workspaceUnsupported: boolean,
  t: Translate,
): MiniAppLibraryStatus[] {
  const statuses: MiniAppLibraryStatus[] = [];
  if (workspaceUnsupported) {
    statuses.push({ label: t('library.remoteUnsupported'), tone: 'warning' });
  }
  if (activeIdSet.has(app.id)) {
    statuses.push({ label: t('running'), tone: 'info' });
  } else if (customizingIdSet.has(app.id)) {
    statuses.push({ label: t('library.customizing'), tone: 'accent' });
  }
  return statuses;
}

function catalogText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function catalogTags(value: unknown): string[] {
  return Array.isArray(value) ? value.map(catalogText).filter(Boolean) : [];
}

// Present old/partial catalog rows without rewriting the store or the install.
// Cards, sorting and search must all resolve the same usable display text.
function normalizeLibraryApp(app: SparkMeta & { title?: unknown }) {
  const title = catalogText(app.title);
  const locales = app.i18n?.locales;
  return {
    ...app,
    title,
    name: catalogText(app.name) || title || catalogText(app.id),
    display_name: catalogText(app.display_name) || undefined,
    description: catalogText(app.description),
    category: catalogText(app.category),
    icon: catalogText(app.icon),
    tags: catalogTags(app.tags),
    i18n: locales && typeof locales === 'object' && !Array.isArray(locales)
      ? { locales: Object.fromEntries(Object.entries(locales).map(([locale, entry]) => [
          locale,
          {
            name: catalogText(entry?.name),
            description: catalogText(entry?.description),
            tags: catalogTags(entry?.tags),
          },
        ])) }
      : undefined,
  };
}

function matchesQuery(app: ReturnType<typeof normalizeLibraryApp>, query: string, language: string): boolean {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return true;
  return [
    app.name,
    app.title,
    app.display_name ?? '',
    pickDefaultMiniAppName(app, language),
    app.description,
    pickLocalizedString(app, language, 'description'),
    ...app.tags,
    ...pickLocalizedTags(app, language),
  ].some((value) => value.toLowerCase().includes(keyword));
}

function requiresWorkspace(permissions: SparkPermissions | undefined): boolean {
  if (!permissions) return false;
  return [
    ...(permissions.fs?.read ?? []),
    ...(permissions.fs?.write ?? []),
  ].includes('{workspace}');
}

function categoryLabel(category: string, t: Translate): string {
  switch (category) {
    case 'all': return t('categories.all');
    case 'developer': return t('categories.developer');
    case 'productivity': return t('categories.productivity');
    case 'data': return t('categories.data');
    case 'creative': return t('categories.creative');
    case 'education': return t('categories.education');
    case 'utilities': return t('categories.utilities');
    case 'entertainment': return t('categories.entertainment');
    default: return t('categories.other');
  }
}

export const MiniAppLibraryView: React.FC<MiniAppLibraryViewProps> = (props) => (
  <MiniAppLibraryContent {...props} />
);

export default MiniAppLibraryView;
