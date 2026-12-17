import React, { useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { formatVibeTokens } from './homeFormat';
import type { HomeTelemetrySnapshot, HomeTimeRange, HomeTrendBarPoint } from './homeTelemetryTypes';

export const HOME_TREND_RANGES: readonly HomeTimeRange[] = ['today', '7d', '30d', '90d', 'all'] as const;

/** Locale key per trend range — labels resolve through the scene bundle. */
export const HOME_TREND_RANGE_LABEL_KEYS: Record<HomeTimeRange, string> = {
  today: 'home.trend.rangeToday',
  '7d': 'home.trend.range7d',
  '30d': 'home.trend.range30d',
  '90d': 'home.trend.range90d',
  all: 'home.trend.rangeAll',
};

export interface VibeTrendChartCardProps {
  snapshot: HomeTelemetrySnapshot;
  range: HomeTimeRange;
  locale: string;
  /** Unique scope key (surface + selection + range) so pinned/hovered keys reset cleanly (P1-22). */
  contextKey: string;
  /** When viewing a quota-only virtual source with no ledger records in this window (P0-05). */
  emptyScopeNotice?: {
    title: string;
    description: string;
    actionLabel: string;
    onAction: () => void;
  } | null;
  onRangeChange: (range: HomeTimeRange) => void;
  onOpenModels?: () => void;
}

export const VibeTrendChartCard: React.FC<VibeTrendChartCardProps> = ({
  snapshot,
  range,
  locale,
  contextKey,
  emptyScopeNotice,
  onRangeChange,
  onOpenModels,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [pinnedKey, setPinnedKey] = useState<string | null>(null);

  // Reset stale interaction state whenever scope/range/surface changes (P1-22)
  useEffect(() => {
    setHoveredKey(null);
    setPinnedKey(null);
  }, [contextKey]);

  const bars = snapshot.trendBars;
  const ready = !snapshot.loading && !snapshot.errorStatus;

  const { maxVal, avgVal, peakKey } = useMemo(() => {
    let max = 0;
    let pKey: string | null = null;
    let sum = 0;
    let elapsedCount = 0;
    for (const b of bars) {
      if (b.total > max) {
        max = b.total;
        pKey = b.key;
      }
      if (!b.isFuture) {
        sum += b.total;
        elapsedCount += 1;
      }
    }
    return {
      maxVal: Math.max(max, 1),
      avgVal: elapsedCount > 0 ? sum / elapsedCount : 0,
      peakKey: pKey,
    };
  }, [bars]);

  const activeBar: HomeTrendBarPoint | null = useMemo(() => {
    if (hoveredKey) {
      const found = bars.find((b) => b.key === hoveredKey);
      if (found) return found;
    }
    if (pinnedKey) {
      const found = bars.find((b) => b.key === pinnedKey);
      if (found) return found;
    }
    if (peakKey) {
      const found = bars.find((b) => b.key === peakKey);
      if (found) return found;
    }
    return bars.length > 0 ? bars[bars.length - 1] : null;
  }, [bars, hoveredKey, pinnedKey, peakKey]);

  const hoveredIdx = useMemo(
    () => (hoveredKey ? bars.findIndex((b) => b.key === hoveredKey) : -1),
    [bars, hoveredKey],
  );
  const hoveredBar = hoveredIdx >= 0 ? bars[hoveredIdx] : null;

  const count = Math.max(1, bars.length);
  // Exact true-scale average line height (P1-09); only the pill visually stays in bounds
  const avgBottomPct = avgVal > 0 ? Math.max(0, Math.min(100, (avgVal / maxVal) * 100)) : null;

  const hoverDeltaPct = useMemo(() => {
    if (!hoveredBar || avgVal <= 0) return null;
    return Math.round(((hoveredBar.total - avgVal) / avgVal) * 100);
  }, [hoveredBar, avgVal]);

  // Adaptive edge alignment prevents right/left clipping at narrow widths (V03)
  const hoverPosition = useMemo(() => {
    if (hoveredIdx < 0 || count <= 0) return { align: 'center' as const, leftPct: 50 };
    const pct = ((hoveredIdx + 0.5) / count) * 100;
    if (pct <= 24) return { align: 'left' as const, leftPct: Math.max(0, pct - 4) };
    if (pct >= 76) return { align: 'right' as const, leftPct: Math.min(100, pct + 4) };
    return { align: 'center' as const, leftPct: pct };
  }, [hoveredIdx, count]);

  const totalFmt = ready ? formatVibeTokens(snapshot.focusTotal, locale) : '—';
  const cacheHitLabel =
    ready && snapshot.cacheHitPct != null
      ? `${Number.isInteger(snapshot.cacheHitPct) ? snapshot.cacheHitPct : snapshot.cacheHitPct.toFixed(1)}%`
      : '—';
  const cacheTone =
    snapshot.cacheHitPct == null
      ? 'hit-low'
      : snapshot.cacheHitPct >= 75
        ? 'hit-high'
        : snapshot.cacheHitPct >= 40
          ? 'hit-mid'
          : 'hit-low';

  const avgUnitPrefix = t(
    range === 'today'
      ? 'home.trend.hourAvg'
      : range === 'all'
        ? 'home.trend.monthAvg'
        : range === '90d'
          ? 'home.trend.weekAvg'
          : 'home.trend.dayAvg',
  );
  const barMaxWidth = count <= 8 ? 34 : count <= 14 ? 22 : count <= 25 ? 14 : 11;

  // Choose well-spaced X-axis tick indices so labels never collide or truncate (V02)
  const visibleLabelIndices = useMemo(() => {
    if (count <= 8) return bars.map((_, i) => i);
    const desiredTicks = count <= 14 ? 7 : 6;
    const step = Math.max(1, Math.round((count - 1) / (desiredTicks - 1)));
    const set = new Set<number>([0, count - 1]);
    for (let i = step; i < count - 1; i += step) {
      if (count - 1 - i >= Math.max(2, Math.floor(step * 0.6))) {
        set.add(i);
      }
    }
    return [...set].sort((a, b) => a - b);
  }, [bars, count]);

  const handleStageKeyDown = (ev: React.KeyboardEvent) => {
    if (ev.key === 'Escape') {
      setHoveredKey(null);
      setPinnedKey(null);
    }
  };

  return (
    <article className="vb-card vb-analytics-card" data-testid="flint-home-analytics-card">
      <div className="vb-card-head">
        <div className="vb-analytics-head-left">
          <h2 className="vb-card-title">{t('home.trend.title')}</h2>
          <span className="vb-scope-badge" title={snapshot.focusLabel ?? t('home.trend.allSources')}>
            {emptyScopeNotice ? t('home.trend.quotaOnlyBadge') : snapshot.focusLabel ?? t('home.trend.allSources')}
          </span>
        </div>

        <div className="vb-range-pills" role="group" aria-label={t('home.trend.rangeAria')}>
          {HOME_TREND_RANGES.map((item) => (
            <button
              key={item}
              type="button"
              className={`vb-range-btn${range === item ? ' is-active' : ''}`}
              data-testid={`flint-home-range-${item}`}
              aria-pressed={range === item}
              onClick={() => onRangeChange(item)}
            >
              {t(HOME_TREND_RANGE_LABEL_KEYS[item])}
            </button>
          ))}
        </div>
      </div>

      {emptyScopeNotice ? (
        <div className="vb-scope-empty-box" data-testid="flint-home-virtual-empty">
          <strong className="vb-scope-empty-title">{emptyScopeNotice.title}</strong>
          <p className="vb-scope-empty-desc">{emptyScopeNotice.description}</p>
          <button type="button" className="vb-cta-btn" onClick={emptyScopeNotice.onAction}>
            {emptyScopeNotice.actionLabel}
          </button>
        </div>
      ) : (
        <>
          <div className="vb-chart-subbar">
            <div className="vb-chart-legend-left">
              <span className="vb-legend-sq" aria-hidden="true" />
              <span className="vb-chart-metric-name">{t('home.trend.localUsage')}</span>
              <span className="vb-chart-hero-total" data-testid="flint-home-total-tokens">
                {totalFmt}
              </span>
              <span className="vb-chart-metric-chip">
                {ready ? t('home.trend.requests', { count: snapshot.requests.toLocaleString('en-US') }) : t('home.trend.loading')}
              </span>
              {ready && snapshot.sessions != null && snapshot.sessions > 0 ? (
                <span className="vb-chart-metric-chip">
                  {t('home.trend.sessions', { count: snapshot.sessions })}
                </span>
              ) : null}
              {ready && snapshot.cacheHitQuality === 'partial' ? (
                <span
                  className="vb-chart-metric-chip"
                  title={
                    snapshot.cacheCoveragePct != null
                      ? t('home.trend.cacheCoverageTitle', { percent: snapshot.cacheCoveragePct })
                      : t('home.trend.cachePartialTitle')
                  }
                >
                  {snapshot.cacheCoveragePct != null
                    ? t('home.trend.cacheCoverage', { percent: snapshot.cacheCoveragePct })
                    : t('home.trend.cachePartial')}
                </span>
              ) : null}
            </div>
            <div className="vb-chart-selected-readout">
              {ready && activeBar
                ? `${activeBar.fullLabel} · ${formatVibeTokens(activeBar.total, locale)}`
                : '—'}
            </div>
          </div>

          {/* Zero-distortion pure HTML/CSS Capsule Bar Chart */}
          <div
            className="vb-chart-stage"
            onMouseLeave={() => setHoveredKey(null)}
            onKeyDown={handleStageKeyDown}
          >
            <div className="vb-chart-yaxis" aria-hidden="true">
              <span>{ready && maxVal > 1 ? formatVibeTokens(maxVal, locale) : '—'}</span>
              <span>{ready && maxVal > 1 ? formatVibeTokens(maxVal * 0.5, locale) : ''}</span>
              <span>0</span>
            </div>

            <div className="vb-chart-plot-wrap">
              <div className="vb-chart-plot">
                <div className="vb-chart-gridline is-top" aria-hidden="true" />
                <div className="vb-chart-gridline is-mid" aria-hidden="true" />
                <div className="vb-chart-gridline is-base" aria-hidden="true" />

                {/* True-scale average dashed line */}
                {ready && avgBottomPct !== null && avgVal > 0 ? (
                  <div
                    className="vb-chart-avg-layer"
                    style={{ bottom: `${avgBottomPct}%` }}
                    aria-hidden="true"
                  >
                    <span
                      className={`vb-chart-avg-pill-html${avgBottomPct > 84 ? ' is-below' : ''}`}
                    >
                      {`${avgUnitPrefix} ${formatVibeTokens(avgVal, locale)}`}
                    </span>
                  </div>
                ) : null}

                {/* Capsule bars grid */}
                <div
                  className="vb-chart-bars-grid"
                  style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
                  role="group"
                  aria-label={t('home.trend.barsAria')}
                >
                  {bars.map((bar) => {
                    const ratio = ready && bar.total > 0 ? bar.total / maxVal : 0;
                    const heightPct = ratio > 0 ? Math.min(100, ratio * 100) : 0;
                    const isHighlighted =
                      (hoveredKey !== null && hoveredKey === bar.key)
                      || (hoveredKey === null && pinnedKey !== null && pinnedKey === bar.key)
                      || (hoveredKey === null && pinnedKey === null && peakKey === bar.key && bar.total > 0);

                    return (
                      <button
                        key={bar.key}
                        type="button"
                        className={`vb-bar-col${isHighlighted ? ' is-selected' : ''}`}
                        aria-label={`${bar.fullLabel}: ${formatVibeTokens(bar.total, locale)}`}
                        aria-pressed={pinnedKey === bar.key}
                        onMouseEnter={() => setHoveredKey(bar.key)}
                        onFocus={() => setHoveredKey(bar.key)}
                        onBlur={() => setHoveredKey((prev) => (prev === bar.key ? null : prev))}
                        onClick={() => setPinnedKey((prev) => (prev === bar.key ? null : bar.key))}
                      >
                        <span
                          className={`vb-bar-capsule${
                            bar.total <= 0
                              ? ' is-zero'
                              : isHighlighted
                                ? ' is-accent'
                                : ' is-hatched'
                          }`}
                          style={{
                            height: bar.total > 0 ? `${heightPct}%` : '2px',
                            minHeight: bar.total > 0 ? '4px' : '2px',
                            maxWidth: `${barMaxWidth}px`,
                          }}
                        />
                      </button>
                    );
                  })}
                </div>

                {/* Edge-aware Gliding Hover Card (V03: never clipped!) */}
                {ready && hoveredBar ? (
                  <div
                    className={`vb-hover-card is-visible is-align-${hoverPosition.align}`}
                    style={
                      hoverPosition.align === 'right'
                        ? { right: `${Math.max(0, 100 - hoverPosition.leftPct)}%` }
                        : { left: `${hoverPosition.leftPct}%` }
                    }
                    role="tooltip"
                  >
                    <div className="vb-chc-head">
                      <span className="vb-chc-title">{hoveredBar.fullLabel}</span>
                      {hoveredBar.key === peakKey && hoveredBar.total > 0 ? (
                        <span className="vb-chc-pill is-peak">{t('home.trend.peak')}</span>
                      ) : hoveredBar.isToday ? (
                        <span className="vb-chc-pill">{t('home.trend.current')}</span>
                      ) : null}
                    </div>

                    <div className="vb-chc-val-row">
                      <span className="vb-chc-val">
                        {formatVibeTokens(hoveredBar.total, locale)}
                      </span>
                      {hoverDeltaPct !== null ? (
                        <span className={`vb-chc-delta${hoverDeltaPct > 0 ? ' is-up' : ''}`}>
                          {t('home.trend.vsAvg', { delta: hoverDeltaPct >= 0 ? `+${hoverDeltaPct}` : `${hoverDeltaPct}` })}
                        </span>
                      ) : null}
                    </div>

                    {hoveredBar.cacheHitRate !== null ? (
                      <div className="vb-chc-cache-block">
                        <div className="vb-chc-cache-row">
                          <span className="vb-chc-cache-lbl">
                            {t('home.trend.cacheHit')}{hoveredBar.cacheHitQuality === 'partial'
                              ? hoveredBar.cacheCoveragePct != null
                                ? t('home.trend.coverageTag', { percent: hoveredBar.cacheCoveragePct })
                                : t('home.trend.partialTag')
                              : ''}
                          </span>
                          <span
                            className={`vb-chc-cache-val ${
                              hoveredBar.cacheHitRate >= 0.75
                                ? 'hit-high'
                                : hoveredBar.cacheHitRate >= 0.4
                                  ? 'hit-mid'
                                  : ''
                            }`}
                          >
                            {(hoveredBar.cacheHitRate * 100).toFixed(1)}%
                          </span>
                        </div>
                        <div className="vb-chc-bar-track">
                          <div
                            className={`vb-chc-bar-fill ${
                              hoveredBar.cacheHitRate >= 0.75
                                ? 'hit-high'
                                : hoveredBar.cacheHitRate >= 0.4
                                  ? 'hit-mid'
                                  : ''
                            }`}
                            style={{ width: `${Math.round(hoveredBar.cacheHitRate * 100)}%` }}
                          />
                        </div>
                      </div>
                    ) : null}

                    <div className="vb-chc-stats">
                      {hoveredBar.input != null && hoveredBar.output != null ? (
                        <>
                          <div className="vb-chc-stat-row">
                            <span>{t('home.trend.input')} <strong>{formatVibeTokens(hoveredBar.input, locale)}</strong></span>
                            <span>{t('home.trend.output')} <strong>{formatVibeTokens(hoveredBar.output, locale)}</strong></span>
                          </div>
                          {(hoveredBar.cacheRead ?? 0) > 0 || (hoveredBar.cacheWrite ?? 0) > 0 ? (
                            <div className="vb-chc-stat-row">
                              <span>{t('home.trend.cacheRead')} <strong>{formatVibeTokens(hoveredBar.cacheRead ?? 0, locale)}</strong></span>
                              <span>{t('home.trend.cacheWrite')} <strong>{formatVibeTokens(hoveredBar.cacheWrite ?? 0, locale)}</strong></span>
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <div className="vb-chc-stat-row">
                          <span>{t('home.trend.totalOnly')}</span>
                        </div>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Unconstrained absolute-positioned X-axis ticks (V02: zero truncation!) */}
              <div className="vb-chart-xaxis-abs" aria-hidden="true">
                {visibleLabelIndices.map((idx) => {
                  const bar = bars[idx];
                  if (!bar) return null;
                  const pct = ((idx + 0.5) / count) * 100;
                  const isFirst = idx === 0 && count > 8;
                  const isLast = idx === count - 1 && count > 8;
                  const isHighlighted = activeBar?.key === bar.key;
                  return (
                    <span
                      key={bar.key}
                      className={`vb-chart-xlabel-abs${
                        isFirst ? ' is-start' : isLast ? ' is-end' : ''
                      }${isHighlighted ? ' is-selected' : bar.isToday ? ' is-today' : ''}`}
                      style={
                        isFirst
                          ? { left: '0%' }
                          : isLast
                            ? { right: '0%' }
                            : { left: `${pct}%` }
                      }
                    >
                      {bar.label}
                    </span>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Bottom 4-up Mini Metric Pills (responsive 2x2 under container query - V04) */}
          <div className="vb-mini-pills-grid">
            <div className="vb-mini-pill">
              <span className="vb-mini-pill-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                  <path d="M8 12.5V3.5M4.5 7L8 3.5L11.5 7" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              <div className="vb-mini-pill-copy">
                <span className="vb-mini-pill-lbl">{t('home.trend.newInput')}</span>
                <span className="vb-mini-pill-val">
                  {ready ? formatVibeTokens(snapshot.input, locale) : '—'}
                </span>
              </div>
            </div>

            <div className="vb-mini-pill">
              <span className="vb-mini-pill-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                  <path d="M8 3.5V12.5M4.5 9L8 12.5L11.5 9" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              <div className="vb-mini-pill-copy">
                <span className="vb-mini-pill-lbl">{t('home.trend.outputLabel')}</span>
                <span className="vb-mini-pill-val">
                  {ready ? formatVibeTokens(snapshot.output, locale) : '—'}
                </span>
              </div>
            </div>

            <div className="vb-mini-pill">
              <span className="vb-mini-pill-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                  <path d="M8 2.6a4.1 4.1 0 0 1 2.5 7.35V11.5a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V9.95A4.1 4.1 0 0 1 8 2.6ZM6.4 14h3.2" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              <div className="vb-mini-pill-copy">
                <span className="vb-mini-pill-lbl">{t('home.trend.cacheWriteLabel')}</span>
                <span className="vb-mini-pill-val">
                  {ready ? formatVibeTokens(snapshot.cacheWrite, locale) : '—'}
                </span>
              </div>
            </div>

            <button
              type="button"
              className="vb-mini-pill is-featured"
              data-testid="flint-home-cache-pill"
              onClick={onOpenModels}
              title={
                snapshot.unknownCacheInput && snapshot.unknownCacheInput > 0
                  ? t('home.trend.unknownCacheTitle', { tokens: formatVibeTokens(snapshot.unknownCacheInput, locale) })
                  : t('home.trend.openModelsTitle')
              }
            >
              <span className="vb-mini-pill-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                  <ellipse cx="8" cy="4.2" rx="4.8" ry="1.8" stroke="currentColor" strokeWidth="1.45" />
                  <path d="M3.2 4.2v7.6c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8V4.2M3.2 8c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8" stroke="currentColor" strokeWidth="1.45" />
                </svg>
              </span>
              <div className="vb-mini-pill-copy">
                <span className="vb-mini-pill-lbl">{t('home.trend.cacheReadLabel')}</span>
                <span className="vb-mini-pill-val-row">
                  <span className="vb-mini-pill-val">
                    {ready ? formatVibeTokens(snapshot.cacheRead, locale) : '—'}
                  </span>
                  <span className={`vb-mini-pill-hit ${cacheTone}`} data-testid="flint-home-cache-pct">
                    {cacheHitLabel}
                  </span>
                </span>
              </div>
            </button>
          </div>
        </>
      )}
    </article>
  );
};
