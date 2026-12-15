/**
 * useMiniAppCatalogSync — keeps the Spark catalog and worker status in sync
 * across startup, surface switches, and backend lifecycle events.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { sparkAPI } from '@/infrastructure/api/service-api/SparkAPI';
import { createLogger } from '@/shared/utils/logger';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { useMiniAppStore } from '../miniAppStore';
import { useMiniAppNavigationStore } from '../miniAppNavigationStore';
import { cleanupSparkSurfaces } from '../miniAppLifecycle';
import {
  supportsSparkSurface,
  useSparkSurfaceStore,
} from '../sparkSurfaceStore';

const log = createLogger('useMiniAppCatalogSync');

export interface UseMiniAppCatalogSyncOptions {
  enabled?: boolean;
}

export function useMiniAppCatalogSync(options: UseMiniAppCatalogSyncOptions = {}) {
  const { enabled = true } = options;
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope);
  const setApps = useMiniAppStore((state) => state.setApps);
  const setLoading = useMiniAppStore((state) => state.setLoading);
  const setRunningWorkerIds = useMiniAppStore((state) => state.setRunningWorkerIds);
  const markWorkerRunning = useMiniAppStore((state) => state.markWorkerRunning);
  const markWorkerStopped = useMiniAppStore((state) => state.markWorkerStopped);
  const requestSeqRef = useRef(0);

  const refreshApps = useCallback(async () => {
    if (!scope.isCurrent()) return;
    const reqId = ++requestSeqRef.current;
    setLoading(true);
    try {
      const apps = await sparkAPI.listMiniApps();
      if (!scope.isCurrent() || reqId !== requestSeqRef.current) return;
      setApps(apps);
    } catch (error) {
      if (scope.isCurrent() && reqId === requestSeqRef.current) {
        log.error('Failed to load Sparks', error);
      }
    } finally {
      if (scope.isCurrent() && reqId === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [scope, setApps, setLoading]);

  const refreshRunningWorkers = useCallback(async () => {
    if (!scope.isCurrent()) return;
    try {
      const running = await sparkAPI.workerListRunning();
      if (!scope.isCurrent()) return;
      setRunningWorkerIds(running);
    } catch (error) {
      if (scope.isCurrent()) {
        log.error('Failed to load running Spark workers', error);
      }
    }
  }, [scope, setRunningWorkerIds]);

  useEffect(() => {
    if (!enabled) return;

    void refreshApps();
    void refreshRunningWorkers();

    const unlistenCreated = api.listen('spark-created', () => {
      void refreshApps();
    });
    const unlistenUpdated = api.listen('spark-updated', () => {
      void refreshApps();
    });
    const unlistenRecompiled = api.listen('spark-recompiled', () => {
      void refreshApps();
    });
    const unlistenChanged = api.listen('flint://sparks-changed', () => {
      void refreshApps();
    });
    const unlistenDeleted = api.listen<{ id?: string; sparkId?: string }>('spark-deleted', (payload) => {
      if (!scope.isCurrent()) return;
      const deletedId = payload?.id ?? payload?.sparkId;
      if (deletedId) {
        useMiniAppNavigationStore.getState().setPinned(scope.surfaceId, deletedId, false);
        markWorkerStopped(deletedId);
        cleanupSparkSurfaces(deletedId);
      }
      void refreshApps();
    });
    const unlistenProjection = api.listen<{
      appId?: string;
      sparkId?: string;
      island?: {
        title?: string;
        subtitle?: string;
        accentHex?: string;
        playing?: boolean;
        progress?: number;
        timeText?: string;
      } | null;
      sidebarWidget?: {
        title?: string;
        subtitle?: string;
        accentHex?: string;
        playing?: boolean;
        progress?: number;
      } | null;
    }>('spark://surface-projection', (payload) => {
      if (!scope.isCurrent()) return;
      const targetId = payload?.appId ?? payload?.sparkId;
      if (!targetId) return;
      const app = useMiniAppStore.getState().apps.find((candidate) => candidate.id === targetId);
      const declared = app?.spark_surfaces?.surfaces;
      const fallbackTitle = app?.display_name?.trim() || app?.name || targetId;
      const surfaceStore = useSparkSurfaceStore.getState();
      if (payload.island && (!declared || declared.length === 0 || supportsSparkSurface(declared, 'island'))) {
        surfaceStore.updateIsland(targetId, {
          title: payload.island.title || fallbackTitle,
          subtitle: payload.island.subtitle,
          accentHex: payload.island.accentHex,
          playing: payload.island.playing,
          progress: payload.island.progress,
          timeText: payload.island.timeText,
        });
      }
      if (
        payload.sidebarWidget
        && (!declared || declared.length === 0 || supportsSparkSurface(declared, 'sidebar_widget'))
      ) {
        surfaceStore.updateSidebarWidget(targetId, {
          title: payload.sidebarWidget.title || fallbackTitle,
          subtitle: payload.sidebarWidget.subtitle,
          accentHex: payload.sidebarWidget.accentHex,
          playing: payload.sidebarWidget.playing,
          progress: payload.sidebarWidget.progress,
        });
      }
    });
    const unlistenRestarted = api.listen<{ id?: string }>('spark-worker-restarted', (payload) => {
      if (scope.isCurrent() && payload?.id) {
        markWorkerRunning(payload.id);
      }
    });
    const unlistenStopped = api.listen<{ id?: string }>('spark-worker-stopped', (payload) => {
      if (scope.isCurrent() && payload?.id) {
        markWorkerStopped(payload.id);
      }
    });

    return () => {
      unlistenCreated();
      unlistenUpdated();
      unlistenRecompiled();
      unlistenChanged();
      unlistenDeleted();
      unlistenProjection();
      unlistenRestarted();
      unlistenStopped();
    };
  }, [enabled, scope, markWorkerRunning, markWorkerStopped, refreshApps, refreshRunningWorkers]);

  return {
    refreshApps,
    refreshRunningWorkers,
  };
}
