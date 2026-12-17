import React, { useMemo } from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

export type VibeGaugeTone = 'accent' | 'healthy' | 'warning' | 'danger' | 'stale' | 'muted';

export interface VibeSegmentedGaugeProps {
  /** 0..100 or null when unknown/unavailable */
  percent: number | null;
  unitLabel: string;
  ariaLabel?: string;
  tone?: VibeGaugeTone;
  scanning?: boolean;
  emptyLabel?: string;
}

const TOTAL_TICKS = 32;
const CX = 112;
const CY = 108;
const R_INNER = 76;
const R_OUTER = 98;
const R_GUIDE = 67;

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

/**
 * Exact discrete tick count:
 * - 0% -> 0 ticks
 * - >0% and <100% -> 1..31 ticks (never falsely shows 0 for 1%, never falsely shows 100% for 98.1%)
 * - 100% -> 32 ticks
 */
function resolveFilledTicks(pct: number): number {
  if (pct <= 0) return 0;
  if (pct >= 100) return TOTAL_TICKS;
  const scaled = Math.round((pct / 100) * TOTAL_TICKS);
  return Math.max(1, Math.min(TOTAL_TICKS - 1, scaled));
}

export const VibeSegmentedGauge: React.FC<VibeSegmentedGaugeProps> = ({
  percent,
  unitLabel,
  ariaLabel,
  tone = 'accent',
  scanning = false,
  emptyLabel = '—',
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const clamped = percent == null ? 0 : clampPct(percent);
  const filledTicks = scanning || percent == null ? 0 : resolveFilledTicks(clamped);

  const ticks = useMemo(() => {
    return Array.from({ length: TOTAL_TICKS }, (_, i) => {
      const angleDeg = 180 - (i / (TOTAL_TICKS - 1)) * 180;
      const rad = (angleDeg * Math.PI) / 180;
      const isMajor = i === 0 || i === TOTAL_TICKS - 1 || i === Math.round((TOTAL_TICKS - 1) / 2);
      const innerR = isMajor ? R_INNER - 2.4 : R_INNER;
      const outerR = isMajor ? R_OUTER + 1.2 : R_OUTER;
      const x1 = (CX + Math.cos(rad) * innerR).toFixed(2);
      const y1 = (CY - Math.sin(rad) * innerR).toFixed(2);
      const x2 = (CX + Math.cos(rad) * outerR).toFixed(2);
      const y2 = (CY - Math.sin(rad) * outerR).toFixed(2);
      return { i, x1, y1, x2, y2, isMajor };
    });
  }, []);

  const guideArcPath = useMemo(() => {
    const startX = (CX - R_GUIDE).toFixed(2);
    const endX = (CX + R_GUIDE).toFixed(2);
    const y = CY.toFixed(2);
    return `M ${startX} ${y} A ${R_GUIDE} ${R_GUIDE} 0 0 1 ${endX} ${y}`;
  }, []);

  const formattedNum =
    percent == null
      ? emptyLabel
      : Number.isInteger(clamped)
        ? `${clamped}%`
        : `${clamped.toFixed(1)}%`;

  return (
    <div
      className={`vb-gauge-stage is-tone-${tone}`}
      role="meter"
      aria-label={ariaLabel ?? t('home.gauge.meterAria')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent != null ? clamped : undefined}
      aria-valuetext={scanning
        ? t('home.gauge.meterChecking')
        : percent != null
          ? `${formattedNum} ${unitLabel}`
          : t('home.gauge.meterNoData')}
    >
      <svg
        className={`vb-gauge-svg${scanning ? ' is-scanning' : ''}`}
        viewBox="0 0 224 122"
        aria-hidden="true"
      >
        <path
          className="vb-gauge-guide-arc"
          d={guideArcPath}
          fill="none"
          strokeWidth="1"
          strokeDasharray="2 4"
        />
        {ticks.map((tick) => {
          const active = !scanning && tick.i < filledTicks;
          const isLead = active && tick.i === filledTicks - 1;
          const opacity = active
            ? Number((0.7 + (tick.i / Math.max(1, filledTicks)) * 0.3).toFixed(2))
            : 1;
          return (
            <line
              key={tick.i}
              className={
                active
                  ? `vb-gauge-tick is-active is-tone-${tone}${isLead ? ' is-lead' : ''}`
                  : 'vb-gauge-tick'
              }
              style={scanning ? { animationDelay: `${tick.i * 32}ms` } : undefined}
              x1={tick.x1}
              y1={tick.y1}
              x2={tick.x2}
              y2={tick.y2}
              strokeOpacity={opacity}
              strokeWidth={tick.isMajor ? '4.4' : '3.8'}
              strokeLinecap="round"
            />
          );
        })}
      </svg>
      <div className="vb-gauge-center">
        <span className="vb-gauge-num" data-testid="flint-home-gauge-value">
          {scanning ? t('home.gauge.meterChecking') : formattedNum}
        </span>
        {!scanning && percent != null && unitLabel ? (
          <span className="vb-gauge-unit">{unitLabel}</span>
        ) : null}
      </div>
    </div>
  );
};
