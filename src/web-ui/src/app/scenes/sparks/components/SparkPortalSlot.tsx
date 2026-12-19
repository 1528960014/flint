/**
 * SparkPortalSlot — 单实例常驻 Spark 的可见锚点槽位。
 * 自身不直接渲染 iframe，而是向 SparkPortalStore 注册几何锚点与激活状态，由 SparkKeepAliveHost
 * 将同一个活体 iframe 贴合到本槽位，实现跨场景/跨分屏零断音切换。
 */
import React, { useCallback, useEffect, useId, useRef } from 'react';
import { Button } from '@openbitfun/ui';
import type { Spark, SparkSurfaceKind } from '@/infrastructure/api/service-api/SparkAPI';
import { useI18n } from '@/infrastructure/i18n';
import { useSparkPortalStore } from '../sparkPortalStore';
import { useSparkSurfaceStore } from '../sparkSurfaceStore';
import './SparkPortalSlot.scss';

export interface SparkPortalSlotProps {
  app: Spark;
  surface: Extract<SparkSurfaceKind, 'stage' | 'tile'>;
  isActive?: boolean;
  strictRuntime?: boolean;
  workspacePath?: string | null;
  onReady?: () => void;
  chromeActionRef?: React.MutableRefObject<((actionId: string) => void) | null>;
}

const SparkPortalSlot: React.FC<SparkPortalSlotProps> = ({
  app,
  surface,
  isActive = true,
  strictRuntime = false,
  workspacePath = null,
  onReady,
  chromeActionRef,
}) => {
  const rawId = useId();
  const slotId = `${app.id}:${surface}:${rawId}`;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const { t } = useI18n('scenes/spark');

  const activeSlotId = useSparkPortalStore((state) => state.activeSlotByApp[app.id]);
  const portalReady = useSparkPortalStore((state) => Boolean(state.readyByApp[app.id]));
  const activeSlotCount = useSparkPortalStore(
    (state) => (state.slotsByApp[app.id] ?? []).filter((s) => s.isActive).length,
  );
  const isCurrentActiveSlot = isActive && (activeSlotId === slotId || activeSlotCount <= 1);

  // 仅当槽位处于活跃态时计入可见表面计数。
  useEffect(() => {
    if (!isActive) return undefined;
    return useSparkSurfaceStore.getState().registerVisibleSurface(app.id);
  }, [app.id, isActive]);

  // 复用已就绪的常驻活体 iframe 时立即回调 onReady，防止顶栏按钮永久禁用。
  useEffect(() => {
    if (portalReady) {
      onReadyRef.current?.();
    }
  }, [portalReady, app.id]);

  // 注册与更新单实例槽位元信息，卸载时仅注销槽位、不销毁后台音频实例。
  useEffect(() => {
    useSparkPortalStore.getState().registerSlot(
      {
        slotId,
        appId: app.id,
        surface,
        app,
        isActive,
        strictRuntime,
        workspacePath,
      },
      containerRef.current,
      {
        onReady: () => onReadyRef.current?.(),
        chromeActionRef,
      },
    );
  }, [app, chromeActionRef, isActive, slotId, strictRuntime, surface, workspacePath]);

  useEffect(() => {
    return () => {
      useSparkPortalStore.getState().unregisterSlot(app.id, slotId);
    };
  }, [app.id, slotId]);

  const attachContainer = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node;
      useSparkPortalStore.getState().updateSlotElement(slotId, node);
    },
    [slotId],
  );

  const handleFocusHere = useCallback(() => {
    useSparkPortalStore.getState().focusSlot(app.id, slotId);
  }, [app.id, slotId]);

  return (
    <div
      ref={attachContainer}
      className={`spark-portal-slot${isCurrentActiveSlot ? ' is-active' : ' is-standby'}`}
      data-spark-portal-slot={slotId}
      data-spark-id={app.id}
      data-spark-surface={surface}
      data-active={isActive ? 'true' : 'false'}
    >
      {isActive && !isCurrentActiveSlot && (
        <div className="spark-portal-slot__standby">
          <span className="spark-portal-slot__standby-text">{t('portal.activeElsewhere')}</span>
          <Button variant="outline" size="sm" onClick={handleFocusHere}>
            {t('portal.switchHere')}
          </Button>
        </div>
      )}
    </div>
  );
};

export default SparkPortalSlot;
