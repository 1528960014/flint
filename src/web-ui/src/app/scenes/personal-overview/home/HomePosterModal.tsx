import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import React, { useEffect, useRef, useState } from 'react';
import { Portal } from '@openbitfun/ui';
import { channelCssRgb, formatUsd, formatVibeTokens } from './homeFormat';
import type { HomeTelemetrySnapshot, HomeTimeRange } from './homeTelemetryTypes';

export type PosterThemeMode = 'dark' | 'light';

export interface HomePosterModalProps {
  open: boolean;
  snapshot: HomeTelemetrySnapshot;
  locale?: string;
  initialThemeMode?: PosterThemeMode;
  onClose: () => void;
  onNotify: (message: string, level?: 'success' | 'error') => void;
}

type RgbTuple = readonly [number, number, number];

const FALLBACK_ACCENT_DARK: RgbTuple = [232, 155, 82];
const FALLBACK_ACCENT_LIGHT: RgbTuple = [163, 70, 18];

const POSTER_RANGE_KEYS: Record<HomeTimeRange, string> = {
  today: 'home.poster.rangeToday',
  '7d': 'home.poster.range7d',
  '30d': 'home.poster.range30d',
  '90d': 'home.poster.range90d',
  all: 'home.poster.rangeAll',
};

/** Pre-localized strings handed to the bitmap painter (canvas text cannot call hooks). */
export interface PosterCanvasCopy {
  tag: string;
  tokensLine: string;
  cacheHitLabel: string;
  costLabel: string;
  channelTitle: string;
}

function detectDocumentThemeMode(fallback: PosterThemeMode): PosterThemeMode {
  if (typeof document === 'undefined') return fallback;
  const attr = document.documentElement.getAttribute('data-openbitfun-appearance-mode');
  if (attr === 'dark' || attr === 'light') return attr;
  return fallback;
}

function parseColorToRgb(raw: string): RgbTuple | null {
  const value = raw.trim();
  if (!value) return null;

  const hex3 = /^#([0-9a-f]{3})$/i.exec(value);
  if (hex3) {
    const [r, g, b] = hex3[1].split('').map((c) => parseInt(c + c, 16));
    return [r, g, b];
  }

  const hex6 = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(value);
  if (hex6) {
    const h = hex6[1];
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
    ];
  }

  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(value);
  if (rgbMatch) {
    const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
    return [
      clamp(Number(rgbMatch[1])),
      clamp(Number(rgbMatch[2])),
      clamp(Number(rgbMatch[3])),
    ];
  }

  return null;
}

export function resolveLiveAccentRgb(mode: PosterThemeMode): RgbTuple {
  const fallback = mode === 'light' ? FALLBACK_ACCENT_LIGHT : FALLBACK_ACCENT_DARK;
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback;

  try {
    const raw = window
      .getComputedStyle(document.documentElement)
      .getPropertyValue('--openbitfun-color-accent-default')
      .trim();

    const parsed = parseColorToRgb(raw);
    if (parsed) return parsed;

    // Fallback normalization via probe element for CSS color-mix() or named colors
    if (raw && document.body) {
      const probe = document.createElement('span');
      probe.style.color = raw;
      probe.style.display = 'none';
      document.body.appendChild(probe);
      const computed = window.getComputedStyle(probe).color;
      probe.remove();
      const probed = parseColorToRgb(computed);
      if (probed) return probed;
    }
  } catch {
    // Ignore computed style errors in non-browser environments
  }
  return fallback;
}

function mixRgb(base: RgbTuple, target: RgbTuple, ratio: number): RgbTuple {
  const t = Math.max(0, Math.min(1, ratio));
  return [
    Math.round(base[0] + (target[0] - base[0]) * t),
    Math.round(base[1] + (target[1] - base[1]) * t),
    Math.round(base[2] + (target[2] - base[2]) * t),
  ];
}

