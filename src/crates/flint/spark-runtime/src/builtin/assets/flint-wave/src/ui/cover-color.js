/**
 * 从专辑封面提取低饱和、克制高级的主色调（按色相分桶加权 + 黄绿区感知降噪），
 * 输出 accent / soft / glow 三阶协调色，适配暗/亮双主题。
 */

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn: h = (gn - bn) / d + (gn < bn ? 6 : 0); break;
      case gn: h = (bn - rn) / d + 2; break;
      default: h = (rn - gn) / d + 4; break;
    }
    h /= 6;
  }
  return [h, s, l];
}

function hslToHex(h, s, l) {
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let r, g, b;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  const toHex = (x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * 感知校准：黄/黄绿区间（45°~135°）在暗底上极易显得浑浊发荧光，
 * 自动降低饱和度并向温润橄榄/鼠尾草或琥珀方向收敛。
 */
function refineHsl(h, s) {
  const deg = ((h * 360) % 360 + 360) % 360;
  let maxS = 0.54;
  let minS = 0.28;
  let light = 0.62;
  let softLight = 0.72;

  if (deg >= 46 && deg <= 132) {
    maxS = 0.36;
    minS = 0.22;
    light = 0.58;
    softLight = 0.68;
  } else if (deg > 132 && deg < 185) {
    maxS = 0.44;
    light = 0.58;
  } else if (deg >= 25 && deg < 46) {
    maxS = 0.52;
    light = 0.60;
  }

  const clampedS = Math.max(minS, Math.min(maxS, s || 0.38));
  return {
    accent: hslToHex(h, clampedS, light),
    soft: hslToHex((h + 0.045) % 1, clampedS * 0.85, softLight),
    glow: hslToHex(h, Math.min(0.46, clampedS * 0.92), 0.48),
  };
}

export function extractCoverAccent(coverUrl, fallbackHex = '#7aa7e8') {
  return new Promise((resolve) => {
    const fallback = { accent: fallbackHex, soft: fallbackHex, glow: fallbackHex };
    if (!coverUrl) {
      resolve(fallback);
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 28;
        canvas.height = 28;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(fallback);
          return;
        }
        ctx.drawImage(img, 0, 0, 28, 28);
        const data = ctx.getImageData(0, 0, 28, 28).data;

        const buckets = Array.from({ length: 12 }, () => ({ weight: 0, hSin: 0, hCos: 0, sSum: 0 }));
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 180) continue;
          const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
          if (l < 0.12 || l > 0.88 || s < 0.12) continue;
          const bIdx = Math.min(11, Math.floor(h * 12));
          const w = (0.35 + s) * (1 - Math.abs(l - 0.5) * 1.15);
          const rad = h * Math.PI * 2;
          buckets[bIdx].weight += w;
          buckets[bIdx].hSin += Math.sin(rad) * w;
          buckets[bIdx].hCos += Math.cos(rad) * w;
          buckets[bIdx].sSum += s * w;
        }

        let best = null;
        for (const b of buckets) {
          if (b.weight > 0 && (!best || b.weight > best.weight)) best = b;
        }
        if (!best) {
          resolve(fallback);
          return;
        }
        let avgH = Math.atan2(best.hSin, best.hCos) / (Math.PI * 2);
        if (avgH < 0) avgH += 1;
        const avgS = best.sSum / best.weight;
        resolve(refineHsl(avgH, avgS));
      } catch (_) {
        resolve(fallback);
      }
    };
    img.onerror = () => resolve(fallback);
    img.src = coverUrl;
  });
}
