import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { formatFullDate, formatHourRange, formatMonthShort, formatPct, formatVibeTokens } from './homeFormat';
import type { HomeHeatDay, HomeTelemetrySnapshot } from './homeTelemetryTypes';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

export type HeatmapSpan = '30d' | '90d' | 'all';

const HEATMAP_SPANS: Array<{ id: HeatmapSpan; days: number; labelKey: string; titleKey: string }> = [
  { id: '30d', days: 30, labelKey: 'home.heatmap.span30', titleKey: 'home.heatmap.span30Title' },
  { id: '90d', days: 90, labelKey: 'home.heatmap.span90', titleKey: 'home.heatmap.span90Title' },
  { id: 'all', days: 365, labelKey: 'home.heatmap.spanAll', titleKey: 'home.heatmap.spanAllTitle' },
];

export interface VibeHeatmapViewProps {
  snapshot: HomeTelemetrySnapshot;
  locale: string;
  /** Controlled active span synced with hourly pulse & poster range (P1-C). */
  span?: HeatmapSpan;
  initialSpan?: HeatmapSpan;
  onSpanChange?: (span: HeatmapSpan) => void;
  contextKey: string;
  onOpenPoster: () => void;
  onRetryAnnual?: () => void;
}

interface HeatTipState {
  text: string;
  x: number;
  y: number;
}

