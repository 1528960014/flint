/**
 * SparkKeepAliveHost — 统一全局保活与单实例常驻托管宿主。
 * 1) 对通过 SparkPortalSlot 注册的音频/保活 Spark，全局只维护唯一活体 iframe，
 *    通过双重可见性闸门（isActive + CSS/checkVisibility + rect）贴合到当前活跃可见槽位；
 *    切走页面或标签隐藏时立即退回后台隐藏态，既绝不遮挡新页面又实现 0ms 零断音。
 * 2) 持久化 reloadEpoch 仅由显式刷新递增，离开场景绝不归零，杜绝误卸载断音。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sparkAPI, type Spark } from '@/infrastructure/api/service-api/SparkAPI';
import { useAppearance } from '@/infrastructure/appearance';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { createLogger } from '@/shared/utils/logger';
import { useSparkSurfaceStore } from '../sparkSurfaceStore';
import {
  getSparkPortalSlotCallbacks,
  getSparkPortalSlotElement,
  notifySparkPortalSurface,
  useSparkPortalStore,
  type SparkPortalSlotEntry,
} from '../sparkPortalStore';
import { useMiniAppStore } from '../miniAppStore';
import MiniAppRunner from './MiniAppRunner';

const log = createLogger('SparkKeepAliveHost');

interface FrameRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const HIDDEN_STYLE: React.CSSProperties = {
  position: 'fixed',
  width: 0,
  height: 0,
  overflow: 'hidden',
  opacity: 0,
  pointerEvents: 'none',
  left: -9999,
  top: -9999,
  zIndex: -1,
};

function readVisibleRect(el: HTMLElement | null): FrameRect | null {
  if (!el || !el.isConnected) return null;
  if (typeof el.checkVisibility === 'function') {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
      return null;
    }
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.visibility !== 'visible' || style.display === 'none' || style.opacity === '0') {
      return null;
    }
  }
  const rect = el.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return null;
  return {
    left: Math.round(rect.left),
    top: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function sameRect(a: FrameRect | null, b: FrameRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

interface PortalRunnerItemProps {
  app: Spark;
  activeSlot: SparkPortalSlotEntry | null;
  strictRuntime: boolean;
  workspacePath: string | null;
  reloadEpoch: number;
  elementRev: number;
}

const PortalRunnerItem: React.FC<PortalRunnerItemProps> = ({
  app,
  activeSlot,
  strictRuntime,
  workspacePath,
  reloadEpoch,
  elementRev,
}) => {
  const [rect, setRect] = useState<FrameRect | null>(null);
  const lastSurfaceRef = useRef<'stage' | 'tile' | 'background' | null>(null);
  const slotId = activeSlot && activeSlot.isActive ? activeSlot.slotId : null;
  const targetSurface: 'stage' | 'tile' | 'background' =
    activeSlot && activeSlot.isActive && rect ? activeSlot.surface : 'background';

  const syncRect = useCallback(() => {
    const el = slotId ? getSparkPortalSlotElement(slotId) : null;
    const next = readVisibleRect(el);
    setRect((prev) => (sameRect(prev, next) ? prev : next));
  }, [slotId]);

  useEffect(() => {
    syncRect();
    if (!slotId) return undefined;
    const el = getSparkPortalSlotElement(slotId);
    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncRect();
      });
    };
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    if (observer && el) {
      observer.observe(el);
      if (el.parentElement) observer.observe(el.parentElement);
    }
    window.addEventListener('resize', schedule, { passive: true });
    window.addEventListener('scroll', schedule, { capture: true, passive: true });
    const interval = window.setInterval(syncRect, 350);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, { capture: true });
      window.clearInterval(interval);
    };
  }, [slotId, elementRev, syncRect]);

  useEffect(() => {
    if (lastSurfaceRef.current === targetSurface) return;
    lastSurfaceRef.current = targetSurface;
    notifySparkPortalSurface(app.id, targetSurface);
  }, [app.id, targetSurface]);

  useEffect(() => {
    return () => {
      useSparkPortalStore.getState().markPortalReady(app.id, false);
    };
  }, [app.id, reloadEpoch]);

  const activeCallbacks = slotId ? getSparkPortalSlotCallbacks(slotId) : undefined;
  const handleReady = useCallback(() => {
    useSparkPortalStore.getState().markPortalReady(app.id, true);
    notifySparkPortalSurface(app.id, targetSurface);
    activeCallbacks?.onReady?.();
  }, [activeCallbacks, app.id, targetSurface]);

  const wrapperStyle: React.CSSProperties =
    slotId && rect
      ? {
          position: 'fixed',
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          // The slot lives in the main workspace (z-index: 1); its fixed frame is a shell sibling.
          zIndex: 2,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          pointerEvents: 'auto',
        }
      : HIDDEN_STYLE;

  return (
    <div
      className="spark-keepalive-host__item"
      data-spark-portal-frame={app.id}
      data-spark-surface={targetSurface}
      aria-hidden={slotId && rect ? undefined : true}
      style={wrapperStyle}
    >
      <MiniAppRunner
        key={`portal-${app.id}-${reloadEpoch}`}
        app={app}
        surface="stage"
        portalManaged
        strictRuntime={strictRuntime}
        workspacePath={workspacePath}
        onReady={handleReady}
        chromeActionRef={activeCallbacks?.chromeActionRef}
      />
    </div>
  );
};

export const SparkKeepAliveHost: React.FC = () => {
  const keepAliveApps = useSparkSurfaceStore((state) => state.keepAliveApps);
  const visibleSurfaceCounts = useSparkSurfaceStore((state) => state.visibleSurfaceCounts);
  const slotsByApp = useSparkPortalStore((state) => state.slotsByApp);
  const activeSlotByApp = useSparkPortalStore((state) => state.activeSlotByApp);
  const reloadEpochByApp = useSparkPortalStore((state) => state.reloadEpochByApp);
  const elementRev = useSparkPortalStore((state) => state.elementRev);

  const { current: appearance } = useAppearance();
  const appearanceMode = appearance?.mode ?? 'dark';
  const { workspacePath } = useCurrentWorkspace();
  const [loadedApps, setLoadedApps] = useState<Record<string, Spark>>({});
  const inFlightRef = useRef<Set<string>>(new Set());

  const managedEntries = useMemo(() => {
    const ids = new Set<string>();
    for (const id of Object.keys(slotsByApp)) {
      if ((slotsByApp[id]?.length ?? 0) > 0) ids.add(id);
    }
    for (const id of Object.keys(keepAliveApps)) {
      const hasPortalSlot = (slotsByApp[id]?.length ?? 0) > 0;
      const hasNonPortalVisible = !hasPortalSlot && (visibleSurfaceCounts[id] ?? 0) > 0;
      if (!hasNonPortalVisible) ids.add(id);
    }
    return Array.from(ids).map((appId) => {
      const slots = slotsByApp[appId] ?? [];
      const activeId = activeSlotByApp[appId];
      const activeSlot = slots.find((s) => s.slotId === activeId && s.isActive)
        ?? slots.find((s) => s.isActive)
        ?? null;
      const anySlot = activeSlot ?? slots[0] ?? null;
      return { appId, activeSlot, anySlot };
    });
  }, [activeSlotByApp, keepAliveApps, slotsByApp, visibleSurfaceCounts]);

  useEffect(() => {
    setLoadedApps((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const { appId, anySlot } of managedEntries) {
        if (anySlot?.app && next[appId] !== anySlot.app) {
          next[appId] = anySlot.app;
          changed = true;
        }
      }
      const managedSet = new Set(managedEntries.map((e) => e.appId));
      for (const id of Object.keys(next)) {
        if (!managedSet.has(id)) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [managedEntries]);

  useEffect(() => {
    let cancelled = false;
    for (const { appId, anySlot } of managedEntries) {
      if (anySlot?.app || loadedApps[appId] || inFlightRef.current.has(appId)) continue;
      inFlightRef.current.add(appId);
      void sparkAPI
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
  }, [appearanceMode, loadedApps, managedEntries, workspacePath]);

  if (managedEntries.length === 0) return null;

  return (
    <div className="spark-keepalive-host" data-testid="spark-keepalive-host">
      {managedEntries.map(({ appId, activeSlot, anySlot }) => {
        const app = anySlot?.app ?? loadedApps[appId];
        if (!app) return null;
        return (
          <PortalRunnerItem
            key={`keepalive-${app.id}`}
            app={app}
            activeSlot={activeSlot}
            strictRuntime={anySlot ? anySlot.strictRuntime : app.runtime_profile === 'market_strict'}
            workspacePath={anySlot ? anySlot.workspacePath : (workspacePath ?? null)}
            reloadEpoch={reloadEpochByApp[app.id] ?? 0}
            elementRev={elementRev}
          />
        );
      })}
    </div>
  );
};

export default SparkKeepAliveHost;
