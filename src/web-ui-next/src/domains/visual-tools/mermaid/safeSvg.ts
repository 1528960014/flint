import { withinBytes, KiB } from '../scope';
export const SVG_LIMIT = 4 * 1024 * KiB;
const ns = 'http://www.w3.org/2000/svg';
const paintRef = /^url\(#[-\w:.]+\)$/;
const paintColor = /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgb|hsl)a?\([\d.,% /+-]+\))$/i;
/** Inert XML -> SVG-only vocabulary. Never insert even the resulting SVG as host markup.
 * Renderer has already materialized its computed paints inside the isolated guest. */
export async function sanitizeSvg(input: string, textColor?: string): Promise<string> {
  if (!withinBytes(input, SVG_LIMIT) || /<!DOCTYPE|<!ENTITY/i.test(input)) throw Error('SVG 大小或格式不受支持');
  const doc = new DOMParser().parseFromString(input, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== ns || doc.querySelector('parsererror')) throw Error('无效 SVG');
  for (const node of root.querySelectorAll('foreignObject')) {
    node.querySelectorAll('script,style').forEach(e => e.remove());
    const label = doc.createElementNS(ns, 'text');
    const n = (key: string) => Number.parseFloat(node.getAttribute(key) ?? '') || 0;
    label.setAttribute('x', String(n('x') + n('width') / 2));
    label.setAttribute('y', String(n('y') + n('height') / 2));
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('dominant-baseline', 'middle');
    if (textColor && paintColor.test(textColor)) label.setAttribute('fill', textColor);
    label.textContent = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
    node.replaceWith(label);
  }
  const { default: purify } = await import('dompurify');
  const cleaned = purify.sanitize(new XMLSerializer().serializeToString(root), {
    USE_PROFILES: { svg: true },
    FORBID_TAGS: ['style', 'script', 'use', 'image', 'a', 'foreignObject', 'animate', 'animateMotion', 'animateTransform', 'set', 'discard', 'filter', 'feImage', 'mpath'],
    FORBID_ATTR: ['href', 'xlink:href', 'style', 'xml:base', 'cursor', 'filter'],
    ALLOW_DATA_ATTR: false,
  });
  const svg = new DOMParser().parseFromString(cleaned, 'image/svg+xml').documentElement;
  if (svg.localName !== 'svg') throw Error('SVG 清洗失败');
  for (const el of [svg, ...svg.querySelectorAll('*')]) {
    for (const attr of [...el.attributes]) {
      if (['fill', 'stroke', 'color', 'stop-color'].includes(attr.name) && !paintColor.test(attr.value) && !paintRef.test(attr.value) ||
          /^(?:clip-path|mask|marker(?:-start|-mid|-end)?)$/.test(attr.name) && !paintRef.test(attr.value)) el.removeAttributeNode(attr);
    }
  }
  return new XMLSerializer().serializeToString(svg);
}
