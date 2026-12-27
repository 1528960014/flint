/**
 * DPR 对齐高清声学可视化渲染器（精致克制版）：
 * - 模式 1：精细微柱（Fine Bars — 居中纤细胶囊柱 + 两端高斯柔化包络 + 柔和渐隐）
 * - 模式 2：丝带声纹（Harmonic Ribbon — 三层细腻发光贝塞尔谐波丝带 + 轻盈底晕）
 * - 模式 3：极简纯境（Minimal — 仅留极淡水平律动光丝，把舞台完全交给唱片封面）
 * - 底部进度轨：高密度微针波形轨道 + 发光播放头 + 悬停预览微指针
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

export function renderSpectrumCanvas(canvas, { bars, peaks, accent, accentSoft, mode = 'bars', phase = 0, playing = false }) {
  const surface = resizeCanvas(canvas);
  if (!surface) return;
  const { ctx, w, h } = surface;
  ctx.clearRect(0, 0, w, h);

  if (mode === 'minimal') {
    renderMinimalLine(ctx, w, h, bars, accent, accentSoft, phase, playing);
    return;
  }
  if (mode === 'ribbon') {
    renderRibbon(ctx, w, h, bars, accent, accentSoft, phase, playing);
    return;
  }

  // 精细微柱：固定纤细柱宽 + 宽松呼吸间距 + 两端自然渐隐包络
  const srcCount = bars.length || 48;
  const targetCount = Math.max(24, Math.min(srcCount, Math.floor(w / 7.5)));
  const barW = w < 260 ? 2 : 2.5;
  const totalBarsW = targetCount * barW;
  const gap = targetCount > 1 ? Math.min(7, (w - totalBarsW) / (targetCount - 1)) : 0;
  const usedW = totalBarsW + gap * (targetCount - 1);
  const startX = (w - usedW) * 0.5;
  const centerY = h * 0.52;
  const maxHalfH = h * 0.44;

  const grad = ctx.createLinearGradient(0, centerY - maxHalfH, 0, centerY + maxHalfH);
  grad.addColorStop(0, accentSoft || accent || '#7aa7e8');
  grad.addColorStop(0.5, accent || '#7aa7e8');
  grad.addColorStop(1, accentSoft || accent || '#7aa7e8');

  for (let i = 0; i < targetCount; i++) {
    const t = targetCount > 1 ? i / (targetCount - 1) : 0.5;
    // 对称轻盈包络，让视觉自然收拢于中轴两侧，绝不方正死板
    const edgeFade = Math.pow(Math.sin(t * Math.PI), 0.58);
    const srcIdx = Math.min(srcCount - 1, Math.floor(t * srcCount));
    const raw = bars[srcIdx] || 0;
    const idleBreath = 0.06 + 0.045 * Math.sin(phase * 1.4 + i * 0.34);
    const energy = playing ? Math.max(0.06, Math.min(1, raw * 0.92)) : idleBreath;
    const halfH = Math.max(1.8, energy * maxHalfH * (0.28 + 0.72 * edgeFade));
    const x = startX + i * (barW + gap);
    const y = centerY - halfH;
    const totalH = halfH * 2;

    ctx.fillStyle = grad;
    ctx.globalAlpha = (0.16 + energy * 0.66) * (0.28 + 0.72 * edgeFade);
    drawRoundedRect(ctx, x, y, barW, totalH, barW * 0.5);
    ctx.fill();

    // 柔和微峰值光点
    const pk = peaks ? (peaks[srcIdx] || 0) : 0;
    if (playing && pk > 0.28 && edgeFade > 0.35) {
      const peakY = centerY - pk * maxHalfH * (0.28 + 0.72 * edgeFade) - 3.5;
      ctx.globalAlpha = 0.48 * edgeFade;
      ctx.fillStyle = accentSoft || accent || '#7aa7e8';
      ctx.beginPath();
      ctx.arc(x + barW * 0.5, Math.max(2, peakY), 1.15, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

function renderRibbon(ctx, w, h, bars, accent, accentSoft, phase, playing) {
  const layers = [
    { amp: 0.92, alpha: 0.76, shift: 0, width: 1.9, freq: 3.6, color: accent || '#7aa7e8' },
    { amp: 0.64, alpha: 0.42, shift: 1.4, width: 1.4, freq: 4.8, color: accentSoft || accent || '#7aa7e8' },
    { amp: 0.38, alpha: 0.22, shift: 2.8, width: 1.0, freq: 6.2, color: accent || '#7aa7e8' },
  ];
  const midY = h * 0.52;
  const maxAmp = h * 0.42;
  const count = Math.max(32, bars.length || 48);

  for (const layer of layers) {
    ctx.beginPath();
    const pts = [];
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const x = t * w;
      const envelope = Math.pow(Math.sin(t * Math.PI), 1.15);
      const srcIdx = Math.min(bars.length - 1, Math.floor(t * bars.length));
      const energy = playing ? Math.max(0.08, bars[srcIdx] || 0.08) : 0.14;
      const y = midY + Math.sin(t * Math.PI * layer.freq + phase + layer.shift) * energy * maxAmp * layer.amp * envelope;
      pts.push({ x, y });
    }
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const cx = (pts[i].x + pts[i + 1].x) * 0.5;
      const cy = (pts[i].y + pts[i + 1].y) * 0.5;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, cx, cy);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, last.y);

    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, 'transparent');
    grad.addColorStop(0.14, layer.color);
    grad.addColorStop(0.86, layer.color);
    grad.addColorStop(1, 'transparent');
    ctx.strokeStyle = grad;
    ctx.globalAlpha = layer.alpha;
    ctx.lineWidth = layer.width;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function renderMinimalLine(ctx, w, h, bars, accent, accentSoft, phase, playing) {
  const midY = h * 0.54;
  let avg = 0;
  for (let i = 0; i < bars.length; i++) avg += bars[i] || 0;
  avg = bars.length ? avg / bars.length : 0.1;

  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, 'transparent');
  grad.addColorStop(0.22, accentSoft || accent || '#7aa7e8');
  grad.addColorStop(0.5, accent || '#7aa7e8');
  grad.addColorStop(0.78, accentSoft || accent || '#7aa7e8');
  grad.addColorStop(1, 'transparent');

  ctx.beginPath();
  const steps = 48;
  const amp = playing ? (2 + avg * h * 0.24) : 1.5;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const env = Math.sin(t * Math.PI);
    const x = t * w;
    const y = midY + Math.sin(t * Math.PI * 3 + phase * 1.1) * amp * env;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = grad;
  ctx.globalAlpha = playing ? 0.62 : 0.28;
  ctx.lineWidth = 1.6;
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.globalAlpha = 1;
}

export function renderWaveProgressCanvas(canvas, { peaks, progress = 0, hoverRatio = null, accent, accentSoft, mutedColor }) {
  const surface = resizeCanvas(canvas);
  if (!surface) return;
  const { ctx, w, h } = surface;
  ctx.clearRect(0, 0, w, h);

  const list = Array.isArray(peaks) && peaks.length > 0 ? peaks : new Array(96).fill(0.32);
  const padX = 5;
  const usableW = Math.max(10, w - padX * 2);
  const centerY = h * 0.5;
  const count = Math.min(list.length, Math.max(48, Math.floor(usableW / 4.2)));
  const barW = 1.6;
  const gap = count > 1 ? (usableW - count * barW) / (count - 1) : 0;
  const maxH = Math.min(18, h * 0.62);
  const clampedProgress = Math.max(0, Math.min(1, progress));

  // 极细中心底轨，保证视觉连续统一
  ctx.globalAlpha = 0.22;
  ctx.fillStyle = mutedColor || 'rgba(148, 163, 184, 0.4)';
  drawRoundedRect(ctx, padX, centerY - 0.75, usableW, 1.5, 0.75);
  ctx.fill();

  for (let i = 0; i < count; i++) {
    const ratio = (i + 0.5) / count;
    const srcIdx = Math.min(list.length - 1, Math.floor((i / count) * list.length));
    const amp = Math.max(0.16, Math.min(1, list[srcIdx] || 0.24));
    const bh = Math.max(2.6, amp * maxH);
    const x = padX + i * (barW + gap);
    const y = centerY - bh * 0.5;

    const played = ratio <= clampedProgress;
    const hovered = hoverRatio !== null && ratio <= hoverRatio;
    if (played) {
      ctx.fillStyle = accent || '#7aa7e8';
      ctx.globalAlpha = 0.92;
    } else if (hovered) {
      ctx.fillStyle = accentSoft || accent || '#7aa7e8';
      ctx.globalAlpha = 0.42;
    } else {
      ctx.fillStyle = mutedColor || 'rgba(148, 163, 184, 0.36)';
      ctx.globalAlpha = 0.46;
    }
    drawRoundedRect(ctx, x, y, barW, bh, barW * 0.5);
    ctx.fill();
  }

  // 播放头微光圆点（悬停时微微放大，明确可拖拽手感）
  const headX = padX + clampedProgress * usableW;
  const headR = hoverRatio !== null ? 4.8 : 3.6;
  ctx.globalAlpha = 0.28;
  ctx.fillStyle = accent || '#7aa7e8';
  ctx.beginPath();
  ctx.arc(headX, centerY, headR + 3, 0, Math.PI * 2);
  ctx.fill();

  ctx.globalAlpha = 1;
  ctx.fillStyle = accentSoft || accent || '#7aa7e8';
  ctx.beginPath();
  ctx.arc(headX, centerY, headR, 0, Math.PI * 2);
  ctx.fill();

  // 悬停预览微指针
  if (hoverRatio !== null) {
    const px = padX + Math.max(0, Math.min(1, hoverRatio)) * usableW;
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = accentSoft || accent || '#7aa7e8';
    drawRoundedRect(ctx, px - 0.6, 3, 1.2, h - 6, 0.6);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}
