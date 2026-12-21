import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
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

export type TrendChartStyle = 'spline' | 'spectrum' | 'pin';

const CHART_STYLE_STORAGE_KEY = 'flint.home.trendChartStyle';
const DEFAULT_WIDTH = 640;
const DEFAULT_HEIGHT = 196;

function readStoredChartStyle(): TrendChartStyle {
  if (typeof window === 'undefined') return 'spline';
  try {
    const raw = window.localStorage.getItem(CHART_STYLE_STORAGE_KEY);
    if (raw === 'spline' || raw === 'spectrum' || raw === 'pin') return raw;
  } catch {
    // Ignore storage quota/access errors
  }
  return 'spline';
}

function writeStoredChartStyle(style: TrendChartStyle): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CHART_STYLE_STORAGE_KEY, style);
  } catch {
    // Ignore storage quota/access errors
  }
}

interface Pt {
  x: number;
  y: number;
}

function smoothCubicPath(pts: Pt[]): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

export interface VibeTrendChartCardProps {
  snapshot: HomeTelemetrySnapshot;
  range: HomeTimeRange;
  locale: string;
  /** Unique scope key (surface + selection + range) so scrubbing resets cleanly (P1-22). */
  contextKey: string;
  /** When viewing a quota-only virtual source with no ledger records in this window (P0-05). */
  emptyScopeNotice?: {
    title: string;
    description: string;
    actionLabel: string;
    onAction: () => void;
  } | null;
  onRangeChange?: (range: HomeTimeRange) => void;
  onOpenModels?: () => void;
}

