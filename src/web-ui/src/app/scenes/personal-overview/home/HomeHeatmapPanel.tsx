import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import React, { useMemo } from 'react';
import { Moon, Sun } from 'lucide-react';
import { formatFullDate, formatHourRange, formatPct, splitToken } from './homeFormat';
import type { HomeTelemetrySnapshot, HomeTimeRange, HomeTooltipState } from './homeTelemetryTypes';

const RANGES: Array<{ id: HomeTimeRange; label: string }> = [
  { id: '7d', label: '7天' },
  { id: '30d', label: '30天' },
  { id: '90d', label: '90天' },
  { id: 'all', label: '全年' },
];

const CELL_SCALES = [0.44, 0.72, 0.84, 0.94, 1] as const;

export interface HomeHeatmapPanelProps {
  snapshot: HomeTelemetrySnapshot;
  range: HomeTimeRange;
  themeMode: 'dark' | 'light';
  onRangeChange: (range: HomeTimeRange) => void;
  onClearSelection: () => void;
  onOpenPoster: () => void;
  onToggleTheme: () => void;
  onRetry: () => void;
  onTooltipChange: (next: HomeTooltipState | null) => void;
}

export const HomeHeatmapPanel: React.FC<HomeHeatmapPanelProps> = ({
  snapshot,
  range,
  themeMode,
  onRangeChange,
  onClearSelection,
  onOpenPoster,
  onToggleTheme,
  onRetry,
  onTooltipChange,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const ready = !snapshot.loading && !snapshot.errorStatus;
  const maxDayTokens = useMemo(() => {
    let m = 1;
    for (const d of snapshot.heatDays) {
      if (d.total > m) m = d.total;
    }
    return m;
  }, [snapshot.heatDays]);

  const maxHourTokens = useMemo(() => {
    let m = 1;
    for (const h of snapshot.hourly) {
      if (h.tokens > m) m = h.tokens;
    }
    return m;
  }, [snapshot.hourly]);

  const peakWindow = formatHourRange(snapshot.peakHour);
  const totalTokensLabel = splitToken(snapshot.focusTotal).text;

  const showDayTooltip = (idx: number, clientX: number, clientY: number) => {
    const day = snapshot.heatDays[idx];
    if (!day) return;
    const rows: HomeTooltipState['rows'] = [
      {
        label: '当日消耗',
        value: day.inRange === false ? t('usage.outsideRange') : !ready ? '—' : day.total > 0 ? `${splitToken(day.total).text} Tokens` : '休整日',
        mono: true,
      },
    ];
    if (snapshot.focusLabel) {
      rows.push({ label: '当前筛选', value: snapshot.focusLabel });
    }
    onTooltipChange({
      visible: true,
      x: clientX,
      y: clientY,
      title: formatFullDate(day.date),
      rows,
    });
  };

  const showHourTooltip = (hourIdx: number, clientX: number, clientY: number) => {
    const pt = snapshot.hourly[hourIdx];
    if (!pt) return;
    const title = `${String(pt.hour).padStart(2, '0')}:00 – ${String((pt.hour + 1) % 24).padStart(2, '0')}:00`;
    const hourlyTotal = snapshot.hourly.reduce((acc, item) => acc + item.tokens, 0);
    onTooltipChange({
      visible: true,
      x: clientX,
      y: clientY,
      title,
      monoTitle: true,
      rows: [
        { label: '时段累计', value: splitToken(pt.tokens).text, mono: true },
        { label: '占比', value: formatPct(pt.tokens, hourlyTotal), mono: true },
      ],
    });
  };

  return (
    <section
      className="flint-home__panel flint-home__heatmap-panel"
      aria-label="热力星图与24小时活跃脉冲"
      data-openbitfun-scene="personal-overview"
      data-openbitfun-part="metrics"
      data-testid="flint-home-heatmap"
    >
      <div className="flint-home__heat-hero-row">
        <div className="flint-home__heat-hero-left">
          <div className="flint-home__heat-headline">
            <div className="flint-home__heat-giant flint-home__num" data-testid="flint-home-streak">
              {ready ? snapshot.currentStreak : '—'}
              <span>天连续</span>
            </div>
            <span className="flint-home__heat-total-pill flint-home__num" data-testid="flint-home-total-tokens">
              <strong>{ready ? totalTokensLabel : '—'}</strong> Tokens
            </span>
            {snapshot.focusLabel && (
              <button
                type="button"
                className="flint-home__focus-chip"
                data-testid="flint-home-clear-focus"
                onClick={onClearSelection}
              >
                {snapshot.focusLabel} <span>✕</span>
              </button>
            )}
          </div>
          <div className="flint-home__heat-subline">
            {snapshot.errorStatus ? (
              <>
                <span>
                  {snapshot.errorStatus === 'unsupported'
                    ? '当前运行环境暂不支持 Token 统计'
                    : 'Token 统计加载失败'}
                </span>
                <button
                  type="button"
                  className="flint-home__inline-retry"
                  onClick={onRetry}
                >
                  重试
                </button>
              </>
            ) : snapshot.loading ? t('usage.loading') : (
              <>
                {t('usage.periodStreak', { days: snapshot.longestStreak })} ·{' '}
                <span className="flint-home__nowrap">
                  {snapshot.hasHourlyData
                    ? `${peakWindow.start}–${peakWindow.end} 灵感最盛`
                    : t('usage.emptyHours')}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flint-home__heat-controls">
          <div className="flint-home__range-pill" role="group" aria-label="时间范围">
            {RANGES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`flint-home__range-btn${range === item.id ? ' is-active' : ''}`}
                data-testid={`flint-home-range-${item.id}`}
                aria-pressed={range === item.id}
                onClick={() => onRangeChange(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="flint-home__export-btn"
            data-testid="flint-home-open-poster"
            disabled={!ready}
            onClick={onOpenPoster}
          >
            ↗ 海报
          </button>
          <button
            type="button"
            className="flint-home__theme-btn"
            data-testid="flint-home-theme-toggle"
            title={themeMode === 'dark' ? '切换浅色主题' : '切换深色主题'}
            aria-label={themeMode === 'dark' ? '切换浅色主题' : '切换深色主题'}
            onClick={onToggleTheme}
          >
            {themeMode === 'dark' ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>

      <div
        className="flint-home__heat-matrix-wrap"
        data-openbitfun-scene="personal-overview"
        data-openbitfun-part="activity"
      >
        <div
          className="flint-home__heat-matrix"
          onMouseLeave={() => onTooltipChange(null)}
        >
          {snapshot.heatDays.map((day, idx) => {
            const ratio = day.total / maxDayTokens;
            const level: 0 | 1 | 2 | 3 | 4 =
              day.total <= 0 ? 0 : ratio < 0.2 ? 1 : ratio < 0.45 ? 2 : ratio < 0.72 ? 3 : 4;
            return (
              <span
                key={day.date}
                className={`flint-home__heat-cell is-lv-${level}`}
                style={{ transform: `scale(${CELL_SCALES[level]})`, opacity: day.inRange === false ? 0.25 : undefined }}
                onMouseEnter={(ev) => showDayTooltip(idx, ev.clientX, ev.clientY)}
                onMouseMove={(ev) => showDayTooltip(idx, ev.clientX, ev.clientY)}
              />
            );
          })}
        </div>

        <div className="flint-home__heat-matrix-foot">
          <div className="flint-home__heat-months">
            {snapshot.monthLabels.map((label, idx) => (
              <span key={`${label}-${idx}`}>{label}</span>
            ))}
          </div>
          <div className="flint-home__heat-legend" aria-hidden="true">
            <span>少</span>
            <span className="flint-home__heat-legend-dot is-lv-0" />
            <span className="flint-home__heat-legend-dot is-lv-1" />
            <span className="flint-home__heat-legend-dot is-lv-2" />
            <span className="flint-home__heat-legend-dot is-lv-3" />
            <span className="flint-home__heat-legend-dot is-lv-4" />
            <span>多</span>
          </div>
        </div>
      </div>

      <div className="flint-home__hourly-block">
        <div className="flint-home__hourly-head">
          <span>24 小时活跃脉冲</span>
          <span className="flint-home__mono">
            {snapshot.hasHourlyData
              ? `黄金时段 ${peakWindow.start} – ${peakWindow.end}`
              : t('usage.emptyHours')}
          </span>
        </div>
        <div
          className="flint-home__hourly-bars"
          onMouseLeave={() => onTooltipChange(null)}
        >
          {snapshot.hourly.map((pt, hIdx) => {
            const pct = snapshot.hasHourlyData
              ? (pt.tokens / maxHourTokens) * 100
              : 0;
            const isPeak = snapshot.hasHourlyData && pt.tokens >= maxHourTokens * 0.78 && pt.tokens > 0;
            return (
              <span
                key={pt.hour}
                className={`flint-home__hourly-bar${isPeak ? ' is-peak' : ''}`}
                style={{ height: `${pct}%` }}
                onMouseEnter={(ev) => showHourTooltip(hIdx, ev.clientX, ev.clientY)}
                onMouseMove={(ev) => showHourTooltip(hIdx, ev.clientX, ev.clientY)}
              />
            );
          })}
        </div>
        <div className="flint-home__hourly-axis flint-home__mono">
          <span>00:00</span>
          <span>06:00</span>
          <span>12:00</span>
          <span>18:00</span>
          <span>23:00</span>
        </div>
      </div>
    </section>
  );
};
