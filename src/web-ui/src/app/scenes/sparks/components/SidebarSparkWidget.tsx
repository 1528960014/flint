/**
 * SidebarSparkWidget — compact 44px declarative strip docked at the bottom of NavPanel
 * (`surface: sidebar_widget`). Zero iframes; pure state projection from sparkSurfaceStore.
 */
import React, { useEffect, useState } from 'react';
import { Pause, Play, X } from 'lucide-react';
import {
  deliverSparkSurfaceAction,
  useSparkSurfaceStore,
} from '../sparkSurfaceStore';
import { openSparkInStage, openSparkInTile } from '../sparkSurfaceLauncher';
import './SidebarSparkWidget.scss';

export const SidebarSparkWidget: React.FC = () => {
  const widget = useSparkSurfaceStore((state) => state.sidebarWidget);
  const dismissSidebarWidget = useSparkSurfaceStore((state) => state.dismissSidebarWidget);
  const [failedCoverUrl, setFailedCoverUrl] = useState<string | null>(null);

  useEffect(() => {
    setFailedCoverUrl(null);
  }, [widget?.coverUrl]);

  if (!widget) return null;

  const accent = widget.accentHex || 'var(--openbitfun-color-accent-default)';
  const coverUrl = widget.coverUrl && widget.coverUrl !== failedCoverUrl ? widget.coverUrl : undefined;
  const secondaryLine = widget.lyricLine?.trim() || widget.subtitle;
  const bars = widget.spectrum && widget.spectrum.length > 0
    ? widget.spectrum.slice(0, 4)
    : widget.playing
      ? [0.4, 0.85, 0.6, 0.95]
      : [0.2, 0.2, 0.2, 0.2];

  const primaryActionId = widget.primaryAction?.id || 'toggle';
  const primaryLabel = widget.primaryAction?.label || (widget.playing ? '暂停' : '播放');

  return (
    <div
      className="sidebar-spark-widget"
      data-openbitfun-component="spark-surfaces"
      data-openbitfun-part="sidebarWidget"
      data-testid="sidebar-spark-widget"
      data-spark-id={widget.appId}
      style={{ ['--sidebar-spark-accent' as string]: accent }}
    >
      <div className="sidebar-spark-widget__row" data-openbitfun-component="spark-surfaces" data-openbitfun-part="sidebarRow">
        <button
          type="button"
          className="sidebar-spark-widget__meta"
          data-openbitfun-component="spark-surfaces"
          data-openbitfun-part="sidebarMeta"
          onClick={() => openSparkInStage(widget.appId)}
          onContextMenu={(e) => {
            e.preventDefault();
            openSparkInTile(widget.appId, { title: widget.title });
          }}
          title="点击打开 Spark 主舞台，右键塞进分屏"
        >
          {coverUrl && (
            <img
              src={coverUrl}
              alt=""
              className="sidebar-spark-widget__cover"
              onError={() => setFailedCoverUrl(coverUrl)}
            />
          )}
          <span className="sidebar-spark-widget__text">
            <span className="sidebar-spark-widget__title">{widget.title}</span>
            {secondaryLine && (
              <span className="sidebar-spark-widget__subtitle">{secondaryLine}</span>
            )}
          </span>
        </button>

        <div className="sidebar-spark-widget__controls" data-openbitfun-component="spark-surfaces" data-openbitfun-part="sidebarControls">
          <span className="sidebar-spark-widget__eq" aria-hidden="true">
            {bars.map((v, idx) => (
              <span
                key={idx}
                className="sidebar-spark-widget__eq-bar"
                style={{ transform: `scaleY(${Math.max(0.23, Math.min(1, v))})` }}
              />
            ))}
          </span>
          <button
            type="button"
            className="sidebar-spark-widget__btn"
            onClick={() => deliverSparkSurfaceAction(widget.appId, { action: primaryActionId })}
            title={primaryLabel}
            aria-label={primaryLabel}
          >
            {widget.playing ? <Pause size={12} /> : <Play size={12} />}
          </button>
          <button
            type="button"
            className="sidebar-spark-widget__btn sidebar-spark-widget__btn--dismiss"
            onClick={() => {
              deliverSparkSurfaceAction(widget.appId, { action: 'sidebar_widget.close' });
              dismissSidebarWidget(widget.appId);
            }}
            title="收起侧栏迷你条"
            aria-label="收起侧栏迷你条"
          >
            <X size={11} />
          </button>
        </div>
      </div>

      {typeof widget.progress === 'number' && (
        <div className="sidebar-spark-widget__progress" aria-hidden="true">
          <div
            className="sidebar-spark-widget__progress-fill"
            style={{ transform: `scaleX(${Math.round(widget.progress * 100) / 100})` }}
          />
        </div>
      )}
    </div>
  );
};

export default SidebarSparkWidget;
