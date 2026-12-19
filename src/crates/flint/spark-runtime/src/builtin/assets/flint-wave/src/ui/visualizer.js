/**
 * DPR 对齐高清声学可视化渲染器：
 * - 模式 1：苹果声波柱（Liquid Bars，居中镜像圆头柱 + 微峰值光点）
 * - 模式 2：丝带声纹（Harmonic Ribbon，三层平滑谐波曲线）
 * - 静态整曲概览声波进度条（悬停预览指针 + 已播主色填充）
 */

function resizeCanvas(canvas) {
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

export function renderSpectrumCanvas(canvas, { bars, peaks, accent, accentSoft, mode = 'bars', phase = 0 }) {
  const surface = resizeCanvas(canvas);
  if (!surface) return;
  const { ctx, w, h } = surface;
  ctx.clearRect(0, 0, w, h);

  if (mode === 'ribbon') {
    renderRibbon(ctx, w, h, bars, accent, accentSoft, phase);
    return;
  }

  const count = bars.length;
  const gap = w < 300 ? 2 : 3;
  const barW = Math.max(2, (w - gap * (count - 1)) / count);
  const centerY = h * 0.54;
  const maxHalfH = h * 0.44;

  const grad = ctx.createLinearGradient(0, centerY - maxHalfH, 0, centerY + maxHalfH);
  grad.addColorStop(0, accent || '#6da8ff');
  grad.addColorStop(0.5, accentSoft || accent || '#6da8ff');
  grad.addColorStop(1, accent || '#6da8ff');

  for (let i = 0; i < count; i++) {
    const val = Math.max(0.05, Math.min(1, bars[i] || 0));
    const halfH = Math.max(2.5, val * maxHalfH);
    const x = i * (barW + gap);
    const y = centerY - halfH;
    const totalH = halfH * 2;

    ctx.fillStyle = grad;
    ctx.globalAlpha = 0.45 + val * 0.55;
    drawRoundedRect(ctx, x, y, barW, totalH, barW * 0.5);
    ctx.fill();

    // 柔和峰值胶囊点，提升苹果声学仪表精致度
    const pk = Math.max(val, peaks ? (peaks[i] || 0) : 0);
    if (pk > 0.18) {
      const peakY = centerY - pk * maxHalfH - 4;
      ctx.globalAlpha = 0.72;
      ctx.fillStyle = accent || '#6da8ff';
      drawRoundedRect(ctx, x, Math.max(2, peakY), barW, 2.2, 1.1);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

function renderRibbon(ctx, w, h, bars, accent, accentSoft, phase) {
  const layers = [
    { amp: 1.0, alpha: 0.85, shift: 0, width: 2.2, color: accent || '#6da8ff' },
    { amp: 0.68, alpha: 0.45, shift: 1.3, width: 1.6, color: accentSoft || accent || '#6da8ff' },
    { amp: 0.42, alpha: 0.25, shift: 2.6, width: 1.2, color: accent || '#6da8ff' },
  ];
  const midY = h * 0.52;
  const maxAmp = h * 0.42;
  const count = bars.length;

  for (const layer of layers) {
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const x = t * w;
      const envelope = Math.sin(t * Math.PI);
      const energy = bars[i] || 0.06;
      const y =
        midY
        + Math.sin(t * Math.PI * 5 + phase + layer.shift) * energy * maxAmp * layer.amp * envelope;
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        const prevX = ((i - 1) / (count - 1)) * w;
        const cx = (prevX + x) * 0.5;
        ctx.quadraticCurveTo(prevX, y, cx, y);
      }
    }
    ctx.strokeStyle = layer.color;
    ctx.globalAlpha = layer.alpha;
    ctx.lineWidth = layer.width;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

export function renderWaveProgressCanvas(canvas, { peaks, progress = 0, hoverRatio = null, accent, mutedColor }) {
  const surface = resizeCanvas(canvas);
  if (!surface) return;
  const { ctx, w, h } = surface;
  ctx.clearRect(0, 0, w, h);

  const list = Array.isArray(peaks) && peaks.length > 0 ? peaks : new Array(72).fill(0.32);
  const count = list.length;
  const gap = w < 260 ? 1.5 : 2;
  const barW = Math.max(1.5, (w - gap * (count - 1)) / count);
  const centerY = h * 0.5;
  const maxH = h * 0.84;

  for (let i = 0; i < count; i++) {
    const ratio = (i + 0.5) / count;
    const amp = Math.max(0.14, Math.min(1, list[i] || 0.25));
    const bh = Math.max(3, amp * maxH);
    const x = i * (barW + gap);
    const y = centerY - bh * 0.5;

    const played = ratio <= progress;
    const hovered = hoverRatio !== null && ratio <= hoverRatio;
    if (played) {
      ctx.fillStyle = accent || '#6da8ff';
      ctx.globalAlpha = 0.95;
    } else if (hovered) {
      ctx.fillStyle = accent || '#6da8ff';
      ctx.globalAlpha = 0.45;
    } else {
      ctx.fillStyle = mutedColor || 'rgba(148, 163, 184, 0.34)';
      ctx.globalAlpha = 0.7;
    }
    drawRoundedRect(ctx, x, y, barW, bh, barW * 0.5);
    ctx.fill();
  }

  // 悬停预览细指针
  if (hoverRatio !== null) {
    const px = Math.max(1, Math.min(w - 1, hoverRatio * w));
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = accent || '#6da8ff';
    ctx.fillRect(px - 0.75, 1, 1.5, h - 2);
  }
  ctx.globalAlpha = 1;
}
