import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

export type VibeVuTone = 'accent' | 'healthy' | 'warning' | 'danger' | 'stale' | 'muted';

export interface VibeVuLedRow {
  key: string;
  name: string;
  /** 0..100 fill percentage mapped onto 16 recessed LED segments */
  percent: number;
  /** Formatted right-hand readout (e.g. "82%" or "12.4M") */
  valueLabel: string;
  /** Quota mode lights segments red (0–2) / amber (3–5) / green (6–15); otherwise uniform accent */
  isQuota: boolean;
  tone?: 'ok' | 'warn' | 'low' | 'accent';
  title?: string;
}

export interface VibeAnalogVuMeterProps {
  /** 0..100 or null when unknown/unavailable */
  percent: number | null;
  /** Short uppercase code stamped on bottom-left of dial (e.g. "WEEK RESERVE", "5H WINDOW", "CACHE HIT") */
  stampCode: string;
  /** Subtitle stamped beneath stampCode (e.g. reset countdown or ledger description) */
  stampSub: string;
  /** Top-right pilot label (e.g. "LIVE", "LOW", "SYNC", "CACHE") */
  pilotLabel: string;
  tone?: VibeVuTone;
  scanning?: boolean;
  ariaLabel?: string;
  emptyLabel?: string;
  /** Incrementing this counter triggers a crisp sweep-to-zero-and-back calibration animation */
  calibrationKey?: number;
  /** 16-segment recessed LED pool/model bars rendered beneath the dial bezel */
  ledRows?: VibeVuLedRow[];
  onLedRowClick?: (row: VibeVuLedRow) => void;
  onCalibrate?: () => void;
}

const CX = 160;
const CY = 158;
const MIN_DEG = -58;
const MAX_DEG = 58;
const LED_SEGMENTS = 16;

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function degToRad(d: number): number {
  return ((d - 90) * Math.PI) / 180;
}

function pctToDeg(p: number): number {
  return MIN_DEG + (clampPct(p) / 100) * (MAX_DEG - MIN_DEG);
}

