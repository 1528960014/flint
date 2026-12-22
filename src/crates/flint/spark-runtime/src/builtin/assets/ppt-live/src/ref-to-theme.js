// Ref-to-Theme: fast client-side color quantization & WCAG-verified ThemeConfig derivation.
// Produces an instant 0ms live preview theme from a reference image's RGBA pixels while
// letting the caller forward the original imageContexts to the Agent for full style replication.

import { validateThemeConfig } from './ir/deck-ir-schema.js';

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

export function rgbToHex(r, g, b) {
  return `#${[r, g, b].map((v) => clampByte(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

export function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '').trim();
  if (!/^[0-9a-f]{6}$/i.test(clean)) return { r: 0, g: 0, b: 0 };
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

export function relativeLuminance({ r, g, b }) {
  const toLinear = (channel) => {
    const n = channel / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexToRgb(hexA));
  const l2 = relativeLuminance(hexToRgb(hexB));
  const [lo, hi] = [l1, l2].sort((a, b) => a - b);
  return (hi + 0.05) / (lo + 0.05);
}

function mixRgb(a, b, t) {
  return {
    r: clampByte(a.r + (b.r - a.r) * t),
    g: clampByte(a.g + (b.g - a.g) * t),
    b: clampByte(a.b + (b.b - a.b) * t),
  };
}

function saturation({ r, g, b }) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  if (max === min) return 0;
  const l = (max + min) / 2;
  return l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
}

function colorDistance(a, b) {
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

function ensureMinContrast(candidateHex, againstHex, targetHex, minRatio = 4.5) {
  if (contrastRatio(candidateHex, againstHex) >= minRatio) return candidateHex;
  const base = hexToRgb(candidateHex);
  const target = hexToRgb(targetHex);
  for (let step = 1; step <= 20; step += 1) {
    const mixed = mixRgb(base, target, step / 20);
    const hex = rgbToHex(mixed.r, mixed.g, mixed.b);
    if (contrastRatio(hex, againstHex) >= minRatio) return hex;
  }
  return targetHex;
}

/**
 * Pure pixel-buffer color extractor.
 * Accepts an RGBA Uint8ClampedArray/Array and returns a valid ThemeConfig v2 object.
 */
export function extractThemeFromPixels(rgba, width, height, options = {}) {
  const step = Math.max(1, options.stride || Math.floor(Math.sqrt((width * height) / 2400)) || 1);
  const buckets = new Map();
  let totalLum = 0;
  let totalCount = 0;

  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const idx = (y * width + x) * 4;
      const a = rgba[idx + 3] ?? 255;
      if (a < 128) continue;
      const r = rgba[idx] ?? 0;
      const g = rgba[idx + 1] ?? 0;
      const b = rgba[idx + 2] ?? 0;
      const lum = relativeLuminance({ r, g, b });
      totalLum += lum;
      totalCount += 1;

      const qr = Math.min(255, Math.round(r / 24) * 24);
      const qg = Math.min(255, Math.round(g / 24) * 24);
      const qb = Math.min(255, Math.round(b / 24) * 24);
      const key = `${qr},${qg},${qb}`;
      const existing = buckets.get(key);
      if (existing) {
        existing.count += 1;
        existing.rSum += r;
        existing.gSum += g;
        existing.bSum += b;
      } else {
        buckets.set(key, { count: 1, rSum: r, gSum: g, bSum: b });
      }
    }
  }

  if (totalCount === 0 || buckets.size === 0) {
    return validateThemeConfig({
      presetId: 'clean-business',
      colorMode: 'light',
      density: 'standard',
      surfaceStyle: 'bordered',
      radius: 'sm',
    });
  }

  const swatches = [...buckets.values()]
    .map((bucket) => {
      const rgb = {
        r: clampByte(bucket.rSum / bucket.count),
        g: clampByte(bucket.gSum / bucket.count),
        b: clampByte(bucket.bSum / bucket.count),
      };
      return {
        rgb,
        hex: rgbToHex(rgb.r, rgb.g, rgb.b),
        count: bucket.count,
        lum: relativeLuminance(rgb),
        sat: saturation(rgb),
      };
    })
    .sort((a, b) => b.count - a.count);

  const avgLum = totalLum / totalCount;
  const colorMode = avgLum < 0.36 ? 'dark' : 'light';

  // Pick canvas from the most dominant swatch matching the inferred polarity.
  const canvasSwatch = swatches.find((s) => (colorMode === 'dark' ? s.lum < 0.2 : s.lum > 0.65))
    || swatches[0];
  const rawCanvas = canvasSwatch.rgb;
  const canvasRgb = colorMode === 'dark'
    ? mixRgb(rawCanvas, { r: 16, g: 20, b: 28 }, rawCanvas.r + rawCanvas.g + rawCanvas.b > 160 ? 0.65 : 0.25)
    : mixRgb(rawCanvas, { r: 250, g: 250, b: 248 }, canvasSwatch.lum < 0.72 ? 0.78 : 0.35);

  const surfaceRgb = colorMode === 'dark'
    ? mixRgb(canvasRgb, { r: 255, g: 255, b: 255 }, 0.08)
    : mixRgb(canvasRgb, { r: 15, g: 23, b: 42 }, 0.045);

  const borderRgb = colorMode === 'dark'
    ? mixRgb(canvasRgb, { r: 255, g: 255, b: 255 }, 0.18)
    : mixRgb(canvasRgb, { r: 15, g: 23, b: 42 }, 0.14);

  const canvas = rgbToHex(canvasRgb.r, canvasRgb.g, canvasRgb.b);
  const surface = rgbToHex(surfaceRgb.r, surfaceRgb.g, surfaceRgb.b);
  const border = rgbToHex(borderRgb.r, borderRgb.g, borderRgb.b);

  const inkTarget = colorMode === 'dark' ? '#F5F7FA' : '#14171A';
  const ink = ensureMinContrast(inkTarget, canvas, colorMode === 'dark' ? '#FFFFFF' : '#000000', 7);
  const mutedSeed = rgbToHex(
    mixRgb(hexToRgb(ink), canvasRgb, 0.38).r,
    mixRgb(hexToRgb(ink), canvasRgb, 0.38).g,
    mixRgb(hexToRgb(ink), canvasRgb, 0.38).b,
  );
  const muted = ensureMinContrast(mutedSeed, surface, ink, 4.5);

  // Pick chromatic primary & accent colors with distance separation.
  const chromatic = [...swatches]
    .filter((s) => s.sat >= 0.16 && s.lum > 0.05 && s.lum < 0.92)
    .sort((a, b) => (b.sat * 0.65 + Math.log1p(b.count) * 0.35) - (a.sat * 0.65 + Math.log1p(a.count) * 0.35));

  const primaryRaw = chromatic[0]?.hex || (colorMode === 'dark' ? '#93C5FD' : '#1E3A8A');
  const primary = ensureMinContrast(primaryRaw, canvas, colorMode === 'dark' ? '#E0F2FE' : '#0F172A', 4.5);

  const accentSwatch = chromatic.find((s) => colorDistance(s.rgb, hexToRgb(primary)) > 65);
  const accentRaw = accentSwatch?.hex || (colorMode === 'dark' ? '#5EEAD4' : '#0F766E');
  const accent = ensureMinContrast(accentRaw, canvas, colorMode === 'dark' ? '#CCFBF1' : '#115E59', 4.5);

  return validateThemeConfig({
    presetId: colorMode === 'dark' ? 'obsidian-tech' : 'clean-business',
    colorMode,
    density: options.density || 'standard',
    surfaceStyle: colorMode === 'dark' ? 'glass' : 'bordered',
    radius: 'md',
    palette: {
      canvas,
      surface,
      ink,
      muted,
      primary,
      accent,
      border,
    },
  });
}

/**
 * Browser helper: draws a data URL or File onto a 64x64 offscreen canvas and extracts a ThemeConfig.
 */
export async function sampleImageDataUrlToTheme(dataUrl, options = {}) {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    throw new Error('Canvas sampling requires a browser environment');
  }
  const size = 64;
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Failed to load reference image'));
    el.src = dataUrl;
  });
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.drawImage(img, 0, 0, size, size);
  const imageData = ctx.getImageData(0, 0, size, size);
  return extractThemeFromPixels(imageData.data, size, size, options);
}
