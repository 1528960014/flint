/**
 * SparkKeepAliveHost — hidden global host slot that keeps Sparks declaring
 * `background.audio` or `surface.setKeepAlive(true)` running across scene switches.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { miniAppAPI, type MiniApp } from '@/infrastructure/api/service-api/MiniAppAPI';
import { useAppearance } from '@/infrastructure/appearance';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { createLogger } from '@/shared/utils/logger';
import { useSparkSurfaceStore } from '../sparkSurfaceStore';
import { useMiniAppStore } from '../miniAppStore';
import MiniAppRunner from './MiniAppRunner';

const log = createLogger('SparkKeepAliveHost');

export const SparkKeepAliveHost: React.FC = () => {
  const keepAliveApps = useSparkSurfaceStore((state) => state.keepAliveApps);
  const visibleSurfaceCounts = useSparkSurfaceStore((state) => state.visibleSurfaceCounts);
  // Only mount a hidden keep-alive iframe when no visible stage/tile surface is
  // currently hosting this Spark, preventing duplicate iframe instances.
  const appIds = useMemo(
    () => Object.keys(keepAliveApps).filter((id) => (visibleSurfaceCounts[id] ?? 0) === 0),
    [keepAliveApps, visibleSurfaceCounts],
  );
  const { current: appearance } = useAppearance();
  const appearanceMode = appearance?.mode ?? 'dark';
  const { workspacePath } = useCurrentWorkspace();
  const [loadedApps, setLoadedApps] = useState<Record<string, MiniApp>>({});
  const inFlightRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (appIds.length === 0) return;
    let cancelled = false;
    for (const appId of appIds) {
      if (loadedApps[appId] || inFlightRef.current.has(appId)) continue;
      inFlightRef.current.add(appId);
      void miniAppAPI
        .getMiniApp(appId, appearanceMode, workspacePath ?? undefined)
        .then((app) => {
          if (cancelled || !app.compiled_html?.trim()) return;
          useMiniAppStore.getState().upsertApp(app);
          setLoadedApps((prev) => (prev[appId] ? prev : { ...prev, [appId]: app }));
        })
        .catch((err) => {
          log.warn('Failed to mount keep-alive Spark', { appId, err });
        })
        .finally(() => {
          inFlightRef.current.delete(appId);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [appIds, appearanceMode, loadedApps, workspacePath]);

  useEffect(() => {
    setLoadedApps((prev) => {
      const prevKeys = Object.keys(prev);
      if (prevKeys.every((id) => Boolean(keepAliveApps[id]) && (visibleSurfaceCounts[id] ?? 0) === 0)) {
        return prev;
      }
      const next: Record<string, MiniApp> = {};
      for (const id of prevKeys) {
        if (keepAliveApps[id] && (visibleSurfaceCounts[id] ?? 0) === 0) {
          next[id] = prev[id];
        }
      }
      return next;
    });
  }, [keepAliveApps, visibleSurfaceCounts]);

  if (appIds.length === 0) return null;

  return (
    <div
      className="spark-keepalive-host"
      aria-hidden="true"
      data-testid="spark-keepalive-host"
      style={{
        position: 'fixed',
        width: 0,
        height: 0,
        overflow: 'hidden',
        opacity: 0,
        pointerEvents: 'none',
        left: -9999,
        top: -9999,
      }}
    >
      {appIds.map((appId) => {
        const app = loadedApps[appId];
        if (!app) return null;
        return (
          <MiniAppRunner
            key={`keepalive-${app.id}`}
            app={app}
            surface="island"
            strictRuntime={app.runtime_profile === 'market_strict'}
            workspacePath={workspacePath ?? null}
          />
        );
      })}
    </div>
  );
};

export default SparkKeepAliveHost;
