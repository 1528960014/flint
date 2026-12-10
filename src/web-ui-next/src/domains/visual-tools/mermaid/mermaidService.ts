import type { MermaidConfig } from 'mermaid';
import { readVisualPalette, type VisualPalette } from '../palette';
import { KiB, withinBytes, errorText, type VisualScope, scopeKey, validScope } from '../scope';
import { sanitizeSvg } from './safeSvg';
import { runMermaid } from './mermaidGuest';

export const getDefaultTemplate = () => 'flowchart LR\n  A[需求] --> B[设计]\n  B --> C[验证]';
const cache = new Map<string, string>();
const budget = 8 * 1024 * KiB;
let weight = 0;
function checked(source: string) {
  if (!source.trim() || !withinBytes(source, 64 * KiB)) throw Error('Mermaid 源码为空或超过 64 KiB');
  // Per-document configuration must not replace the host security or theme policy.
  if (/%%\s*\{|^\s*---/.test(source)) throw Error('此视口不允许文档覆盖 Mermaid 配置');
  return source.trim();
}
function config(p: VisualPalette): MermaidConfig {
  return { startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'base',
    htmlLabels: false, flowchart: { htmlLabels: false }, maxEdges: 512, maxTextSize: 65536,
    themeVariables: Object.fromEntries(Object.entries({ darkMode: p.dark, primaryColor: p.surface,
      primaryTextColor: p.text, textColor: p.text, lineColor: p.textMuted, primaryBorderColor: p.accent,
      background: p.canvas, secondaryColor: p.canvas, edgeLabelBackground: p.surface }).filter(([,v]) => v !== '')),
  };
}
export async function validateMermaidCode(code: string, palette = readVisualPalette(), signal?: AbortSignal) {
  try { await runMermaid(checked(code), config(palette), true, signal); return { valid: true }; }
  catch (e) { return { valid: false, error: errorText(e) }; }
}
export async function renderDiagram(source: string, palette = readVisualPalette(), signal?: AbortSignal, scope?:VisualScope) {
  signal?.throwIfAborted();
  const code = checked(source), key = JSON.stringify([scope && validScope(scope)?scopeKey(scope):null,palette.revision,code]);
  // Unscoped standalone calls may render but never populate or read host caches.
  const scoped=!!scope && validScope(scope);
  const hit = scoped ? cache.get(key) : undefined;
  if (hit !== undefined) { cache.delete(key); cache.set(key, hit); return hit; }
  const svg = await sanitizeSvg(await runMermaid(code, config(palette), false, signal), palette.text);
  signal?.throwIfAborted();
  const cost = (key.length + svg.length) * 2;
  if (scoped && cost <= budget && !cache.has(key)) {
    while (cache.size && (weight + cost > budget || cache.size >= 48)) {
      const [k,v] = cache.entries().next().value!; cache.delete(k); weight -= 2 * (k.length + v.length);
    }
    cache.set(key, svg); weight += cost;
  }
  return svg;
}
export const exportAsSVG = renderDiagram;
export async function exportAsPNG(source: string, scale = 2, palette = readVisualPalette(), signal?: AbortSignal, scope?:VisualScope) {
  const svg = await renderDiagram(source, palette, signal, scope);
  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
  const [, , vw, vh] = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  const w = Math.ceil((vw || parseFloat(root.getAttribute('width') ?? '') || 800) * scale);
  const h = Math.ceil((vh || parseFloat(root.getAttribute('height') ?? '') || 600) * scale);
  if (!(w > 0 && h > 0 && w <= 8192 && h <= 8192 && w*h <= 16777216)) throw Error('PNG 尺寸超过限制');
  const url = URL.createObjectURL(new Blob([svg], {type:'image/svg+xml'}));
  try {
    const img = new Image(); img.src = url; await img.decode(); signal?.throwIfAborted();
    const canvas = document.createElement('canvas'); canvas.width=w; canvas.height=h;
    const ctx=canvas.getContext('2d'); if (!ctx) throw Error('Canvas 不可用');
    ctx.drawImage(img,0,0,w,h);
    return await new Promise<Blob>((ok,no) => canvas.toBlob(blob => blob ? ok(blob) : no(Error('PNG 导出失败')), 'image/png'));
  } finally { URL.revokeObjectURL(url); }
}
export const mermaidService = { renderDiagram, validateMermaidCode, getDefaultTemplate, exportAsSVG, exportAsPNG };
