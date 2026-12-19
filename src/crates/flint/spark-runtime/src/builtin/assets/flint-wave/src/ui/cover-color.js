/**
 * 从专辑封面提取低饱和、克制高级的主色调，自动约束明度以适配暗/亮双主题。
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
  const toHex = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function extractCoverAccent(coverUrl, fallbackHex = '#6da8ff') {
  return new Promise((resolve) => {
    if (!coverUrl) {
      resolve({ accent: fallbackHex, soft: fallbackHex });
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 24;
        canvas.height = 24;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve({ accent: fallbackHex, soft: fallbackHex });
          return;
        }
        ctx.drawImage(img, 0, 0, 24, 24);
        const data = ctx.getImageData(0, 0, 24, 24).data;
        let bestScore = -1;
        let bestHsl = [0.6, 0.45, 0.6];
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 180) continue;
          const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
          if (l < 0.14 || l > 0.88) continue;
          const score = s * (1 - Math.abs(l - 0.52));
          if (score > bestScore) {
            bestScore = score;
            bestHsl = [h, s, l];
          }
        }
        // 约束饱和度在 0.34~0.64 之间，拒绝刺眼廉价荧光色
        const clampedS = Math.max(0.32, Math.min(0.64, bestHsl[1] || 0.45));
        const accent = hslToHex(bestHsl[0], clampedS, 0.62);
        const soft = hslToHex((bestHsl[0] + 0.05) % 1, clampedS * 0.82, 0.72);
        resolve({ accent, soft });
      } catch (_) {
        resolve({ accent: fallbackHex, soft: fallbackHex });
      }
    };
    img.onerror = () => resolve({ accent: fallbackHex, soft: fallbackHex });
    img.src = coverUrl;
  });
}