function arcPath(r: number, a1: number, a2: number): string {
  const r1 = degToRad(a1);
  const r2 = degToRad(a2);
  return `M ${(CX + r * Math.cos(r1)).toFixed(2)} ${(CY + r * Math.sin(r1)).toFixed(2)} A ${r} ${r} 0 0 1 ${(CX + r * Math.cos(r2)).toFixed(2)} ${(CY + r * Math.sin(r2)).toFixed(2)}`;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function formatReadout(percent: number | null, emptyLabel: string): string {
  if (percent == null || !Number.isFinite(percent)) return emptyLabel;
  const clamped = clampPct(percent);
  return Number.isInteger(clamped) ? `${clamped}` : clamped.toFixed(1);
}

/**
 * Smartisan-inspired milled analog VU meter with damped-spring needle physics
 * and a 16-segment recessed LED bank.
 */
export const VibeAnalogVuMeter: React.FC<VibeAnalogVuMeterProps> = ({
  percent,
  stampCode,
  stampSub,
  pilotLabel,
  tone = 'accent',
  scanning = false,
  ariaLabel,
  emptyLabel = '—',
  calibrationKey = 0,
  ledRows = [],
  onLedRowClick,
  onCalibrate,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const rawUid = useId();
  const shadowFilterId = `vb-vu-needle-shadow-${rawUid.replace(/:/g, '')}`;

  const hasValue = percent != null && Number.isFinite(percent);
  const clamped = hasValue ? clampPct(percent) : 0;
  const targetDeg = hasValue && !scanning ? pctToDeg(clamped) : MIN_DEG;

  const [displayDeg, setDisplayDeg] = useState<number>(targetDeg);
  const [sweepingDown, setSweepingDown] = useState(false);
  const [localCalibTick, setLocalCalibTick] = useState(0);
  const calibTimerRef = useRef<number | null>(null);
  const lastCalibKeyRef = useRef<number>(calibrationKey);
  const lastLocalTickRef = useRef<number>(0);

  // Clean up pending calibration timeout on unmount
  useEffect(() => () => {
    if (calibTimerRef.current != null && typeof window !== 'undefined') {
      window.clearTimeout(calibTimerRef.current);
      calibTimerRef.current = null;
    }
  }, []);

  // Trigger damped return-to-zero calibration sweep on bezel click or parent refresh
  useEffect(() => {
    const extChanged = calibrationKey !== lastCalibKeyRef.current;
    const localChanged = localCalibTick !== lastLocalTickRef.current;
    if (!extChanged && !localChanged) {
      setSweepingDown(false);
      setDisplayDeg(targetDeg);
      return;
    }
    lastCalibKeyRef.current = calibrationKey;
    lastLocalTickRef.current = localCalibTick;

    if (prefersReducedMotion() || typeof window === 'undefined') {
      setSweepingDown(false);
      setDisplayDeg(targetDeg);
      return;
    }

    if (calibTimerRef.current != null) {
      window.clearTimeout(calibTimerRef.current);
    }
    setSweepingDown(true);
    setDisplayDeg(MIN_DEG);
    calibTimerRef.current = window.setTimeout(() => {
      setSweepingDown(false);
      setDisplayDeg(targetDeg);
      calibTimerRef.current = null;
    }, 220);
  }, [calibrationKey, localCalibTick, targetDeg]);

  // Precompute 50 precision dial ticks (0..100 step 2) and warning/danger arcs
  const scaleGeometry = useMemo(() => {
    const baseArc = arcPath(106, MIN_DEG, MAX_DEG);
    const dangerArc = arcPath(106, pctToDeg(0), pctToDeg(20));
    const warnArc = arcPath(106, pctToDeg(20.6), pctToDeg(40));
    const innerArc = arcPath(86, MIN_DEG + 4, MAX_DEG - 4);

    const ticks: Array<{
      p: number;
      x1: string;
      y1: string;
      x2: string;
      y2: string;
      isMajor: boolean;
      isMid: boolean;
      isRed: boolean;
      labelX: string;
      labelY: string;
    }> = [];

    for (let p = 0; p <= 100; p += 2) {
      const rad = degToRad(pctToDeg(p));
      const isMajor = p % 20 === 0;
      const isMid = !isMajor && p % 10 === 0;
      const rOut = 122;
      const rIn = isMajor ? 110 : isMid ? 114 : 117.5;
      const rLbl = 134;
      ticks.push({
        p,
        x1: (CX + rIn * Math.cos(rad)).toFixed(1),
        y1: (CY + rIn * Math.sin(rad)).toFixed(1),
        x2: (CX + rOut * Math.cos(rad)).toFixed(1),
        y2: (CY + rOut * Math.sin(rad)).toFixed(1),
        isMajor,
        isMid,
        isRed: p <= 20,
        labelX: (CX + rLbl * Math.cos(rad)).toFixed(1),
        labelY: (CY + rLbl * Math.sin(rad) + 3.5).toFixed(1),
      });
    }

    return { baseArc, dangerArc, warnArc, innerArc, ticks };
  }, []);

  const pilotClass =
    tone === 'danger'
      ? 'is-low'
      : tone === 'warning' || tone === 'stale'
        ? 'is-warn'
        : tone === 'muted'
          ? 'is-muted'
          : '';

  const digitalClass =
    tone === 'danger'
      ? 'is-low'
      : tone === 'warning' || tone === 'stale'
        ? 'is-warn'
        : '';

  const formattedNum = formatReadout(percent, emptyLabel);

  const handleBezelActivate = () => {
    setLocalCalibTick((n) => n + 1);
    onCalibrate?.();
  };

  const handleBezelKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      handleBezelActivate();
    }
  };

  const needleTransition = sweepingDown
    ? 'transform 210ms var(--flint-ease-snappy)'
    : 'transform 680ms var(--flint-ease-arc)';

  return (
    <div className="vb-vu-assembly">
      <div
        className={`vb-vu-bezel is-tone-${tone}`}
        role="meter"
        tabIndex={0}
        aria-label={ariaLabel ?? t('home.gauge.meterAria')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={hasValue ? clamped : undefined}
        aria-valuetext={
          scanning
            ? t('home.gauge.meterChecking')
            : hasValue
              ? `${formattedNum}% ${stampCode}`
              : t('home.gauge.meterNoData')
        }
        title={t('home.vu.calibrateHint')}
        data-testid="flint-home-vu-bezel"
        onClick={handleBezelActivate}
        onKeyDown={handleBezelKeyDown}
      >
        <div className="vb-vu-window">
          <div className="vb-vu-lamp" aria-hidden="true" />
          <div className="vb-vu-pilot" aria-hidden="true">
            <span className={`vb-vu-pilot-led ${pilotClass}${scanning ? ' is-scanning' : ''}`} />
            <span>{pilotLabel}</span>
          </div>

          <svg
            className="vb-vu-svg"
            viewBox="0 0 320 164"
            preserveAspectRatio="xMidYMax meet"
            aria-hidden="true"
          >
            <defs>
              <filter id={shadowFilterId} x="-25%" y="-25%" width="150%" height="150%">
                <feDropShadow className="vb-vu-drop-shadow" dx="1.2" dy="2.5" stdDeviation="1.6" />
              </filter>
            </defs>

            <g className="vb-vu-scale">
              <path d={scaleGeometry.baseArc} className="vb-vu-arc-base" fill="none" strokeWidth="1.2" strokeLinecap="round" />
              <path d={scaleGeometry.dangerArc} className="vb-vu-arc-danger" fill="none" strokeWidth="3.6" strokeLinecap="round" />
              <path d={scaleGeometry.warnArc} className="vb-vu-arc-warn" fill="none" strokeWidth="2.4" strokeLinecap="round" opacity="0.88" />
              <path d={scaleGeometry.innerArc} className="vb-vu-arc-inner" fill="none" strokeWidth="0.7" opacity="0.55" />

              {scaleGeometry.ticks.map((tick) => (
                <React.Fragment key={tick.p}>
                  <line
                    x1={tick.x1}
                    y1={tick.y1}
                    x2={tick.x2}
                    y2={tick.y2}
                    className={`vb-vu-tick${tick.isRed ? ' is-red' : tick.isMajor ? ' is-major' : ''}`}
                    strokeWidth={tick.isMajor ? 1.7 : tick.isMid ? 1.15 : 0.85}
                    strokeLinecap="round"
                  />
                  {tick.isMajor ? (
                    <text
                      x={tick.labelX}
                      y={tick.labelY}
                      textAnchor="middle"
                      className={`vb-vu-tick-label${tick.isRed ? ' is-red' : ''}`}
                    >
                      {tick.p}
                    </text>
                  ) : null}
                </React.Fragment>
              ))}

              <text
                x={CX}
                y={95}
                textAnchor="middle"
                className="vb-vu-watermark"
              >
                FLINT · VU
              </text>
            </g>

            <g
              className={`vb-vu-needle-group${scanning ? ' is-scanning' : ''}`}
              data-testid="flint-home-vu-needle"
              data-angle={displayDeg.toFixed(1)}
              style={{
                transform: `rotate(${displayDeg.toFixed(2)}deg)`,
                transition: needleTransition,
              }}
            >
              <polygon
                points="158.7,158 161.3,158 160.55,34 159.45,34"
                className="vb-vu-needle-body"
                filter={`url(#${shadowFilterId})`}
              />
              <polygon
                points="159.5,158 160.2,158 160.15,34 159.85,34"
                className="vb-vu-needle-sheen"
              />
            </g>
          </svg>

          <div className="vb-vu-stamp-left">
            <span className="vb-vu-stamp-code">{stampCode}</span>
            <span className="vb-vu-stamp-reset" title={stampSub}>{stampSub}</span>
          </div>

          <div className="vb-vu-stamp-right" data-testid="flint-home-gauge-value">
            <span className={`vb-vu-digital-val${digitalClass ? ` ${digitalClass}` : ''}`}>
              {scanning ? t('home.gauge.meterChecking') : formattedNum}
            </span>
            {!scanning && hasValue ? (
              <span className="vb-vu-digital-unit">%</span>
            ) : null}
          </div>

          <div className="vb-vu-pivot-cap" aria-hidden="true" />
          <div className="vb-vu-glass" aria-hidden="true" />
        </div>
      </div>

      {ledRows.length > 0 ? (
        <div className="vb-led-bank" data-testid="flint-home-led-bank">
          {ledRows.map((row) => {
            const litCount = Math.round((clampPct(row.percent) / 100) * LED_SEGMENTS);
            const rowTone =
              row.tone ?? (row.isQuota ? (row.percent < 20 ? 'low' : row.percent < 45 ? 'warn' : 'ok') : 'accent');
            return (
              <button
                key={row.key}
                type="button"
                className="vb-led-row"
                data-testid={`flint-home-led-row-${row.key}`}
                title={row.title ?? row.name}
                onClick={() => onLedRowClick?.(row)}
              >
                <span className="vb-led-name">{row.name}</span>
                <span className="vb-led-well" aria-hidden="true">
                  {Array.from({ length: LED_SEGMENTS }, (_, idx) => {
                    let cls = 'vb-led-seg';
                    if (idx < litCount) {
                      if (!row.isQuota) {
                        cls += ' on-accent';
                      } else if (idx < 3) {
                        cls += ' on-danger';
                      } else if (idx < 6) {
                        cls += ' on-warn';
                      } else {
                        cls += ' on-ok';
                      }
                    }
                    return <span key={idx} className={cls} />;
                  })}
                </span>
                <span
                  className={`vb-led-val${rowTone === 'low' ? ' is-low' : rowTone === 'warn' ? ' is-warn' : ''}`}
                >
                  {row.valueLabel}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};
