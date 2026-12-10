import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import React, { useEffect, useRef } from 'react';
import { channelCssRgb, formatUsd, splitToken } from './homeFormat';
import type { HomeTelemetrySnapshot } from './homeTelemetryTypes';

export interface HomePosterModalProps {
  open: boolean;
  snapshot: HomeTelemetrySnapshot;
  onClose: () => void;
  onNotify: (message: string) => void;
}

const HEAT_RGB_DARK: ReadonlyArray<readonly [number, number, number]> = [
  [27, 34, 52],
  [49, 44, 98],
  [82, 66, 173],
  [122, 99, 230],
  [174, 154, 255],
];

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

function drawPosterCanvas(canvas: HTMLCanvasElement, snap: HomeTelemetrySnapshot, unpriced: string): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;

  ctx.fillStyle = 'rgb(9, 12, 20)';
  ctx.fillRect(0, 0, W, H);

  const g1 = ctx.createRadialGradient(220, 40, 10, 220, 40, 440);
  g1.addColorStop(0, 'rgba(99, 148, 255, 0.24)');
  g1.addColorStop(1, 'rgba(9, 12, 20, 0)');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);

  const g2 = ctx.createRadialGradient(780, 480, 10, 780, 480, 380);
  g2.addColorStop(0, 'rgba(167, 139, 250, 0.22)');
  g2.addColorStop(1, 'rgba(9, 12, 20, 0)');
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);

  drawRoundRect(ctx, 24, 24, W - 48, H - 48, 22);
  ctx.fillStyle = 'rgba(17, 21, 32, 0.86)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const rangeNames: Record<string, string> = {
    '7d': '近 7 天',
    '30d': '近 30 天',
    '90d': '近 90 天',
    all: '全年',
  };
  const subTag = `FLINT 算力战报 · ${rangeNames[snap.range] || '近 90 天'}${snap.focusLabel ? ` · ${snap.focusLabel}` : ''}`;
  ctx.fillStyle = 'rgb(123, 140, 255)';
  ctx.font = '600 14px "Inter", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(subTag, 56, 70);

  ctx.fillStyle = 'rgb(242, 245, 252)';
  ctx.font = '800 58px "JetBrains Mono", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(splitToken(snap.focusTotal).text, 54, 142);

  ctx.fillStyle = 'rgb(158, 170, 194)';
  ctx.font = '500 18px "Inter", "Microsoft YaHei UI", sans-serif';
  ctx.fillText(`Tokens · 连续活跃 ${snap.currentStreak} 天 · ${snap.sessions ?? '—'} 次会话`, 56, 174);

  // Right Top Badges
  drawRoundRect(ctx, 610, 56, 142, 92, 14);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.stroke();
  ctx.fillStyle = 'rgb(103, 116, 142)';
  ctx.font = '600 11px "JetBrains Mono", sans-serif';
  ctx.fillText('CACHE HIT', 626, 80);
  ctx.fillStyle = 'rgb(52, 211, 153)';
  ctx.font = '800 32px "JetBrains Mono", sans-serif';
  ctx.fillText(snap.cacheHitPct === null ? '—' : `${snap.cacheHitPct}%`, 626, 126);

  drawRoundRect(ctx, 766, 56, 142, 92, 14);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
  ctx.stroke();
  ctx.fillStyle = 'rgb(103, 116, 142)';
  ctx.font = '600 11px "JetBrains Mono", sans-serif';
  ctx.fillText('EST. COST', 782, 80);
  ctx.fillStyle = 'rgb(242, 245, 252)';
  ctx.font = '800 32px "JetBrains Mono", sans-serif';
  ctx.fillText(snap.hasPricedUsage === false ? '—' : formatUsd(snap.pricedCostSum), 782, 126);

  // 52-week dot constellation
  let maxY = 1;
  for (const d of snap.heatDays) {
    if (d.total > maxY) maxY = d.total;
  }
  const startX = 56;
  const startY = 212;
  const step = 16.4;
  const sizes = [5, 8.5, 10, 11.5, 12.5];
  snap.heatDays.forEach((d, idx) => {
    const col = Math.floor(idx / 7);
    const row = idx % 7;
    const r = d.total / maxY;
    const lv = d.total <= 0 ? 0 : r < 0.2 ? 1 : r < 0.45 ? 2 : r < 0.72 ? 3 : 4;
    const size = sizes[lv];
    const cx = startX + col * step + (12.5 - size) / 2;
    const cy = startY + row * 16 + (12.5 - size) / 2;
    const [hr, hg, hb] = HEAT_RGB_DARK[lv];
    drawRoundRect(ctx, cx, cy, size, size, 2.5);
    ctx.fillStyle = `rgb(${hr}, ${hg}, ${hb})`;
    ctx.fill();
  });

  // Bottom: Top Channels Distribution
  ctx.fillStyle = 'rgb(158, 170, 194)';
  ctx.font = '600 13px "Inter", "Microsoft YaHei UI", sans-serif';
  ctx.fillText('算力渠道流量分布', 56, 366);

  const channels = snap.channels
    .filter(ch => ch.focusTokens > 0)
    .sort((a, b) => b.focusTokens - a.focusTokens)
    .slice(0, 5);
  const maxC = channels[0] ? Math.max(1, channels[0].focusTokens) : 1;

  channels.forEach((ch, idx) => {
    const y = 392 + idx * 30;
    const colCss = channelCssRgb(ch.series, 'dark');
    ctx.fillStyle = colCss;
    ctx.beginPath();
    ctx.arc(62, y - 4, 4.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = 'rgb(242, 245, 252)';
    ctx.font = '600 13px "Inter", "Microsoft YaHei UI", sans-serif';
    ctx.fillText(ch.name.slice(0, 16), 78, y);

    const barX = 230;
    const barMaxW = 470;
    const barW = ch.focusTokens > 0 ? Math.max(8, (ch.focusTokens / maxC) * barMaxW) : 0;
    drawRoundRect(ctx, barX, y - 10, barMaxW, 8, 4);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
    ctx.fill();
    if (barW > 0) {
      drawRoundRect(ctx, barX, y - 10, barW, 8, 4);
      ctx.fillStyle = colCss;
      ctx.fill();
    }

    ctx.fillStyle = 'rgb(242, 245, 252)';
    ctx.font = '700 13px "JetBrains Mono", sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(splitToken(ch.focusTokens).text, 816, y);
    ctx.fillStyle = 'rgb(158, 170, 194)';
    ctx.fillText(ch.priced ? formatUsd(ch.costUSD) : unpriced, 904, y);
    ctx.textAlign = 'left';
  });
}

