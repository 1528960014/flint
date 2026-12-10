import React, { useCallback, useEffect, useState } from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { isPrismAppearanceId, useAppearance } from '@/infrastructure/appearance';
import { useNotification } from '@/shared/notification-system';
import { HomeFlipCards } from './home/HomeFlipCards';
import { HomeHeatmapPanel } from './home/HomeHeatmapPanel';
import { HomePosterModal } from './home/HomePosterModal';
import { HomeTopologyPanel } from './home/HomeTopologyPanel';
import type { HomeSelection, HomeTimeRange, HomeTooltipState } from './home/homeTelemetryTypes';
import { useHomeTelemetry } from './home/useHomeTelemetry';
import { onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import './home/FlintHomeDashboard.scss';

function detectDocumentThemeMode(fallback: 'dark' | 'light'): 'dark' | 'light' {
  if (typeof document === 'undefined') return fallback;
  const attr = document.documentElement.getAttribute('data-openbitfun-appearance-mode');
  if (attr === 'dark' || attr === 'light') return attr;
  return fallback;
}

const PersonalOverviewScene: React.FC<{ isActive?: boolean }> = ({ isActive = true }) => {
  const { resolvedTimeZone } = useI18n('scenes/personal-overview');
  const { appearances, selectedAppearanceId, select } = useAppearance();
  const { success: notifySuccess } = useNotification();

  const [range, setRange] = useState<HomeTimeRange>('90d');
  const [selection, setSelection] = useState<HomeSelection>(null);
  const [posterOpen, setPosterOpen] = useState(false);
  const [tooltip, setTooltip] = useState<HomeTooltipState | null>(null);

  const activeAppearance = appearances.find((item) => item.id === selectedAppearanceId);
  const themeMode: 'dark' | 'light' =
    activeAppearance?.mode === 'dark' || activeAppearance?.mode === 'light'
      ? activeAppearance.mode
      : detectDocumentThemeMode('dark');

  const { snapshot, refresh } = useHomeTelemetry(range, selection, resolvedTimeZone, isActive);

  useEffect(() => {
    if (!isActive) {
      setTooltip(null);
      setPosterOpen(false);
    }
  }, [isActive]);

  useEffect(() => onSurfaceActivated(() => {
    setSelection(null);
    setTooltip(null);
    setPosterOpen(false);
  }), []);

  const handleSelectNode = useCallback((type: 'agent' | 'channel', id: string) => {
    setTooltip(null);
    setSelection((prev) => (prev && prev.type === type && prev.id === id ? null : { type, id }));
  }, []);

  const handleClearSelection = useCallback(() => {
    setTooltip(null);
    setSelection(null);
  }, []);

  const handleRangeChange = useCallback((nextRange: HomeTimeRange) => {
    setTooltip(null);
    setRange(nextRange);
  }, []);

  const handleToggleTheme = useCallback(() => {
    const targetMode = themeMode === 'dark' ? 'light' : 'dark';
    const candidate =
      appearances.find((item) => item.mode === targetMode && isPrismAppearanceId(item.id))
      ?? appearances.find((item) => item.mode === targetMode);
    if (candidate) {
      void select(candidate.id);
    }
  }, [appearances, select, themeMode]);

  const handleNotify = useCallback((msg: string) => {
    notifySuccess(msg);
  }, [notifySuccess]);

  const computeTooltipPosition = (tip: HomeTooltipState): React.CSSProperties => {
    const pad = 14;
    const estW = 260;
    const estH = 120;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
    let left = tip.x + pad;
    let top = tip.y + pad;
    if (left + estW > vw - 10) left = Math.max(10, tip.x - estW - pad);
    if (top + estH > vh - 10) top = Math.max(10, tip.y - estH - pad);
    return { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` };
  };

  return (
    <div
      className="personal-overview flint-home"
      data-openbitfun-scene="personal-overview"
      data-openbitfun-part="root"
      data-home-mode={themeMode}
      data-testid="flint-home-root"
    >
      <main className="flint-home__stage">
        <div className="flint-home__grid">
          {/* Left 56% Hero: Heatmap Constellation + Twin 3D Flip Cards */}
          <div className="flint-home__left-column">
            <HomeHeatmapPanel
              snapshot={snapshot}
              range={range}
              themeMode={themeMode}
              onRangeChange={handleRangeChange}
              onClearSelection={handleClearSelection}
              onOpenPoster={() => setPosterOpen(true)}
              onToggleTheme={handleToggleTheme}
              onRetry={refresh}
              onTooltipChange={setTooltip}
            />
            <HomeFlipCards snapshot={snapshot} />
          </div>

          {/* Right 44% Full-Height: Figurine Pedestals x Compute Channel Optical Flow */}
          <HomeTopologyPanel
            snapshot={snapshot}
            selection={selection}
            themeMode={themeMode}
            isActive={isActive}
            onSelectNode={handleSelectNode}
            onClearSelection={handleClearSelection}
            onTooltipChange={setTooltip}
          />
        </div>
      </main>

      {tooltip?.visible && (
        <div
          className="flint-home__floating-tip"
          style={computeTooltipPosition(tooltip)}
          role="tooltip"
        >
          <div className={`flint-home__tip-title${tooltip.monoTitle ? ' flint-home__mono' : ''}`}>
            {tooltip.dotColor && (
              <span className="flint-home__back-dot" style={{ background: tooltip.dotColor }} />
            )}
            <span>{tooltip.title}</span>
          </div>
          {tooltip.rows.map((row) => (
            <div className="flint-home__tip-row" key={row.label}>
              <span>{row.label}</span>
              <strong className={row.mono ? 'flint-home__num' : undefined}>{row.value}</strong>
            </div>
          ))}
        </div>
      )}

      <HomePosterModal
        open={posterOpen && !snapshot.loading && !snapshot.errorStatus}
        snapshot={snapshot}
        onClose={() => setPosterOpen(false)}
        onNotify={handleNotify}
      />
    </div>
  );
};

export default PersonalOverviewScene;
