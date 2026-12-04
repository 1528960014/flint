/**
 * useMiniAppCatalogSync — keeps the Spark catalog and worker status in sync
 * across startup, surface switches, and backend lifecycle events.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { miniAppAPI } from '@/infrastructure/api/service-api/MiniAppAPI';
import { createLogger } from '@/shared/utils/logger';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { useMiniAppStore } from '../miniAppStore';
import { useMiniAppNavigationStore } from '../miniAppNavigationStore';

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
      const apps = await miniAppAPI.listMiniApps();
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
      const running = await miniAppAPI.workerListRunning();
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

    const unlistenCreated = api.listen('miniapp-created', () => {
      void refreshApps();
    });
    const unlistenUpdated = api.listen('miniapp-updated', () => {
      void refreshApps();
    });
    const unlistenRecompiled = api.listen('miniapp-recompiled', () => {
      void refreshApps();
    });
    const unlistenDeleted = api.listen<{ id?: string }>('miniapp-deleted', (payload) => {
      if (!scope.isCurrent()) return;
      if (payload?.id) {
        useMiniAppNavigationStore.getState().setPinned(scope.surfaceId, payload.id, false);
        markWorkerStopped(payload.id);
      }
      void refreshApps();
    });
    const unlistenRestarted = api.listen<{ id?: string }>('miniapp-worker-restarted', (payload) => {
      if (scope.isCurrent() && payload?.id) {
        markWorkerRunning(payload.id);
      }
    });
    const unlistenStopped = api.listen<{ id?: string }>('miniapp-worker-stopped', (payload) => {
      if (scope.isCurrent() && payload?.id) {
        markWorkerStopped(payload.id);
      }
    });

    return () => {
      unlistenCreated();
      unlistenUpdated();
      unlistenRecompiled();
      unlistenDeleted();
      unlistenRestarted();
      unlistenStopped();
    };
  }, [enabled, scope, markWorkerRunning, markWorkerStopped, refreshApps, refreshRunningWorkers]);

  return {
    refreshApps,
    refreshRunningWorkers,
  };
}
