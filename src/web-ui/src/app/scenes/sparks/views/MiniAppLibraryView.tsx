import {
  captureConfirmationAnchor,
  createOverlayPortal,
  subscribeOverlayInteraction,
  ConfirmDialog,
  Menu,
  MenuItem,
} from '@openbitfun/ui';
import { open } from '@tauri-apps/plugin-dialog';
import {
  ChevronDown,
  Download,
  FolderPlus,
  PackageCheck,
  Pin,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  GalleryEmpty,
  GalleryLayout,
  GallerySkeleton,
} from '@/app/components/GalleryLayout';
import { useGallerySceneAutoRefresh } from '@/app/hooks/useGallerySceneAutoRefresh';
import { useSceneManager } from '@/app/hooks/useSceneManager';
import type { MiniAppMeta, MiniAppPermissions } from '@/infrastructure/api/service-api/MiniAppAPI';
import { miniAppAPI } from '@/infrastructure/api/service-api/MiniAppAPI';
import {
  hasLocalMiniAppPresentation,
  miniAppPresentationAPI,
} from '@/infrastructure/api/service-api/MiniAppPresentationAPI';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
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
import { MiniAppLaunchActions } from '../components/MiniAppLaunchActions';
import { MiniAppSystemAppActions } from '../components/MiniAppSystemAppActions';
import { useMiniAppActivity } from '../hooks/useMiniAppActivity';
import { useMiniAppCreation } from '../hooks/useMiniAppCreation';
import { useMiniAppLaunch } from '../hooks/useMiniAppLaunch';
import { useMiniAppSystemInstallation } from '../hooks/useMiniAppSystemInstallation';
import { getMiniAppSceneId, stopMiniAppActivity } from '../miniAppActivity';
import { useMiniAppNavigationStore } from '../miniAppNavigationStore';
import { useMiniAppPresentationStore } from '../miniAppPresentationStore';
import { useMiniAppStore } from '../miniAppStore';
import {
  normalizeSparkCategory,
  SPARK_CATEGORIES,
  type SparkCategory,
} from '../utils/miniAppIcons';
import { pickLocalizedString } from '../utils/pickLocalizedString';
import './MiniAppLibraryView.scss';

const log = createLogger('MiniAppLibraryView');
type MiniAppCategory = SparkCategory;
type Translate = (key: string, params?: Record<string, unknown>) => string;

interface MiniAppLibraryViewProps {
  initialDetailApp?: MiniAppMeta;
  onDetailBack?: () => void;
  detailBackLabel?: string;
}

