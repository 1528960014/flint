/**
 * Mount point for the Agent-controlled Spark WebView surface.
 */

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  getActiveSurfaceScope,
  LOCAL_SURFACE_ID,
  onSurfaceActivated,
} from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { sparkAgentSurfaceAPI } from '@/infrastructure/api/service-api/SparkAgentSurfaceAPI';
import { useSceneStore } from '@/app/stores/sceneStore';
import type { SceneTabId } from '@/app/components/SceneBar/types';
import { createLogger } from '@/shared/utils/logger';
import {
  MINIAPP_AGENT_OPEN_TIMEOUT_MS,
  handleMiniAppAgentRequest,
  type MiniAppAgentRouterDeps,
} from './miniAppAgentRouter';
import { miniAppAgentErrorMessage, surfaceError } from './miniAppAgentProtocol';
import { releaseMiniAppAgentSurfaces } from './miniAppAgentSurfaceRegistry';

const log = createLogger('SparkAgentSurface');

function hasLocalSparkSurface(): boolean {
  return isDesktopRuntime() && getActiveSurfaceScope().surfaceId === LOCAL_SURFACE_ID;
}

async function presentApp(
  appId: string,
): Promise<{ instanceId?: string; presentedFrom?: 'window' | 'tab' }> {
  if (!hasLocalSparkSurface()) {
    throw surfaceError(
      'SURFACE_UNAVAILABLE',
      'This device surface cannot present a Spark locally, so the Agent cannot control it from here.',
    );
  }
  useSceneStore.getState().openScene(`spark:${appId}` as SceneTabId);
  return { presentedFrom: 'tab' };
}

export function useMiniAppAgentSurface(): void {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  useEffect(() => () => releaseMiniAppAgentSurfaces(), []);
  const handleRequest = useCallback(async (request: unknown) => {
    const deps: MiniAppAgentRouterDeps = {
      presentApp,
      openTimeoutMs: MINIAPP_AGENT_OPEN_TIMEOUT_MS,
      signal: scope.signal,
    };
    const requestId = (request as { requestId?: unknown })?.requestId;
    if (typeof requestId !== 'string' || !requestId) return;
    try {
      if (!scope.isCurrent() || !hasLocalSparkSurface()) {
        throw surfaceError('SURFACE_UNAVAILABLE', 'The local Spark surface is not active.');
      }
      const result = await handleMiniAppAgentRequest(request, deps);
      scope.assertCurrent('complete Spark Agent request');
      await sparkAgentSurfaceAPI.reportResult({ requestId, success: true, result });
    } catch (error) {
      const message = scope.isCurrent() ? miniAppAgentErrorMessage(error)
        : surfaceError('SURFACE_UNAVAILABLE', 'The local Spark device surface is no longer active.').message;
      log.debug('Spark surface request failed', { requestId, error: message });
      await sparkAgentSurfaceAPI
        .reportResult({ requestId, success: false, error: message })
        .catch((reportError) => log.debug('Failed to report Spark surface failure', { reportError }));
    }
  }, [scope]);

  useEffect(() => {
    let disposed = false;
    const ready = hasLocalSparkSurface();
    if (!ready) releaseMiniAppAgentSurfaces();
    const unlisten = ready ? sparkAgentSurfaceAPI.listenRequests((request) => {
      if (disposed) return;
      void handleRequest(request);
    }) : () => undefined;
    void sparkAgentSurfaceAPI.markReady(ready).catch((error) => {
      log.debug('Spark agent surface unavailable', { error });
    });
    return () => {
      disposed = true;
      unlisten();
      void sparkAgentSurfaceAPI.markReady(false).catch(() => undefined);
    };
  }, [handleRequest]);
}
