/**
 * SparkIsland — declarative top floating capsule surface (`surface: island`).
 * Renders zero iframes: subscribes purely to lightweight projection state from sparkSurfaceStore.
 */
import React, { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import {
  deliverSparkSurfaceAction,
  useSparkSurfaceStore,
  type SparkPipCorner,
  type SparkSurfaceActionButton,
} from '../sparkSurfaceStore';
import { openSparkInStage, openSparkInTile } from '../sparkSurfaceLauncher';
import { closeSparkPipWindow, snapSparkPipWindow } from '../sparkPipClient';
import './SparkIsland.scss';

function renderActionIcon(icon?: SparkSurfaceActionButton['icon']) {
  switch (icon) {
    case 'play':
      return <Play size={12} />;
    case 'pause':
      return <Pause size={12} />;
    case 'prev':
      return <SkipBack size={12} />;
    case 'next':
      return <SkipForward size={12} />;
    case 'reset':
      return <RotateCcw size={12} />;
    case 'pip':
      return <PictureInPicture2 size={12} />;
    case 'close':
      return <X size={12} />;
    default:
      return <Sparkles size={12} />;
  }
}

export const SparkIsland: React.FC = () => {
  const island = useSparkSurfaceStore((state) => state.island);
  const pip = useSparkSurfaceStore((state) => state.pip);
  const setIslandCollapsed = useSparkSurfaceStore((state) => state.setIslandCollapsed);
  const dismissIsland = useSparkSurfaceStore((state) => state.dismissIsland);
  const [failedCoverUrl, setFailedCoverUrl] = useState<string | null>(null);

  useEffect(() => {
    setFailedCoverUrl(null);
  }, [island?.coverUrl]);

  useEffect(() => {
    if (!isDesktopRuntime()) return undefined;
    return api.listen('spark-pip-closed', () => {
      useSparkSurfaceStore.getState().setPipState(null);
    });
  }, []);

  const pipCornerButtons: Array<{ corner: SparkPipCorner; glyph: string; label: string }> = [
    { corner: 'tl', glyph: '↖', label: '磁吸左上角' },
    { corner: 'tr', glyph: '↗', label: '磁吸右上角' },
    { corner: 'bl', glyph: '↙', label: '磁吸左下角' },
    { corner: 'br', glyph: '↘', label: '磁吸右下角' },
  ];

  const pipControlStrip = pip?.visible ? (
    <div className="spark-pip-strip" data-openbitfun-component="spark-surfaces" data-openbitfun-part="pipStrip" data-testid="spark-pip-strip" role="region" aria-label={`PiP: ${pip.title}`}>
      <PictureInPicture2 size={12} className="spark-pip-strip__icon" />
      <span className="spark-pip-strip__title">{pip.title}</span>
      <div className="spark-pip-strip__corners">
        {pipCornerButtons.map((item) => (
          <button
            key={item.corner}
            type="button"
            className={`spark-pip-strip__btn${pip.corner === item.corner ? ' is-active' : ''}`}
            onClick={() => void snapSparkPipWindow(item.corner)}
            title={item.label}
            aria-label={item.label}
          >
            {item.glyph}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="spark-pip-strip__btn spark-pip-strip__btn--dock"
        onClick={() => {
          openSparkInTile(pip.appId, { title: pip.title });
          void closeSparkPipWindow();
        }}
        title="吸回分屏"
        aria-label="吸回分屏"
      >
        吸回分屏
      </button>
      <button
        type="button"
        className="spark-pip-strip__btn spark-pip-strip__btn--close"
        onClick={() => void closeSparkPipWindow()}
        title="关闭画中画"
        aria-label="关闭画中画"
      >
        <X size={11} />
      </button>
    </div>
  ) : null;

  if (!island) return pipControlStrip;

  const accent = island.accentHex || 'var(--openbitfun-color-accent-default)';
  const coverUrl = island.coverUrl && island.coverUrl !== failedCoverUrl ? island.coverUrl : undefined;
  const secondaryLine = island.lyricLine?.trim()
    ? island.lyricLine.trim()
    : [island.subtitle, island.timeText].filter(Boolean).join(' · ');
  const bars = island.spectrum && island.spectrum.length > 0
    ? island.spectrum.slice(0, 8)
    : island.playing
      ? [0.35, 0.72, 0.55, 0.9, 0.62, 0.45, 0.78, 0.4]
      : [0.2, 0.2, 0.2, 0.2];

  const handleAction = (actionId: string) => {
    deliverSparkSurfaceAction(island.appId, { action: actionId });
  };

  const handleClose = () => {
    deliverSparkSurfaceAction(island.appId, { action: 'island.close' });
    dismissIsland(island.appId);
  };

  if (island.collapsed) {
    return (
      <>
        <div
          className="spark-island spark-island--collapsed"
          data-testid="spark-island"
          data-spark-id={island.appId}
          style={{ ['--spark-island-accent' as string]: accent }}
        >
          <button
            type="button"
            className="spark-island__pill-trigger"
            onClick={() => setIslandCollapsed(false)}
            title="展开灵动岛"
          >
            {coverUrl ? (
              <img
                src={coverUrl}
                alt=""
                className="spark-island__cover spark-island__cover--mini"
                onError={() => setFailedCoverUrl(coverUrl)}
              />
            ) : (
              <span className={`spark-island__dot${island.playing ? ' is-live' : ''}`} />
            )}
            <span className="spark-island__pill-title">{island.title}</span>
            <span className="spark-island__eq spark-island__eq--mini" aria-hidden="true">
              {bars.slice(0, 4).map((v, idx) => (
                <span
                  key={idx}
                  className="spark-island__eq-bar"
                  style={{ transform: `scaleY(${Math.max(0.25, Math.min(1, v))})` }}
                />
              ))}
            </span>
            <ChevronDown size={12} className="spark-island__chevron" />
          </button>
        </div>
        {pipControlStrip}
      </>
    );
  }

  const actions = island.actions && island.actions.length > 0
    ? island.actions
    : [
        {
          id: 'toggle',
          label: island.playing ? '暂停' : '播放',
          icon: (island.playing ? 'pause' : 'play') as 'pause' | 'play',
          primary: true,
        },
      ];

  return (
    <>
    <div
      className="spark-island"
      data-openbitfun-component="spark-surfaces"
      data-openbitfun-part="island"
      data-testid="spark-island"
      data-spark-id={island.appId}
      style={{ ['--spark-island-accent' as string]: accent }}
      role="region"
      aria-label={`Spark Island: ${island.title}`}
    >
      <div className="spark-island__body" data-openbitfun-component="spark-surfaces" data-openbitfun-part="islandBody">
        <button
          type="button"
          className="spark-island__identity"
          onClick={() => openSparkInStage(island.appId)}
          onContextMenu={(e) => {
            e.preventDefault();
            openSparkInTile(island.appId, { title: island.title });
          }}
          title="点击打开主舞台，右键塞进分屏"
        >
          {coverUrl ? (
            <img
              src={coverUrl}
              alt=""
              className={`spark-island__cover${island.playing ? ' is-live' : ''}`}
              onError={() => setFailedCoverUrl(coverUrl)}
            />
          ) : (
            <span className={`spark-island__orb${island.playing ? ' is-live' : ''}`} />
          )}
          <span className="spark-island__meta">
            <span className="spark-island__title">{island.title}</span>
            {secondaryLine && (
              <span className="spark-island__subtitle">
                {secondaryLine}
              </span>
            )}
          </span>
        </button>

        <div className="spark-island__eq" aria-hidden="true">
          {bars.map((v, idx) => (
            <span
              key={idx}
              className="spark-island__eq-bar"
              style={{ transform: `scaleY(${Math.max(0.2, Math.min(1, v))})` }}
            />
          ))}
        </div>

        <div className="spark-island__controls" data-openbitfun-component="spark-surfaces" data-openbitfun-part="islandControls">
          {actions.map((btn) => (
            <button
              key={btn.id}
              type="button"
              className={`spark-island__btn${btn.primary ? ' is-primary' : ''}`}
              onClick={() => handleAction(btn.id)}
              title={btn.label}
              aria-label={btn.label}
            >
              {renderActionIcon(btn.icon)}
            </button>
          ))}
          <button
            type="button"
            className="spark-island__btn"
            onClick={() => setIslandCollapsed(true)}
            title="收起灵动岛"
            aria-label="收起灵动岛"
          >
            <ChevronUp size={12} />
          </button>
          <button
            type="button"
            className="spark-island__btn spark-island__btn--close"
            onClick={handleClose}
            title="关闭灵动岛"
            aria-label="关闭灵动岛"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {typeof island.progress === 'number' && (
        <div className="spark-island__progress" aria-hidden="true">
          <div
            className="spark-island__progress-fill"
            style={{ transform: `scaleX(${Math.round(island.progress * 100) / 100})` }}
          />
        </div>
      )}
    </div>
    {pipControlStrip}
    </>
  );
};

export default SparkIsland;
