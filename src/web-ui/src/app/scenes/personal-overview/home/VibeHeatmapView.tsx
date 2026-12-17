import React, { useEffect, useMemo, useState } from 'react';
import { formatFullDate, formatHourRange, formatMonthShort, formatPct, formatVibeTokens } from './homeFormat';
import type { HomeTelemetrySnapshot } from './homeTelemetryTypes';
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
  const [hoveredDayKey, setHoveredDayKey] = useState<string | null>(null);
  const [hoveredHour, setHoveredHour] = useState<number | null>(null);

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
    setHoveredDayKey(null);
    setHoveredHour(null);
  }, [contextKey]);

  const spanMeta = HEATMAP_SPANS.find((s) => s.id === span) ?? HEATMAP_SPANS[2];

  const visibleDays = useMemo(() => {
    if (span === 'all') return snapshot.heatDays;
    return snapshot.heatDays.slice(-spanMeta.days);
  }, [snapshot.heatDays, span, spanMeta.days]);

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
  const hoveredDay = useMemo(
    () => (hoveredDayKey ? visibleDays.find((d) => d.date === hoveredDayKey) ?? null : null),
    [visibleDays, hoveredDayKey],
  );
  const hoveredHourPt = hoveredHour !== null ? snapshot.hourly[hoveredHour] ?? null : null;

  const spanMonthLabels = useMemo(() => {
    if (visibleDays.length === 0) return [];
    const steps = span === 'all' ? 7 : span === '90d' ? 4 : 3;
    const labels: string[] = [];
    for (let i = 0; i < steps; i += 1) {
      const idx = Math.min(
        visibleDays.length - 1,
        Math.round((i / Math.max(1, steps - 1)) * (visibleDays.length - 1)),
      );
      const iso = visibleDays[idx].date;
      labels.push(span === '30d' ? iso.slice(5) : formatMonthShort(iso, locale));
    }
    return labels;
  }, [visibleDays, span, locale]);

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

      {/* Top KPI summary bar */}
      <div className="vb-heatmap-kpis">
        <div className="vb-card vb-heatmap-kpi-card is-obsidian">
          <span className="vb-hkpi-lbl">{t('home.heatmap.streak')}</span>
          <div className="vb-hkpi-val-row">
            <strong className="vb-hkpi-val" data-testid="flint-home-streak">
              {annualReady ? snapshot.currentStreak : '—'}
            </strong>
            <span className="vb-hkpi-unit">{t('home.heatmap.daysUnit')}</span>
          </div>
          <span className="vb-hkpi-sub">
            {annualReady
              ? t('home.heatmap.streakSub', { count: snapshot.longestStreak })
              : isQuotaOnly
                ? t('home.heatmap.quotaOnlySub')
                : annualFailed
                  ? t('home.heatmap.unavailableSub')
                  : t('home.heatmap.loadingSub')}
          </span>
        </div>

        <div className="vb-card vb-heatmap-kpi-card">
          <span className="vb-hkpi-lbl">{t('home.heatmap.totalLabel', { span: t(spanMeta.labelKey) })}</span>
          <div className="vb-hkpi-val-row">
            <strong className="vb-hkpi-val">
              {annualReady ? formatVibeTokens(spanTotalTokens, locale) : '—'}
            </strong>
          </div>
          <span className="vb-hkpi-sub">
            {annualReady
              ? t('home.heatmap.activeDays', { count: activeDaysCount })
              : isQuotaOnly
                ? t('home.heatmap.noRecords')
                : '—'}
          </span>
        </div>

        <div className="vb-card vb-heatmap-kpi-card">
          <span className="vb-hkpi-lbl">{t('home.heatmap.goldenHours')}</span>
          <div className="vb-hkpi-val-row">
            <strong className="vb-hkpi-val">
              {ready && !isQuotaOnly && snapshot.hasHourlyData ? peakWindow.start : '—'}
            </strong>
          </div>
          <span className="vb-hkpi-sub">
            {ready && !isQuotaOnly && snapshot.hasHourlyData
              ? `${peakWindow.start} – ${peakWindow.end}`
              : t('home.heatmap.noHourly')}
          </span>
        </div>

        <div className="vb-card vb-heatmap-kpi-card vb-heatmap-cta-card">
          <span className="vb-hkpi-lbl">{t('home.heatmap.posterStudio')}</span>
          <p className="vb-hkpi-desc">{t('home.heatmap.posterStudioDesc')}</p>
          <button
            type="button"
            className="vb-cta-btn"
            data-testid="flint-home-heatmap-open-poster"
            disabled={!annualReady || isQuotaOnly}
            onClick={onOpenPoster}
          >
            <span>{t('home.heatmap.generatePoster')}</span>
            <span aria-hidden="true">↗</span>
          </button>
        </div>
      </div>

      {/* Activity Heatmap Card with safe horizontal scrolling (V06) */}
      <article className="vb-card vb-heatmap-matrix-card">
        <div className="vb-card-head">
          <div className="vb-analytics-head-left">
            <h2 className="vb-card-title">{t(spanMeta.titleKey)}</h2>
            <span className="vb-scope-badge">
              {hoveredDay
                ? `${formatFullDate(hoveredDay.date, locale)} · ${
                    hoveredDay.inRange === false
                      ? t('home.overviewRow.notQueried')
                      : hoveredDay.total > 0
                        ? formatVibeTokens(hoveredDay.total, locale)
                        : t('home.overviewRow.restDay')
                  }`
                : snapshot.focusLabel ?? t('home.sources.all')}
            </span>
          </div>

          <div className="vb-range-pills" role="group" aria-label={t('home.heatmap.rangeAria')}>
            {HEATMAP_SPANS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`vb-range-btn${span === item.id ? ' is-active' : ''}`}
                aria-pressed={span === item.id}
                onClick={() => handleSelectSpan(item.id)}
              >
                {item.id === '30d' ? t('home.heatmap.range30') : item.id === '90d' ? t('home.heatmap.range90') : t('home.heatmap.rangeAll')}
              </button>
            ))}
          </div>
        </div>

        <div className="vb-heat-matrix-scroll">
          <div className="vb-heat-matrix-wrap">
            <div
              className="vb-heat-matrix"
              onMouseLeave={() => setHoveredDayKey(null)}
            >
              {visibleDays.map((day) => {
                const isOut = day.inRange === false;
                const ratio = isOut ? 0 : day.total / maxDayTokens;
                const level: 0 | 1 | 2 | 3 | 4 =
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
                    className={`vb-heat-cell is-lv-${level}${isOut ? ' is-out' : ''}`}
                    aria-label={`${day.date}: ${stateText}`}
                    onMouseEnter={() => setHoveredDayKey(day.date)}
                    onFocus={() => setHoveredDayKey(day.date)}
                    onBlur={() => setHoveredDayKey((prev) => (prev === day.date ? null : prev))}
                  />
                );
              })}
            </div>

            <div className="vb-heat-matrix-foot">
              <div className="vb-heat-months">
                {spanMonthLabels.map((label, idx) => (
                  <span key={`${label}-${idx}`}>{label}</span>
                ))}
              </div>
              <div className="vb-heat-legend" aria-hidden="true">
                <span>{t('home.heatmap.less')}</span>
                <span className="vb-heat-legend-dot is-lv-0" />
                <span className="vb-heat-legend-dot is-lv-1" />
                <span className="vb-heat-legend-dot is-lv-2" />
                <span className="vb-heat-legend-dot is-lv-3" />
                <span className="vb-heat-legend-dot is-lv-4" />
                <span>{t('home.heatmap.more')}</span>
              </div>
            </div>
          </div>
        </div>
      </article>

      {/* 24-Hour Active Pulse Card */}
      <article className="vb-card vb-hourly-card">
        <div className="vb-card-head">
          <h2 className="vb-card-title">{t('home.heatmap.hourlyTitle', { span: t(spanMeta.labelKey) })}</h2>
          <span className="vb-chart-selected-readout">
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
                  style={{ transform: `scaleY(${pt.tokens > 0 ? Math.max(0.04, Math.min(1, pct / 100)) : 0.02})` }}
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
    </section>
  );
};