export const VibeHeatmapView: React.FC<VibeHeatmapViewProps> = ({
  snapshot,
  locale,
  span: controlledSpan,
  initialSpan = 'all',
  onSpanChange,
  contextKey,
  onOpenPoster,
  onRetryAnnual,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const ready = !snapshot.loading && !snapshot.errorStatus;
  const isQuotaOnly = Boolean(snapshot.isQuotaOnly);
  const annualReady = ready && Boolean(snapshot.annualActivityReady) && !isQuotaOnly;
  const annualFailed =
    !isQuotaOnly
    && (snapshot.annualStatus === 'failed' || snapshot.annualStatus === 'unsupported');
  const [uncontrolledSpan, setUncontrolledSpan] = useState<HeatmapSpan>(initialSpan);
  const span = controlledSpan ?? uncontrolledSpan;
  const [hoveredHour, setHoveredHour] = useState<number | null>(null);
  const [heatTip, setHeatTip] = useState<HeatTipState | null>(null);

  useEffect(() => {
    if (controlledSpan === undefined) {
      setUncontrolledSpan(initialSpan);
    }
  }, [controlledSpan, initialSpan]);

  const handleSelectSpan = (nextSpan: HeatmapSpan) => {
    if (controlledSpan === undefined) {
      setUncontrolledSpan(nextSpan);
    }
    onSpanChange?.(nextSpan);
  };

  useEffect(() => {
    setHeatTip(null);
    setHoveredHour(null);
  }, [contextKey]);

  const spanMeta = HEATMAP_SPANS.find((s) => s.id === span) ?? HEATMAP_SPANS[2];

  const visibleDays = useMemo(() => {
    if (span === 'all') return snapshot.heatDays;
    return snapshot.heatDays.slice(-spanMeta.days);
  }, [snapshot.heatDays, span, spanMeta.days]);

  // Group days into vertical 7-day week columns so the matrix fills 100% container width evenly
  const weekColumns = useMemo(() => {
    const cols: HomeHeatDay[][] = [];
    for (let i = 0; i < visibleDays.length; i += 7) {
      cols.push(visibleDays.slice(i, i + 7));
    }
    return cols;
  }, [visibleDays]);

  const { maxDayTokens, spanTotalTokens, activeDaysCount } = useMemo(() => {
    let max = 1;
    let total = 0;
    let activeDays = 0;
    for (const d of visibleDays) {
      if (d.inRange === false) continue;
      if (d.total > max) max = d.total;
      total += d.total;
      if (d.total > 0) activeDays += 1;
    }
    return { maxDayTokens: max, spanTotalTokens: total, activeDaysCount: activeDays };
  }, [visibleDays]);

  const maxHourTokens = useMemo(() => {
    let m = 1;
    for (const h of snapshot.hourly) {
      if (h.tokens > m) m = h.tokens;
    }
    return m;
  }, [snapshot.hourly]);

  const hourlyTotal = useMemo(
    () => snapshot.hourly.reduce((acc, pt) => acc + pt.tokens, 0),
    [snapshot.hourly],
  );

  const peakWindow = formatHourRange(snapshot.peakHour);
  const hoveredHourPt = hoveredHour !== null ? snapshot.hourly[hoveredHour] ?? null : null;

  const spanMonthLabels = useMemo(() => {
    if (weekColumns.length === 0) return [];
    const steps = span === 'all' ? Math.min(12, weekColumns.length) : span === '90d' ? Math.min(4, weekColumns.length) : Math.min(5, weekColumns.length);
    const labels: string[] = [];
    for (let i = 0; i < steps; i += 1) {
      const idx = Math.min(
        weekColumns.length - 1,
        Math.round((i / Math.max(1, steps - 1)) * (weekColumns.length - 1)),
      );
      const iso = weekColumns[idx]?.[0]?.date;
      if (iso) {
        labels.push(span === '30d' ? iso.slice(5) : formatMonthShort(iso, locale));
      }
    }
    return labels;
  }, [weekColumns, span, locale]);

  const handleCellEnter = useCallback((ev: React.MouseEvent<HTMLButtonElement>, day: HomeHeatDay) => {
    const rect = ev.currentTarget.getBoundingClientRect();
    const stateText = day.inRange === false
      ? t('home.overviewRow.notQueried')
      : day.total > 0
        ? `${formatVibeTokens(day.total, locale)} tokens`
        : t('home.overviewRow.restDay');
    setHeatTip({
      text: `${formatFullDate(day.date, locale)} · ${stateText}`,
      x: rect.left + rect.width / 2,
      y: rect.top - 8,
    });
  }, [locale, t]);

  return (
    <section className="vb-heatmap-view" data-testid="flint-home-heatmap-view">
      {isQuotaOnly ? (
        <div className="vb-error-banner" role="status" data-testid="flint-home-heatmap-quota-only">
          <span>{t('home.heatmap.quotaOnlyBanner')}</span>
        </div>
      ) : annualFailed ? (
        <div className="vb-error-banner" role="alert">
          <span>
            {snapshot.annualStatus === 'unsupported'
              ? t('home.heatmap.unsupported')
              : t('home.heatmap.failed')}
          </span>
          {onRetryAnnual ? (
            <button type="button" className="vb-error-retry" onClick={onRetryAnnual}>
              {t('home.heatmap.retry')}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Top 3 clean summary KPIs + poster CTA */}
      <div className="vb-heatmap-kpis">
        <article className="vb-card vb-kpi-simple">
          <span className="vb-card-label">{t('home.heatmap.streak')}</span>
          <div className="vb-kpi-simple-val vb-tabular">
            <span data-testid="flint-home-streak">{annualReady ? snapshot.currentStreak : '—'}</span>
            {annualReady ? <span className="vb-kpi-simple-unit"> {t('home.heatmap.daysUnit')}</span> : null}
          </div>
          <div className="vb-kpi-simple-sub">
            {annualReady
              ? t('home.heatmap.streakSub', { count: snapshot.longestStreak })
              : isQuotaOnly
                ? t('home.heatmap.quotaOnlySub')
                : annualFailed
                  ? t('home.heatmap.unavailableSub')
                  : t('home.heatmap.loadingSub')}
          </div>
        </article>

        <article className="vb-card vb-kpi-simple">
          <span className="vb-card-label">{t('home.heatmap.totalLabel', { span: t(spanMeta.labelKey) })}</span>
          <div className="vb-kpi-simple-val vb-tabular">
            {annualReady ? formatVibeTokens(spanTotalTokens, locale) : '—'}
          </div>
          <div className="vb-kpi-simple-sub">
            {annualReady
              ? t('home.heatmap.activeDays', { count: activeDaysCount })
              : isQuotaOnly
                ? t('home.heatmap.noRecords')
                : '—'}
          </div>
        </article>

        <article className="vb-card vb-kpi-simple">
          <span className="vb-card-label">{t('home.heatmap.goldenHours')}</span>
          <div className="vb-kpi-simple-val vb-tabular">
            {ready && !isQuotaOnly && snapshot.hasHourlyData
              ? `${peakWindow.start} – ${peakWindow.end}`
              : '—'}
          </div>
          <div className="vb-kpi-simple-sub">
            {ready && !isQuotaOnly && snapshot.hasHourlyData
              ? t('home.heatmap.peakShareSub', {
                share: formatPct(snapshot.hourly[snapshot.peakHour]?.tokens ?? 0, hourlyTotal),
              })
              : t('home.heatmap.noHourly')}
          </div>
        </article>
      </div>

      {/* Full-Width Adaptive Heatmap Matrix */}
      <article className="vb-card vb-heatmap-matrix-card">
        <div className="vb-card-head">
          <h2 className="vb-card-label">{t(spanMeta.titleKey)}</h2>
          <div className="vb-heatmap-head-tools">
            <div className="vb-time-scale" role="group" aria-label={t('home.heatmap.rangeAria')}>
              {HEATMAP_SPANS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`vb-time-btn${span === item.id ? ' is-active' : ''}`}
                  aria-pressed={span === item.id}
                  onClick={() => handleSelectSpan(item.id)}
                >
                  {item.id === '30d' ? t('home.heatmap.range30') : item.id === '90d' ? t('home.heatmap.range90') : t('home.heatmap.rangeAll')}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="vb-ghost-btn is-compact"
              data-testid="flint-home-heatmap-open-poster"
              disabled={!annualReady || isQuotaOnly}
              onClick={onOpenPoster}
            >
              <span>{t('home.heatmap.generatePoster')}</span>
              <span aria-hidden="true">↗</span>
            </button>
          </div>
        </div>

        <div className="vb-heat-well" onMouseLeave={() => setHeatTip(null)}>
          {spanMonthLabels.length > 0 ? (
            <div
              className="vb-heat-months"
              style={{ gridTemplateColumns: `repeat(${spanMonthLabels.length}, 1fr)` }}
              aria-hidden="true"
            >
              {spanMonthLabels.map((label, idx) => (
                <span key={`${label}-${idx}`}>{label}</span>
              ))}
            </div>
          ) : null}

          <div
            className="vb-annual-matrix"
            style={{ gridTemplateColumns: `repeat(${Math.max(1, weekColumns.length)}, minmax(0, 1fr))` }}
          >
            {weekColumns.map((week, wIdx) => (
              <div className="vb-heat-col" key={week[0]?.date ?? wIdx}>
                {week.map((day) => {
                  const isOut = day.inRange === false;
                  const ratio = isOut ? 0 : day.total / maxDayTokens;
                  const lv: 0 | 1 | 2 | 3 | 4 =
                    isOut || day.total <= 0 ? 0 : ratio < 0.2 ? 1 : ratio < 0.45 ? 2 : ratio < 0.72 ? 3 : 4;
                  const stateText = isOut
                    ? t('home.overviewRow.notQueried')
                    : day.total > 0
                      ? formatVibeTokens(day.total, locale)
                      : t('home.overviewRow.restDay');
                  return (
                    <button
                      key={day.date}
                      type="button"
                      className={`vb-heat-cell-sq${lv > 0 ? ` lv-${lv}` : ''}${isOut ? ' is-out' : ''}`}
                      aria-label={`${day.date}: ${stateText}`}
                      onMouseEnter={(ev) => handleCellEnter(ev, day)}
                      onFocus={() => setHeatTip(null)}
                    />
                  );
                })}
              </div>
            ))}
          </div>

          <div className="vb-heat-legend-bar" aria-hidden="true">
            <span>{t('home.heatmap.less')}</span>
            <span className="vb-heat-legend-dot lv-0" />
            <span className="vb-heat-legend-dot lv-1" />
            <span className="vb-heat-legend-dot lv-2" />
            <span className="vb-heat-legend-dot lv-3" />
            <span className="vb-heat-legend-dot lv-4" />
            <span>{t('home.heatmap.more')}</span>
          </div>
        </div>
      </article>

      {/* Clean 24-Hour Spectrum Pulse Card (no diagonal hatch clutter) */}
      <article className="vb-card vb-hourly-card">
        <div className="vb-card-head">
          <h2 className="vb-card-label">{t('home.heatmap.hourlyTitle', { span: t(spanMeta.labelKey) })}</h2>
          <span className="vb-link-subtle is-static vb-tabular">
            {hoveredHourPt
              ? `${String(hoveredHourPt.hour).padStart(2, '0')}:00 · ${formatVibeTokens(hoveredHourPt.tokens, locale)} (${formatPct(hoveredHourPt.tokens, hourlyTotal)})`
              : snapshot.hasHourlyData
                ? t('home.heatmap.peakRange', { start: peakWindow.start, end: peakWindow.end })
                : t('home.heatmap.noHourlyRecords')}
          </span>
        </div>

        <div
          className="vb-hourly-bars"
          onMouseLeave={() => setHoveredHour(null)}
        >
          {snapshot.hourly.map((pt, idx) => {
            const pct = snapshot.hasHourlyData && pt.tokens > 0 ? (pt.tokens / maxHourTokens) * 100 : 0;
            const isPeak = snapshot.hasHourlyData && pt.tokens >= maxHourTokens * 0.78 && pt.tokens > 0;
            return (
              <button
                key={pt.hour}
                type="button"
                className="vb-hourly-slot"
                aria-label={`${String(pt.hour).padStart(2, '0')}:00: ${formatVibeTokens(pt.tokens, locale)}`}
                onMouseEnter={() => setHoveredHour(idx)}
                onFocus={() => setHoveredHour(idx)}
                onBlur={() => setHoveredHour((prev) => (prev === idx ? null : prev))}
              >
                <span
                  className={`vb-hourly-bar${pt.tokens <= 0 ? ' is-zero' : ''}${isPeak ? ' is-peak' : ''}${hoveredHour === idx ? ' is-hovered' : ''}`}
                  style={{ transform: `scaleY(${pt.tokens > 0 ? Math.max(0.05, Math.min(1, pct / 100)) : 0.03})` }}
                />
              </button>
            );
          })}
        </div>
        <div className="vb-hourly-axis">
          <span>00:00</span>
          <span>06:00</span>
          <span>12:00</span>
          <span>18:00</span>
          <span>23:00</span>
        </div>
      </article>

      {heatTip ? (
        <div
          className="vb-heat-tip is-visible"
          style={{ left: `${heatTip.x}px`, top: `${heatTip.y}px` }}
          aria-hidden="true"
        >
          {heatTip.text}
        </div>
      ) : null}
    </section>
  );
};