export const HomePosterModal: React.FC<HomePosterModalProps> = ({
  open,
  snapshot,
  onClose,
  onNotify,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const unpriced = t('usage.unpriced');
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!open || !canvasRef.current) return;
    drawPosterCanvas(canvasRef.current, snapshot, unpriced);
  }, [open, snapshot, unpriced]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const a = document.createElement('a');
    a.download = 'flint-telemetry-poster.png';
    a.href = canvas.toDataURL('image/png');
    a.click();
    onNotify('已导出高清战报海报 PNG');
  };

  const handleCopy = () => {
    const text = `Flint 算力战报：累计 ${splitToken(snapshot.focusTotal).text} Tokens · 连续活跃 ${snapshot.currentStreak} 天 · 缓存命中率 ${snapshot.cacheHitPct === null ? '—' : `${snapshot.cacheHitPct}%`} · 估算费用 ${snapshot.hasPricedUsage === false ? unpriced : formatUsd(snapshot.pricedCostSum)}`;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => onNotify('已复制战报摘要文案'),
        () => onNotify(`摘要：${text}`),
      );
    } else {
      onNotify(`摘要：${text}`);
    }
  };

  return (
    <div
      className="flint-home__modal-backdrop is-open"
      data-testid="flint-home-poster-modal"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div className="flint-home__modal-card" role="dialog" aria-modal="true" aria-label="导出算力战报海报">
        <div className="flint-home__modal-head">
          <div>
            <div className="flint-home__modal-title">算力战报海报预览</div>
            <div className="flint-home__modal-sub">本地实时 Canvas 绘制，包含当前筛选区间与渠道分布</div>
          </div>
          <button
            type="button"
            className="flint-home__icon-btn"
            aria-label="关闭"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="flint-home__modal-canvas-wrap">
          <canvas ref={canvasRef} width={960} height={580} />
        </div>

        <div className="flint-home__modal-foot">
          <span className="flint-home__modal-hint flint-home__mono">960 × 580 · PNG</span>
          <div className="flint-home__modal-actions">
            <button type="button" className="flint-home__btn-ghost" onClick={handleCopy}>
              复制摘要文案
            </button>
            <button type="button" className="flint-home__btn-primary" onClick={handleDownload}>
              下载高清 PNG
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