const MiniAppLibraryContent: React.FC<MiniAppLibraryViewProps> = ({
  initialDetailApp, onDetailBack, detailBackLabel,
}) => {
  const [surfaceScope] = useState(getActiveSurfaceScope);
  const canImportSparkBundle = hasLocalMiniAppPresentation();
  const apps = useMiniAppStore((state) => state.apps);
  const catalogSurfaceId = useMiniAppStore((state) => state.catalogSurfaceId);
  const loading = useMiniAppStore((state) => state.loading);
  const customizingAppIds = useMiniAppStore((state) => state.customizingAppIds);
  const setApps = useMiniAppStore((state) => state.setApps);
  const upsertApp = useMiniAppStore((state) => state.upsertApp);
  const setLoading = useMiniAppStore((state) => state.setLoading);
  const setRunningWorkerIds = useMiniAppStore((state) => state.setRunningWorkerIds);
  const markWorkerStopped = useMiniAppStore((state) => state.markWorkerStopped);
  const pinnedIds = useMiniAppNavigationStore(state => state.pinnedAppIdsBySurface[surfaceScope.surfaceId]);
  const { workspace, workspacePath } = useCurrentWorkspace();
  const notification = useNotification();
  const { closeScene, openTabs } = useSceneManager();
  const { t, currentLanguage } = useI18n('scenes/spark');
  const miniAppActivities = useMiniAppActivity();
  const launch = useMiniAppLaunch();
  const systemInstallation = useMiniAppSystemInstallation(launch.supported);
  const presentationSnapshot = useMiniAppPresentationStore(state => state.snapshot);

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<MiniAppCategory>('all');
  const [deleteAnchor, setDeleteAnchor] = useState<ReturnType<typeof captureConfirmationAnchor>>(undefined);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [selectedApp, setSelectedApp] = useState<MiniAppMeta | null>(initialDetailApp ?? null);
  const selectedInstance = presentationSnapshot?.instances.find(instance => instance.appId === selectedApp?.id);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [importInspection, setImportInspection] = useState<SparkBundleInspectResponse | null>(null);
  const [importingBundle, setImportingBundle] = useState(false);
  const { creating, createMiniApp } = useMiniAppCreation();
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

  const openInstalledDetail = (app: MiniAppMeta) => {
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
  const activeIdSet = useMemo(() => new Set([
    ...activityById.keys(),
    ...(hasLocalMiniAppPresentation() ? presentationSnapshot?.instances.map(instance => instance.appId) ?? [] : []),
  ]), [activityById, presentationSnapshot]);
  const customizingIdSet = useMemo(() => new Set(customizingAppIds), [customizingAppIds]);

  const handleOpenApp = (appId: string, kind: 'tab' | 'window' = 'tab', trigger?: HTMLElement) => {
    const icon = useMiniAppStore.getState().apps.find(app => app.id === appId)?.icon
      ?? (selectedApp?.id === appId ? selectedApp.icon : undefined);
    void launch.openApp(appId, kind, icon, captureConfirmationAnchor(trigger));
  };

  const handleAddToSystem = async (app: MiniAppMeta) => {
    if (!launch.supported || !surfaceScope.isCurrent()) return;
    const instance = useMiniAppPresentationStore.getState().snapshot?.instances.find(item => item.appId === app.id);
    await systemInstallation.install(app, instance ? instance.workspacePath : workspacePath);
  };

  const renderLaunchActions = (appId: string, disabled = false, presentation: 'buttons' | 'menu' = 'buttons') => (
    <MiniAppLaunchActions
      presentation={presentation}
      disabled={disabled}
      busy={launch.busyAppIds.includes(appId)}
      windowSupported={launch.supported}
      onOpenTab={trigger => handleOpenApp(appId, 'tab', trigger)}
      onOpenWindow={trigger => handleOpenApp(appId, 'window', trigger)}
    />
  );

  const refetchMiniAppLibrary = useCallback(async () => {
    if (!surfaceScope.isCurrent()) return;
    // The startup catalog owner manages initial loading. A return refresh must
    // neither replace a valid empty view nor clear another owner's pending load.
    try {
      const [refreshed, running] = await Promise.all([
        miniAppAPI.listMiniApps(),
        miniAppAPI.workerListRunning(),
      ]);
      if (!surfaceScope.isCurrent()) return;
      setApps(refreshed);
      setRunningWorkerIds(running);
    } catch (error) {
      log.error('Failed to refresh MiniApp library', error);
    }
  }, [setApps, setRunningWorkerIds, surfaceScope]);

  // Ensure first entry into Spark gallery never flashes an empty catalog if
  // startup catalog sync has not populated this surface yet.
  useEffect(() => {
    if (catalogSurfaceId === surfaceScope.surfaceId || useMiniAppStore.getState().loading) return;
    let cancelled = false;
    setLoading(true);
    void Promise.all([
      miniAppAPI.listMiniApps(),
      miniAppAPI.workerListRunning(),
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
    sceneId: 'miniapps',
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
      value => value === 'all' || value === category || (categoryCounts[value] ?? 0) > 0,
    ),
    [category, categoryCounts],
  );

  const visibleApps = useMemo(
    () => apps
      .filter((app) => category === 'all' || normalizeSparkCategory(app.category) === category)
      .filter((app) => matchesQuery(app, query, currentLanguage)),
    [apps, category, currentLanguage, query],
  );

  const runningCount = useMemo(
    () => apps.filter((app) => activeIdSet.has(app.id)).length,
    [activeIdSet, apps],
  );

  const handleStopRunning = useCallback(async (appId: string) => {
    const activity = activityById.get(appId);
    const instance = hasLocalMiniAppPresentation() ? useMiniAppPresentationStore.getState().snapshot?.instances.find(instance => instance.appId === appId) : undefined;
    if (!activity && !instance) return;

    try {
      if (instance) {
        await miniAppPresentationAPI.stop(instance.instanceId);
        markWorkerStopped(appId);
        return;
      }
      if (!activity) return;
      await stopMiniAppActivity(activity, {
        stopWorker: (id) => miniAppAPI.workerStop(id),
        markWorkerStopped,
        closeScene,
      });
    } catch (error) {
      log.warn('Failed to stop MiniApp worker', { appId, error });
      notification.error(t('stopFailed', {
        name: activity ? pickLocalizedString(activity.app, currentLanguage, 'name') : appId,
        error: String(error),
      }));
    }
  }, [activityById, closeScene, currentLanguage, markWorkerStopped, notification, t]);

  const handleDeleteConfirm = async () => {
    if (!pendingDeleteId) return;
    const appId = pendingDeleteId;
    setPendingDeleteId(null);
    try {
      await miniAppAPI.deleteMiniApp(appId);
      if (!surfaceScope.isCurrent()) return;
      useMiniAppNavigationStore.getState().setPinned(surfaceScope.surfaceId, appId, false);
      if (selectedApp?.id === appId) closeDetail();
      setApps(useMiniAppStore.getState().apps.filter((app) => app.id !== appId));
      markWorkerStopped(appId);
      const tabId = getMiniAppSceneId(appId);
      if (openTabIds.has(tabId)) closeScene(tabId);
    } catch (error) {
      log.error('Delete failed', error);
      notification.error(t('library.deleteFailed', { error: String(error) }));
    }
  };

  const handleAddFromFolder = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t('selectFolderTitle'),
      });
      const path = Array.isArray(selected) ? selected[0] : selected;
      if (!path) return;

      setLoading(true);
      const app = await miniAppAPI.importFromPath(path, workspacePath || undefined);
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
      const selected = await open({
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
        review.permissions.map(permission => permission.permission),
      );
      setImportInspection(null);
      if (!surfaceScope.isCurrent()) return;
      notification.success(t('bundleImport.imported', {
        name: review.manifest.name,
        path: result.installPath,
      }));
      await refetchMiniAppLibrary();
      if (!surfaceScope.isCurrent()) return;
      const imported = useMiniAppStore.getState().apps.find(app => app.id === result.sparkId);
      if (imported) setSelectedApp(imported);
    } catch (error) {
      // The backend consumes the review id, so a retry needs a fresh inspection.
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

  const pinnedApps = visibleApps.filter(app => Boolean(pinnedIds?.includes(app.id)));
  const unpinnedApps = visibleApps.filter(app => !pinnedIds?.includes(app.id));

  const renderLibrary = (entries: MiniAppMeta[], isPinnedSection = false) => {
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
        className={`miniapp-gallery__list miniapp-gallery__list--installed${isPinnedSection ? ' miniapp-gallery__list--pinned' : ''}`}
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
              isPinnedCard={isPinnedSection}
              isRunning={isRunning}
              categoryLabel={categoryLabel(normalizeSparkCategory(app.category), t)}
              statuses={libraryStatuses(app, activeIdSet, customizingIdSet, workspaceUnsupported, t)}
              onOpenDetails={() => openInstalledDetail(app)}
              onLaunch={trigger => handleOpenApp(app.id, 'tab', trigger)}
              onLaunchWindow={trigger => handleOpenApp(app.id, 'window', trigger)}
              onAddToSystem={() => handleAddToSystem(app)}
              onDelete={trigger => {
                setDeleteAnchor(captureConfirmationAnchor(trigger));
                setPendingDeleteId(app.id);
              }}
              systemAppSupported={launch.supported}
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
            <div className="spark-home__emblem" aria-hidden="true">
              <Sparkles size={18} strokeWidth={1.85} />
            </div>
            <div className="spark-home__identity">
              <div className="spark-home__title-row">
                <h1 className="spark-home__title">{t('title')}</h1>
                <span className="spark-home__count-badge">{apps.length}</span>
                {runningCount > 0 ? (
                  <span className="spark-home__running-stat">
                    <span className="spark-home__running-dot" aria-hidden="true" />
                    <span>{t('library.runningCount', { count: runningCount })}</span>
                  </span>
                ) : null}
              </div>
              <p className="spark-home__subtitle">{t('subtitle')}</p>
            </div>
          </div>

          <div className="spark-home__header-actions">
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
          <section className="spark-home__toolbar" aria-label={t('allApps')} data-openbitfun-reading-surface="before" data-openbitfun-component="miniapp-gallery-view" data-openbitfun-part="tools">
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
          </section>

          {pinnedApps.length > 0 && (
            <section
              className="spark-home__section"
              aria-label={t('navigation.pinned')}
              data-testid="spark-pinned-section"
            >
              <div className="spark-home__section-head">
                <h2 className="spark-home__section-title">
                  <Pin size={13} strokeWidth={2} className="spark-home__section-icon" aria-hidden="true" />
                  <span>{t('navigation.pinned')}</span>
                </h2>
                <span className="spark-home__section-hint">{t('library.pinnedHint')}</span>
              </div>
              {renderLibrary(pinnedApps, true)}
            </section>
          )}

          {(unpinnedApps.length > 0 || pinnedApps.length === 0) && (
            <section className="spark-home__section" aria-label={t('allApps')}>
              <div className="spark-home__section-head">
                <h2 className="spark-home__section-title">
                  {pinnedApps.length > 0 ? t('library.moreApps') : t('allApps')}
                </h2>
                {unpinnedApps.length > 0 ? (
                  <span className="spark-home__section-hint">
                    {t('count', { count: unpinnedApps.length })}
                  </span>
                ) : null}
              </div>
              {renderLibrary(unpinnedApps, false)}
            </section>
          )}
        </div>
      </div>

      <MiniAppInstalledDetailPage
        app={selectedApp}
        isActive={selectedApp ? activeIdSet.has(selectedApp.id) : false}
        isCustomizing={selectedApp ? customizingIdSet.has(selectedApp.id) : false}
        onClose={closeDetail}
        onOpen={(id, trigger) => handleOpenApp(id, 'tab', trigger)}
        launchActions={selectedApp ? renderLaunchActions(selectedApp.id, Boolean(workspace && isRemoteWorkspace(workspace) && requiresWorkspace(selectedApp.permissions)), 'menu') : undefined}
        systemAppActions={selectedApp ? <MiniAppSystemAppActions key={selectedApp.id} app={selectedApp}
          workspacePath={selectedInstance ? selectedInstance.workspacePath : workspacePath}
          supported={launch.supported} /> : undefined}
        onDelete={(id, trigger) => {
          setDeleteAnchor(captureConfirmationAnchor(trigger));
          setPendingDeleteId(id);
        }}
        onStop={handleStopRunning}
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
        title={t('confirmDelete.title', { name: apps.find(app => app.id === pendingDeleteId)?.name ?? pendingDeleteId ?? '' })}
        message={t('confirmDelete.message')}
        confirmText={t('confirmDelete.confirm')}
        cancelText={t('confirmDelete.cancel')}
        onOpenChange={open => { if (!open) setPendingDeleteId(null); }}
        onConfirm={() => void handleDeleteConfirm()}
      />

      <ConfirmDialog
        open={Boolean(launch.transfer)}
        anchor={launch.transfer?.anchor}
        title={t('presentation.transferTitle')}
        message={t('presentation.transferWarning')}
        confirmText={t('presentation.transferConfirm')}
        cancelText={t('confirmDelete.cancel')}
        onOpenChange={open => { if (!open) launch.cancelTransfer(); }}
        onConfirm={() => void launch.confirmTransfer()}
      />
    </GalleryLayout>
  );
};

function libraryStatuses(
  app: MiniAppMeta,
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

function matchesQuery(app: MiniAppMeta, query: string, language: string): boolean {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return true;
  const localizedName = pickLocalizedString(app, language, 'name').toLowerCase();
  const localizedDescription = pickLocalizedString(app, language, 'description').toLowerCase();
  return [
    localizedName,
    localizedDescription,
    app.name,
    app.description,
    ...(app.tags ?? []),
  ].some((value) => value.toLowerCase().includes(keyword));
}

function requiresWorkspace(permissions: MiniAppPermissions | undefined): boolean {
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

const MiniAppLibraryView: React.FC<MiniAppLibraryViewProps> = (props) => {
  const epoch = useSyncExternalStore(onSurfaceActivated, () => getActiveSurfaceScope().epoch);
  return <MiniAppLibraryContent key={epoch} {...props} />;
};

export default MiniAppLibraryView;