export const VibeTrendChartCard: React.FC<VibeTrendChartCardProps> = ({
  snapshot,
  range,
  locale,
  contextKey,
  emptyScopeNotice,
  onOpenModels,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const rawUid = useId();
  const uid = rawUid.replace(/:/g, '');
  const silkFillId = `vb-silk-fill-${uid}`;
  const silkDimId = `vb-silk-dim-${uid}`;
  const clipLeftId = `vb-clip-l-${uid}`;
  const clipRightId = `vb-clip-r-${uid}`;

  const [chartStyle, setChartStyle] = useState<TrendChartStyle>(readStoredChartStyle);
  const [scrubIdx, setScrubIdx] = useState<number>(-1);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({
    w: DEFAULT_WIDTH,
    h: DEFAULT_HEIGHT,
  });

  const stageWrapRef = useRef<HTMLDivElement | null>(null);

  // Reset scrubbing whenever scope/range/surface changes (P1-22)
  useEffect(() => {
    setScrubIdx(-1);
  }, [contextKey]);

  // 1:1 true-pixel SVG sizing driven by ResizeObserver (never distorts circles!)
  useEffect(() => {
    const el = stageWrapRef.current;
    if (!el) return undefined;

    const update = () => {
      const rectW = Math.round(el.clientWidth);
      const rectH = Math.round(el.clientHeight);
      if (rectW > 0 && rectH > 0) {
        setStageSize((prev) => (prev.w === rectW && prev.h === rectH ? prev : { w: rectW, h: rectH }));
      }
    };
    update();

    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [emptyScopeNotice]);

  const handleStyleChange = useCallback((next: TrendChartStyle) => {
    setChartStyle(next);
    writeStoredChartStyle(next);
  }, []);

  const bars = snapshot.trendBars;
  const n = bars.length;
  const ready = !snapshot.loading && !snapshot.errorStatus;

  const { maxVal, avgVal } = useMemo(() => {
    let max = 0;
    let sum = 0;
    let elapsedCount = 0;
    for (const b of bars) {
      if (b.total > max) max = b.total;
      if (!b.isFuture) {
        sum += b.total;
        elapsedCount += 1;
      }
    }
    return {
      maxVal: Math.max(max * 1.12, 1),
      avgVal: elapsedCount > 0 ? sum / elapsedCount : 0,
    };
  }, [bars]);

  const isScrubbing = ready && scrubIdx >= 0 && scrubIdx < n;
  const scrubbedBar: HomeTrendBarPoint | null = isScrubbing ? bars[scrubIdx] : null;

  const pad = { top: 26, right: 48, bottom: 26, left: 4 };
  const W = Math.max(240, stageSize.w);
  const H = Math.max(168, stageSize.h);
  const plotW = Math.max(1, W - pad.left - pad.right);
  const plotH = Math.max(1, H - pad.top - pad.bottom);
  const baseY = pad.top + plotH;

  const xOfLine = useCallback(
    (i: number) => pad.left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW),
    [n, pad.left, plotW],
  );
  const xOfSlot = useCallback(
    (i: number) => pad.left + ((i + 0.5) / Math.max(1, n)) * plotW,
    [n, pad.left, plotW],
  );
  const yOf = useCallback(
    (v: number) => baseY - (Math.max(0, v) / maxVal) * plotH,
    [baseY, maxVal, plotH],
  );

  const chartGeometry = useMemo(() => {
    if (n === 0) {
      return {
        ptsTotal: [] as Pt[],
        ptsCached: [] as Pt[],
        hasCachedLine: false,
        lineD: '',
        areaD: '',
        subD: '',
      };
    }
    const ptsTotal = bars.map((b, i) => ({ x: xOfLine(i), y: yOf(b.total) }));
    const hasCachedLine = bars.some((b) => (b.cacheRead ?? 0) > 0);
    const ptsCached = hasCachedLine
      ? bars.map((b, i) => ({ x: xOfLine(i), y: yOf(b.cacheRead ?? 0) }))
      : [];
    const lineD = smoothCubicPath(ptsTotal);
    const areaD = lineD
      ? `${lineD} L ${ptsTotal[ptsTotal.length - 1].x.toFixed(2)} ${baseY.toFixed(2)} L ${ptsTotal[0].x.toFixed(2)} ${baseY.toFixed(2)} Z`
      : '';
    const subD = hasCachedLine ? smoothCubicPath(ptsCached) : '';
    return { ptsTotal, ptsCached, hasCachedLine, lineD, areaD, subD };
  }, [bars, n, xOfLine, yOf, baseY]);

  const visibleLabelIndices = useMemo(() => {
    if (n === 0) return [];
    if (n <= 7) return bars.map((_, i) => i);
    const desiredTicks = n <= 14 ? 7 : 5;
    const step = Math.max(1, Math.round((n - 1) / (desiredTicks - 1)));
    const set = new Set<number>([0, n - 1]);
    for (let i = step; i < n - 1; i += step) {
      if (n - 1 - i >= Math.max(2, Math.floor(step * 0.55))) {
        set.add(i);
      }
    }
    return [...set].sort((a, b) => a - b);
  }, [bars, n]);

  const resolveIndexFromClientX = useCallback(
    (clientX: number) => {
      const el = stageWrapRef.current;
      if (!el || n === 0) return -1;
      const rect = el.getBoundingClientRect();
      const relX = Math.max(0, Math.min(plotW, clientX - rect.left - pad.left));
      if (chartStyle === 'spline') {
        return n <= 1 ? 0 : Math.max(0, Math.min(n - 1, Math.round((relX / plotW) * (n - 1))));
      }
      return Math.max(0, Math.min(n - 1, Math.floor((relX / plotW) * n)));
    },
    [chartStyle, n, pad.left, plotW],
  );

  const handlePointerMove = useCallback(
    (ev: React.PointerEvent<HTMLDivElement>) => {
      if (!ready || n === 0) return;
      const idx = resolveIndexFromClientX(ev.clientX);
      if (idx !== scrubIdx) setScrubIdx(idx);
    },
    [ready, n, resolveIndexFromClientX, scrubIdx],
  );

  const handlePointerLeave = useCallback(() => {
    if (scrubIdx !== -1) setScrubIdx(-1);
  }, [scrubIdx]);

  const handleStageKeyDown = useCallback(
    (ev: React.KeyboardEvent<HTMLDivElement>) => {
      if (!ready || n === 0) return;
      if (ev.key === 'Escape') {
        setScrubIdx(-1);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        setScrubIdx((prev) => (prev < 0 ? 0 : Math.min(n - 1, prev + 1)));
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        setScrubIdx((prev) => (prev < 0 ? n - 1 : Math.max(0, prev - 1)));
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        setScrubIdx(0);
      } else if (ev.key === 'End') {
        ev.preventDefault();
        setScrubIdx(n - 1);
      }
    },
    [ready, n],
  );

  const avgUnitPrefix = t(
    range === 'today'
      ? 'home.trend.hourAvg'
      : range === 'all'
        ? 'home.trend.monthAvg'
        : range === '90d'
          ? 'home.trend.weekAvg'
          : 'home.trend.dayAvg',
  );

  const rangeHeadline = t(
    range === 'today'
      ? 'home.rangeShort.today'
      : range === '7d'
        ? 'home.rangeShort.7d'
        : range === '30d'
          ? 'home.rangeShort.30d'
          : range === '90d'
            ? 'home.rangeShort.90d'
            : 'home.rangeShort.all',
  );

  // In-place readout values: live bucket during scrub, period summary otherwise
  const heroValueText = !ready
    ? '—'
    : scrubbedBar
      ? formatVibeTokens(scrubbedBar.total, locale)
      : formatVibeTokens(snapshot.focusTotal, locale);

  const scrubDeltaPct =
    scrubbedBar && avgVal > 0
      ? Math.round(((scrubbedBar.total - avgVal) / avgVal) * 100)
      : null;

  const footIn = !ready
    ? '—'
    : scrubbedBar
      ? (scrubbedBar.input != null ? formatVibeTokens(scrubbedBar.input, locale) : '—')
      : formatVibeTokens(snapshot.input, locale);

  const footOut = !ready
    ? '—'
    : scrubbedBar
      ? (scrubbedBar.output != null ? formatVibeTokens(scrubbedBar.output, locale) : '—')
      : formatVibeTokens(snapshot.output, locale);

  const footCacheRead = !ready
    ? '—'
    : scrubbedBar
      ? (scrubbedBar.cacheRead != null ? formatVibeTokens(scrubbedBar.cacheRead, locale) : '—')
      : formatVibeTokens(snapshot.cacheRead, locale);

  const cacheHitLabel = !ready
    ? '—'
    : scrubbedBar
      ? (scrubbedBar.cacheHitRate != null
        ? `${(scrubbedBar.cacheHitRate * 100).toFixed(scrubbedBar.cacheHitRate >= 0.995 ? 0 : 1)}%`
        : '—')
      : (snapshot.cacheHitPct != null
        ? `${Number.isInteger(snapshot.cacheHitPct) ? snapshot.cacheHitPct : snapshot.cacheHitPct.toFixed(1)}%`
        : '—');

  const isPartialCache = scrubbedBar
    ? scrubbedBar.cacheHitQuality === 'partial'
    : snapshot.cacheHitQuality === 'partial';

  const footFourthLabel = scrubbedBar
    ? t('home.trend.bucketShare')
    : avgUnitPrefix;

  const footFourthValue = !ready
    ? '—'
    : scrubbedBar
      ? (snapshot.focusTotal > 0 ? `${((scrubbedBar.total / snapshot.focusTotal) * 100).toFixed(1)}%` : '0%')
      : formatVibeTokens(avgVal, locale);

  const activeX = isScrubbing
    ? (chartStyle === 'spline' ? chartGeometry.ptsTotal[scrubIdx]?.x ?? 0 : xOfSlot(scrubIdx))
    : 0;
  const activeY = isScrubbing ? chartGeometry.ptsTotal[scrubIdx]?.y ?? baseY : baseY;
  const avgY = yOf(avgVal);

  return (
    <article className="vb-card vb-trend-card" data-testid="flint-home-analytics-card">
      <div className="vb-trend-header">
        <div className="vb-hero-left">
          <div className="vb-hero-scope" data-testid="flint-home-trend-scope">
            {emptyScopeNotice ? (
              <span>{t('home.trend.quotaOnlyBadge')}</span>
            ) : scrubbedBar ? (
              <>
                <strong>{scrubbedBar.fullLabel}</strong>
                <span aria-hidden="true">·</span>
                {scrubDeltaPct !== null ? (
                  <span className={`vb-hero-badge${scrubDeltaPct >= 0 ? ' is-up' : ''}`}>
                    {t('home.trend.vsAvg', { delta: scrubDeltaPct >= 0 ? `+${scrubDeltaPct}` : `${scrubDeltaPct}` })}
                  </span>
                ) : null}
              </>
            ) : (
              <>
                <span>{snapshot.focusLabel ? `${snapshot.focusLabel} · ${rangeHeadline}` : rangeHeadline}</span>
                {ready && avgVal > 0 ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="vb-hero-badge">
                      {`${avgUnitPrefix} ${formatVibeTokens(avgVal, locale)}`}
                    </span>
                  </>
                ) : null}
                {ready && isPartialCache ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span
                      className="vb-hero-badge is-warn"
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
                  </>
                ) : null}
              </>
            )}
          </div>
          <div className="vb-hero-metric">
            <span className="vb-hero-num" data-testid="flint-home-total-tokens">
              {heroValueText}
            </span>
            <span className="vb-hero-unit">tokens</span>
          </div>
        </div>

        <div className="vb-style-picker" role="group" aria-label={t('home.trend.styleAria')}>
          <button
            type="button"
            className={`vb-style-btn${chartStyle === 'spline' ? ' is-active' : ''}`}
            data-testid="flint-home-chart-style-spline"
            aria-pressed={chartStyle === 'spline'}
            onClick={() => handleStyleChange('spline')}
          >
            {t('home.trend.styleSpline')}
          </button>
          <button
            type="button"
            className={`vb-style-btn${chartStyle === 'spectrum' ? ' is-active' : ''}`}
            data-testid="flint-home-chart-style-spectrum"
            aria-pressed={chartStyle === 'spectrum'}
            onClick={() => handleStyleChange('spectrum')}
          >
            {t('home.trend.styleSpectrum')}
          </button>
          <button
            type="button"
            className={`vb-style-btn${chartStyle === 'pin' ? ' is-active' : ''}`}
            data-testid="flint-home-chart-style-pin"
            aria-pressed={chartStyle === 'pin'}
            onClick={() => handleStyleChange('pin')}
          >
            {t('home.trend.stylePin')}
          </button>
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
          <div
            ref={stageWrapRef}
            className="vb-svg-stage-wrap"
            tabIndex={0}
            role="img"
            aria-label={t('home.trend.barsAria')}
            data-testid="flint-home-chart-stage"
            data-chart-style={chartStyle}
            onPointerMove={handlePointerMove}
            onPointerLeave={handlePointerLeave}
            onBlur={handlePointerLeave}
            onKeyDown={handleStageKeyDown}
          >
            {isScrubbing && scrubbedBar ? (
              <div
                className="vb-scrub-tag is-visible"
                data-testid="flint-home-scrub-tag"
                style={{ left: `${Math.min(W - 56, Math.max(46, activeX))}px` }}
              >
                {scrubbedBar.label}
              </div>
            ) : null}

            <svg
              className="vb-svg-stage"
              viewBox={`0 0 ${W} ${H}`}
              width={W}
              height={H}
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={silkFillId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" className="vb-chart-stop-accent" stopOpacity="0.24" />
                  <stop offset="78%" className="vb-chart-stop-accent" stopOpacity="0.03" />
                  <stop offset="100%" className="vb-chart-stop-accent" stopOpacity="0" />
                </linearGradient>
                <linearGradient id={silkDimId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" className="vb-chart-stop-accent" stopOpacity="0.06" />
                  <stop offset="100%" className="vb-chart-stop-accent" stopOpacity="0" />
                </linearGradient>
                {isScrubbing && chartStyle === 'spline' ? (
                  <>
                    <clipPath id={clipLeftId}>
                      <rect x={pad.left - 4} y={0} width={Math.max(0, activeX - pad.left + 4)} height={H} />
                    </clipPath>
                    <clipPath id={clipRightId}>
                      <rect x={activeX} y={0} width={Math.max(0, W - activeX)} height={H} />
                    </clipPath>
                  </>
                ) : null}
              </defs>

              {/* Horizontal guide lines & Y-axis ticks */}
              {[0, 0.5, 1].map((ratio) => {
                const gy = baseY - ratio * plotH;
                const valStr = !ready || (ratio > 0 && maxVal <= 1)
                  ? ''
                  : ratio === 0
                    ? '0'
                    : formatVibeTokens(maxVal * ratio, locale);
                return (
                  <React.Fragment key={ratio}>
                    <line
                      x1={pad.left}
                      y1={gy.toFixed(1)}
                      x2={pad.left + plotW}
                      y2={gy.toFixed(1)}
                      className="vb-chart-grid-line"
                      strokeWidth="1"
                      strokeDasharray={ratio > 0 ? '2 4' : undefined}
                    />
                    {valStr ? (
                      <text
                        x={(pad.left + plotW + 8).toFixed(1)}
                        y={(gy + 3.5).toFixed(1)}
                        className="vb-chart-axis-text"
                      >
                        {valStr}
                      </text>
                    ) : null}
                  </React.Fragment>
                );
              })}

              {/* True-scale average dashed line */}
              {ready && avgVal > 0 ? (
                <line
                  x1={pad.left}
                  y1={avgY.toFixed(1)}
                  x2={pad.left + plotW}
                  y2={avgY.toFixed(1)}
                  className="vb-chart-avg-line"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
              ) : null}

              {/* Series Rendering: Spline / Spectrum / Pin */}
              {ready && n > 0 && chartStyle === 'spline' ? (
                isScrubbing ? (
                  <g>
                    <path d={chartGeometry.areaD} fill={`url(#${silkFillId})`} clipPath={`url(#${clipLeftId})`} />
                    <path d={chartGeometry.areaD} fill={`url(#${silkDimId})`} clipPath={`url(#${clipRightId})`} />
                    {chartGeometry.subD ? (
                      <path
                        d={chartGeometry.subD}
                        className="vb-chart-line-sub"
                        fill="none"
                        strokeWidth="1.2"
                        strokeDasharray="2.5 3.5"
                      />
                    ) : null}
                    <path
                      d={chartGeometry.lineD}
                      className="vb-chart-line-main"
                      fill="none"
                      strokeWidth="2.1"
                      strokeLinecap="round"
                      clipPath={`url(#${clipLeftId})`}
                    />
                    <path
                      d={chartGeometry.lineD}
                      className="vb-chart-line-dim"
                      fill="none"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      clipPath={`url(#${clipRightId})`}
                    />
                  </g>
                ) : (
                  <g>
                    <path d={chartGeometry.areaD} fill={`url(#${silkFillId})`} />
                    {chartGeometry.subD ? (
                      <path
                        d={chartGeometry.subD}
                        className="vb-chart-line-sub"
                        fill="none"
                        strokeWidth="1.2"
                        strokeDasharray="2.5 3.5"
                      />
                    ) : null}
                    <path
                      d={chartGeometry.lineD}
                      className="vb-chart-line-main"
                      fill="none"
                      strokeWidth="2.1"
                      strokeLinecap="round"
                    />
                  </g>
                )
              ) : null}

              {ready && n > 0 && chartStyle === 'spectrum' ? (
                <g>
                  {bars.map((bar, i) => {
                    const slotW = plotW / n;
                    const barW = Math.max(3, Math.min(10, slotW * 0.56));
                    const r = Math.min(3, barW / 2);
                    const cx = xOfSlot(i);
                    const bh = bar.total > 0 ? Math.max(4, (bar.total / maxVal) * plotH) : 2;
                    const by = baseY - bh;
                    const isPeak = avgVal > 0 && bar.total > avgVal * 1.18;
                    let stateCls = isPeak ? 'is-peak' : 'is-muted';
                    let opacity = 1;
                    if (isScrubbing) {
                      const dist = Math.abs(i - scrubIdx);
                      if (dist === 0) {
                        stateCls = 'is-active';
                        opacity = 1;
                      } else if (dist === 1) {
                        stateCls = isPeak ? 'is-active' : 'is-mid';
                        opacity = 0.72;
                      } else {
                        opacity = 0.28;
                      }
                    }
                    return (
                      <rect
                        key={bar.key}
                        x={(cx - barW / 2).toFixed(2)}
                        y={by.toFixed(2)}
                        width={barW.toFixed(2)}
                        height={bh.toFixed(2)}
                        rx={r}
                        className={`vb-chart-spec-bar ${stateCls}`}
                        opacity={opacity}
                      />
                    );
                  })}
                </g>
              ) : null}

              {ready && n > 0 && chartStyle === 'pin' ? (
                <g>
                  {bars.map((bar, i) => {
                    const cx = xOfSlot(i);
                    const py = yOf(bar.total);
                    const isHot = avgVal > 0 && bar.total > avgVal * 1.15;
                    let toneCls = isHot ? 'is-hot' : 'is-mid';
                    let dotR = isHot ? 3.2 : 2.3;
                    let opacity = 1;
                    if (isScrubbing) {
                      if (i === scrubIdx) {
                        toneCls = 'is-active';
                        dotR = 4.5;
                        opacity = 1;
                      } else {
                        opacity = 0.25;
                      }
                    }
                    return (
                      <g key={bar.key}>
                        <line
                          x1={cx.toFixed(1)}
                          y1={baseY}
                          x2={cx.toFixed(1)}
                          y2={py.toFixed(1)}
                          className={`vb-chart-pin-stem ${toneCls}`}
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          opacity={(opacity * 0.55).toFixed(2)}
                        />
                        <circle
                          cx={cx.toFixed(1)}
                          cy={py.toFixed(1)}
                          r={dotR}
                          className={`vb-chart-pin-dot ${toneCls}`}
                          opacity={opacity}
                        />
                      </g>
                    );
                  })}
                </g>
              ) : null}

              {/* Single hairline crosshair during scrubbing */}
              {isScrubbing ? (
                <g>
                  <line
                    x1={activeX.toFixed(1)}
                    y1={pad.top - 4}
                    x2={activeX.toFixed(1)}
                    y2={baseY}
                    className="vb-chart-crosshair"
                    strokeWidth="1"
                  />
                  {chartStyle === 'spline' ? (
                    <>
                      <circle cx={activeX.toFixed(1)} cy={activeY.toFixed(1)} r="9" className="vb-chart-dot-halo" />
                      <circle
                        cx={activeX.toFixed(1)}
                        cy={activeY.toFixed(1)}
                        r="4.2"
                        className="vb-chart-dot-core"
                        strokeWidth="2.4"
                      />
                    </>
                  ) : null}
                </g>
              ) : null}

              {/* X-axis tick labels */}
              {visibleLabelIndices.map((idx, pos) => {
                const bar = bars[idx];
                if (!bar) return null;
                const lx = chartStyle === 'spline' ? xOfLine(idx) : xOfSlot(idx);
                const anchor =
                  pos === 0 ? 'start' : pos === visibleLabelIndices.length - 1 ? 'end' : 'middle';
                return (
                  <text
                    key={bar.key}
                    x={lx.toFixed(1)}
                    y={H - 5}
                    textAnchor={anchor}
                    className={`vb-chart-axis-text${isScrubbing && idx === scrubIdx ? ' is-active' : ''}`}
                  >
                    {bar.label}
                  </text>
                );
              })}
            </svg>
          </div>

          {/* 4-column zero-occlusion in-place breakdown footer */}
          <div className="vb-scrub-footer">
            <div className={`vb-sf-col${isScrubbing ? ' is-live' : ''}`}>
              <span className="vb-sf-label">
                <span className="vb-sf-dot is-accent" aria-hidden="true" />
                <span>{t('home.trend.newInput')}</span>
              </span>
              <span className="vb-sf-val">{footIn}</span>
            </div>

            <div className={`vb-sf-col${isScrubbing ? ' is-live' : ''}`}>
              <span className="vb-sf-label">
                <span className="vb-sf-dot is-ink" aria-hidden="true" />
                <span>{t('home.trend.outputLabel')}</span>
              </span>
              <span className="vb-sf-val">{footOut}</span>
            </div>

            <button
              type="button"
              className={`vb-sf-col vb-sf-btn${isScrubbing ? ' is-live' : ''}`}
              data-testid="flint-home-cache-pill"
              title={
                snapshot.unknownCacheInput && snapshot.unknownCacheInput > 0
                  ? t('home.trend.unknownCacheTitle', { tokens: formatVibeTokens(snapshot.unknownCacheInput, locale) })
                  : t('home.trend.openModelsTitle')
              }
              onClick={onOpenModels}
            >
              <span className="vb-sf-label">
                <span className="vb-sf-dot is-ok" aria-hidden="true" />
                <span>
                  {t('home.trend.cacheRead')} ·{' '}
                  <span data-testid="flint-home-cache-pct">{cacheHitLabel}</span>
                  {isPartialCache ? t('home.trend.partialTag') : ''}
                </span>
              </span>
              <span className="vb-sf-val">{footCacheRead}</span>
            </button>

            <div className={`vb-sf-col${isScrubbing ? ' is-live' : ''}`}>
              <span className="vb-sf-label">
                <span className="vb-sf-dot is-muted" aria-hidden="true" />
                <span>{footFourthLabel}</span>
              </span>
              <span className="vb-sf-val">{footFourthValue}</span>
            </div>
          </div>
        </>
      )}
    </article>
  );
};