function rgbStr(rgb: RgbTuple, alpha?: number): string {
  return alpha === undefined
    ? `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`
    : `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

interface PosterPalette {
  canvasBg: string;
  cardBg: string;
  cardBorder: string;
  glow1: string;
  glow1Fade: string;
  glow2: string;
  glow2Fade: string;
  accentText: string;
  accentBar: string;
  primaryText: string;
  secondaryText: string;
  mutedText: string;
  footerText: string;
  statBg: string;
  statBorder: string;
  successText: string;
  trackBg: string;
  heatScale: ReadonlyArray<RgbTuple>;
}

function buildPosterPalette(mode: PosterThemeMode, accent: RgbTuple): PosterPalette {
  if (mode === 'light') {
    const heatBase: RgbTuple = [235, 234, 229];
    return {
      canvasBg: '#f6f5f1',
      cardBg: 'rgba(255, 255, 255, 0.96)',
      cardBorder: 'rgba(31, 30, 28, 0.1)',
      glow1: rgbStr(accent, 0.16),
      glow1Fade: 'rgba(246, 245, 241, 0)',
      glow2: rgbStr(accent, 0.08),
      glow2Fade: 'rgba(246, 245, 241, 0)',
      accentText: rgbStr(accent),
      accentBar: rgbStr(accent),
      primaryText: '#1c1b18',
      secondaryText: 'rgba(28, 27, 24, 0.68)',
      mutedText: 'rgba(28, 27, 24, 0.56)',
      footerText: 'rgba(28, 27, 24, 0.45)',
      statBg: 'rgba(28, 27, 24, 0.035)',
      statBorder: 'rgba(28, 27, 24, 0.09)',
      successText: '#157a3c',
      trackBg: 'rgba(28, 27, 24, 0.08)',
      heatScale: [
        heatBase,
        mixRgb(heatBase, accent, 0.28),
        mixRgb(heatBase, accent, 0.52),
        mixRgb(heatBase, accent, 0.76),
        accent,
      ],
    };
  }

  const heatBase: RgbTuple = [34, 35, 40];
  return {
    canvasBg: '#161618',
    cardBg: 'rgba(27, 28, 32, 0.95)',
    cardBorder: 'rgba(255, 255, 255, 0.1)',
    glow1: rgbStr(accent, 0.22),
    glow1Fade: 'rgba(22, 22, 24, 0)',
    glow2: 'rgba(255, 255, 255, 0.05)',
    glow2Fade: 'rgba(22, 22, 24, 0)',
    accentText: rgbStr(mixRgb(accent, [255, 255, 255], 0.14)),
    accentBar: rgbStr(accent),
    primaryText: '#f4f4f6',
    secondaryText: 'rgba(244, 244, 246, 0.66)',
    mutedText: 'rgba(244, 244, 246, 0.56)',
    footerText: 'rgba(244, 244, 246, 0.44)',
    statBg: 'rgba(255, 255, 255, 0.05)',
    statBorder: 'rgba(255, 255, 255, 0.09)',
    successText: '#5ee08e',
    trackBg: 'rgba(255, 255, 255, 0.08)',
    heatScale: [
      heatBase,
      mixRgb(heatBase, accent, 0.28),
      mixRgb(heatBase, accent, 0.52),
      mixRgb(heatBase, accent, 0.76),
      accent,
    ],
  };
}

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let end = text.length;
  while (end > 1 && ctx.measureText(`${text.slice(0, end)}…`).width > maxWidth) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

function drawPosterCanvas(
  canvas: HTMLCanvasElement,
  snap: HomeTelemetrySnapshot,
  copy: PosterCanvasCopy,
  unpriced: string,
  locale: string,
  mode: PosterThemeMode,
  accentRgb: RgbTuple,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  const palette = buildPosterPalette(mode, accentRgb);

  ctx.fillStyle = palette.canvasBg;
  ctx.fillRect(0, 0, W, H);

  const g1 = ctx.createRadialGradient(220, 40, 10, 220, 40, 440);
  g1.addColorStop(0, palette.glow1);
  g1.addColorStop(1, palette.glow1Fade);
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);

  const g2 = ctx.createRadialGradient(820, 500, 10, 820, 500, 380);
  g2.addColorStop(0, palette.glow2);
  g2.addColorStop(1, palette.glow2Fade);
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);

  drawRoundRect(ctx, 24, 24, W - 48, H - 48, 18);
  ctx.fillStyle = palette.cardBg;
  ctx.fill();
  ctx.strokeStyle = palette.cardBorder;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.fillStyle = palette.accentText;
  ctx.font = '700 14px "SF Pro Display", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(fitText(ctx, copy.tag, W - 120), 56, 70);

  ctx.fillStyle = palette.primaryText;
  ctx.font = '800 54px "SF Mono", "Microsoft YaHei UI", monospace';
  ctx.fillText(formatVibeTokens(snap.focusTotal, locale), 54, 140);

  ctx.fillStyle = palette.secondaryText;
  ctx.font = '500 15px "SF Pro Text", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(copy.tokensLine, 56, 174);

  const stats = [
    {
      label: copy.cacheHitLabel,
      val: snap.cacheHitPct != null ? `${snap.cacheHitPct}%` : '—',
      col: palette.successText,
    },
    {
      label: copy.costLabel,
      val: snap.hasPricedUsage ? formatUsd(snap.pricedCostSum) : unpriced,
      col: palette.primaryText,
    },
  ];
  stats.forEach((st, idx) => {
    const x = 626 + idx * 172;
    drawRoundRect(ctx, x, 86, 158, 86, 12);
    ctx.fillStyle = palette.statBg;
    ctx.fill();
    ctx.strokeStyle = palette.statBorder;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = palette.mutedText;
    ctx.font = '600 11.5px "SF Pro Text", "Microsoft YaHei UI", sans-serif';
    ctx.fillText(fitText(ctx, st.label, 134), x + 12, 112);

    ctx.fillStyle = st.col;
    ctx.font = '700 26px "SF Mono", monospace';
    ctx.fillText(fitText(ctx, st.val, 134), x + 12, 152);
  });

  // 52-week Heatmap matrix (respecting inRange)
  const cell = 13;
  const gap = 4;
  const ox = 56;
  const oy = 212;
  const maxDay = Math.max(1, ...snap.heatDays.filter((d) => d.inRange !== false).map((d) => d.total));
  snap.heatDays.forEach((d, idx) => {
    const c = Math.floor(idx / 7);
    const r = idx % 7;
    const out = d.inRange === false;
    const ratio = out ? 0 : d.total / maxDay;
    const lv = out || d.total <= 0 ? 0 : ratio < 0.2 ? 1 : ratio < 0.45 ? 2 : ratio < 0.72 ? 3 : 4;
    const rgb = palette.heatScale[lv];
    ctx.fillStyle = out ? rgbStr(rgb, 0.35) : rgbStr(rgb);
    drawRoundRect(ctx, ox + c * (cell + gap), oy + r * (cell + gap), cell, cell, 3.5);
    ctx.fill();
  });

  // Active-slice channel breakdown bars
  const activeChannels = snap.channels.filter((ch) => ch.focusTokens > 0);
  const channels = activeChannels.slice(0, 4);
  const denom = Math.max(1, snap.focusTotal);
  const baseY = 362;
  ctx.fillStyle = palette.mutedText;
  ctx.font = '600 12px "SF Pro Text", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(copy.channelTitle, 56, baseY);

  channels.forEach((ch, idx) => {
    const y = baseY + 26 + idx * 36;
    const pct = Math.min(100, Math.round((ch.focusTokens / denom) * 100));
    ctx.fillStyle = palette.primaryText;
    ctx.font = '600 13px "SF Pro Text", "Microsoft YaHei UI", sans-serif';
    ctx.fillText(fitText(ctx, ch.name, 148), 56, y);

    drawRoundRect(ctx, 214, y - 10, 512, 10, 5);
    ctx.fillStyle = palette.trackBg;
    ctx.fill();

    drawRoundRect(ctx, 214, y - 10, Math.max(8, Math.round((512 * pct) / 100)), 10, 5);
    ctx.fillStyle = idx === 0 ? palette.accentBar : channelCssRgb(ch.series, mode);
    ctx.fill();

    ctx.fillStyle = palette.secondaryText;
    ctx.font = '600 12.5px "SF Mono", monospace';
    ctx.fillText(
      `${formatVibeTokens(ch.focusTokens, locale)} · ${pct}%`,
      742,
      y,
    );
  });

  ctx.fillStyle = palette.footerText;
  ctx.font = '500 12px "SF Mono", monospace';
  const today = new Date().toISOString().slice(0, 10);
  ctx.fillText(`FLINT WORKBENCH · ${today}`, 56, H - 50);
  ctx.fillText('flint.daydream.click', W - 210, H - 50);
}

export const HomePosterModal: React.FC<HomePosterModalProps> = ({
  open,
  snapshot,
  locale = 'zh-CN',
  initialThemeMode,
  onClose,
  onNotify,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const resolvedDefaultMode: PosterThemeMode = initialThemeMode ?? detectDocumentThemeMode('dark');
  const [posterMode, setPosterMode] = useState<PosterThemeMode>(resolvedDefaultMode);

  useEffect(() => {
    if (open) {
      setPosterMode(initialThemeMode ?? detectDocumentThemeMode('dark'));
    }
  }, [open, initialThemeMode]);

  // Initial focus + focus restore (escape/pointer-outside ordering is owned by the OverlayLayer stack).
  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();
    return () => {
      previousFocusRef.current?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open || !canvasRef.current) return;
    const accentRgb = resolveLiveAccentRgb(posterMode);
    const rangeLabel = t(POSTER_RANGE_KEYS[snapshot.range] ?? 'home.poster.range7d');
    const scope = snapshot.focusLabel
      ? t('home.poster.canvasFocusScope', { label: snapshot.focusLabel })
      : t('home.poster.canvasAllSources');
    const sessionsText = snapshot.sessions != null
      ? t('home.poster.canvasSessionsSuffix', { count: snapshot.sessions })
      : '';
    const streakText = snapshot.annualActivityReady === false
      ? t('home.poster.canvasAnnualNotReady')
      : t('home.poster.canvasStreak', { count: snapshot.currentStreak });
    const copy: PosterCanvasCopy = {
      tag: t('home.poster.canvasTag', { range: rangeLabel, scope }),
      tokensLine: t('home.poster.canvasStatsLine', {
        streak: streakText,
        requests: snapshot.requests.toLocaleString('en-US'),
        sessions: sessionsText,
      }),
      cacheHitLabel:
        snapshot.cacheHitQuality === 'partial'
          ? snapshot.cacheCoveragePct != null
            ? t('home.poster.canvasCacheHitCoverage', { percent: snapshot.cacheCoveragePct })
            : t('home.poster.canvasCacheHitPartial')
          : t('home.poster.canvasCacheHit'),
      costLabel:
        snapshot.hasPricedUsage && (snapshot.unpricedTokens ?? 0) > 0
          ? t('home.poster.canvasPartialCost', { percent: snapshot.priceCoveragePct ?? 0 })
          : t('home.poster.canvasCost'),
      channelTitle: t('home.poster.canvasChannelBreakdown'),
    };
    drawPosterCanvas(canvasRef.current, snapshot, copy, t('usage.unpriced'), locale, posterMode, accentRgb);
  }, [open, snapshot, t, locale, posterMode]);

  if (!open) return null;

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const a = document.createElement('a');
      a.download = `flint-telemetry-${new Date().toISOString().slice(0, 10)}.png`;
      a.href = canvas.toDataURL('image/png');
      a.click();
      onNotify(t('home.poster.notifyDownloadStarted'), 'success');
    } catch {
      onNotify(t('home.poster.notifyDownloadFailed'), 'error');
    }
  };

  const handleCopySummary = async () => {
    const rangeLabel = t(POSTER_RANGE_KEYS[snapshot.range] ?? 'home.poster.range7d');
    const scopeText = snapshot.focusLabel
      ? t('home.poster.summaryScope', { label: snapshot.focusLabel })
      : t('home.poster.summaryAllSources');
    const costText = snapshot.hasPricedUsage
      ? `${formatUsd(snapshot.pricedCostSum)}${(snapshot.unpricedTokens ?? 0) > 0 ? t('home.poster.summaryPartialCostTag') : ''}`
      : t('usage.unpriced');
    const streakSummary = snapshot.annualActivityReady === false
      ? t('home.poster.canvasAnnualNotReady')
      : t('home.poster.canvasStreak', { count: snapshot.currentStreak });
    const cacheLabel =
      snapshot.cacheHitPct != null
        ? `${snapshot.cacheHitPct}%${
            snapshot.cacheHitQuality === 'partial'
              ? snapshot.cacheCoveragePct != null
                ? t('home.trend.coverageTag', { percent: snapshot.cacheCoveragePct })
                : t('home.kpi.partialStats')
              : ''
          }`
        : '—';
    const summary = t('home.poster.summaryText', {
      range: rangeLabel,
      scope: scopeText,
      tokens: formatVibeTokens(snapshot.focusTotal, locale),
      streak: streakSummary,
      cache: cacheLabel,
      cost: costText,
    });
    try {
      if (!navigator.clipboard?.writeText) {
        onNotify(t('home.poster.notifyClipboardUnsupported'), 'error');
        return;
      }
      await navigator.clipboard.writeText(summary);
      onNotify(t('home.poster.notifyCopied'), 'success');
    } catch {
      onNotify(t('home.poster.notifyCopyFailed'), 'error');
    }
  };

  return (
    <Portal
      open
      modal
      surfaceRef={surfaceRef}
      dismissOnEscape
      dismissOnPointerOutside
      onDismiss={onClose}
    >
      <div
        className="vb-poster-backdrop"
        data-testid="flint-home-poster-modal"
        data-poster-mode={posterMode}
        role="presentation"
      >
        <div
          ref={surfaceRef}
          className="vb-poster-card"
          role="dialog"
          aria-modal="true"
          aria-label={t('home.poster.dialogAria')}
        >
          <div className="vb-poster-head">
            <div>
              <h3 className="vb-poster-title">{t('home.poster.title')}</h3>
              <div className="vb-poster-sub">
                {t('home.poster.subtitle', {
                  mode: posterMode === 'dark' ? t('home.poster.modeDark') : t('home.poster.modeLight'),
                })}
              </div>
            </div>
            <div className="vb-poster-head-tools">
              <div className="vb-range-pills" role="group" aria-label={t('home.poster.styleAria')}>
                <button
                  type="button"
                  className={`vb-range-btn${posterMode === 'dark' ? ' is-active' : ''}`}
                  data-testid="flint-home-poster-mode-dark"
                  aria-pressed={posterMode === 'dark'}
                  onClick={() => setPosterMode('dark')}
                >
                  {t('home.poster.dark')}
                </button>
                <button
                  type="button"
                  className={`vb-range-btn${posterMode === 'light' ? ' is-active' : ''}`}
                  data-testid="flint-home-poster-mode-light"
                  aria-pressed={posterMode === 'light'}
                  onClick={() => setPosterMode('light')}
                >
                  {t('home.poster.light')}
                </button>
              </div>
              <button
                ref={closeBtnRef}
                type="button"
                className="vb-poster-btn"
                onClick={onClose}
              >
                {t('home.poster.close')}
              </button>
            </div>
          </div>

          <div className="vb-poster-stage">
            <canvas
              ref={canvasRef}
              className="vb-poster-canvas"
              width={1000}
              height={580}
            />
          </div>

          <div className="vb-poster-actions">
            <button type="button" className="vb-poster-btn" onClick={() => void handleCopySummary()}>
              {t('home.poster.copySummary')}
            </button>
            <button type="button" className="vb-poster-btn is-primary" onClick={handleDownload}>
              {t('home.poster.download')}
            </button>
          </div>
        </div>
      </div>
    </Portal>
  );
};
