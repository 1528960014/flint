import { isDeckImagePath, RASTER_DATA_URL, validateSlideNode, validateThemeConfig } from './ir/deck-ir-schema.js';
import { resolveThemeTokens } from './ir/deck-ir-themes.js';
import { validateEditableSlideScene, readEditableRasterDimensions } from './editable-slide-scene.js';

export const IR_SLIDE_WIDTH_IN = 13.333;
export const IR_SLIDE_HEIGHT_IN = 7.5;
export const WIDTH_SAFETY_IN = 0.15;
const W = IR_SLIDE_WIDTH_IN;
const H = IR_SLIDE_HEIGHT_IN;
const hex = (value) => value.slice(1).toUpperCase();
const box = (x, y, w, h) => ({ x, y, w, h });
const inset = (b, n) => {
  const pad = Math.min(n, b.w / 4, b.h / 4);
  return box(b.x + pad, b.y + pad, b.w - 2 * pad, b.h - 2 * pad);
};
const firstFont = (stack) => stack.split(',')[0].trim().replace(/^['"]|['"]$/g, '') || 'Microsoft YaHei';
const SCALE = { compact: .9, standard: 1, spacious: 1.08 };
const mergeThemeOverrides = (slide, block) => ({
  ...slide, ...block, palette: { ...slide?.palette, ...block?.palette },
  typography: { ...slide?.typography, ...block?.typography },
});

function partition(b, weights, axis, gap) {
  const horizontal = axis === 'x';
  const extent = horizontal ? b.w : b.h;
  const gutter = Math.min(gap, extent / Math.max(1, weights.length * 4));
  const usable = extent - gutter * (weights.length - 1);
  const total = weights.reduce((a, c) => a + c, 0);
  let offset = 0;
  return weights.map((weight) => {
    const size = usable * weight / total;
    const next = horizontal ? box(b.x + offset, b.y, size, b.h) : box(b.x, b.y + offset, b.w, size);
    offset += size + gutter;
    return next;
  });
}

const isVisual = (b) => ['image', 'chart', 'table'].includes(b.type);
const weight = (b) => ({ heading: .65, metric: 1.3, chart: 3, table: 3.2, image: 2.6, timeline: 1.7, process: 1.7, comparison: 1.7, 'card-grid': 1.7 }[b.type] ?? 1);
const stack = (bounds, blocks) => partition(bounds, blocks.map(weight), 'y', .16);
function grid(bounds, count, columns, hero = false, gap = .22) {
  if (!count) return [];
  if (hero && count > 2 && count <= 4) {
    const [left, right] = partition(bounds, [1.18, 1], 'x', gap);
    return [left, ...partition(right, Array(count - 1).fill(1), 'y', gap)];
  }
  const rows = partition(bounds, Array(Math.ceil(count / columns)).fill(1), 'y', gap);
  return rows.flatMap((row, i) => partition(row, Array(Math.min(columns, count - i * columns)).fill(1), 'x', gap));
}

/** No DOM: text advances are estimates in em, conservative for CJK and wide Latin glyphs. */
function emWidth(char, mono) {
  if (/\p{Mark}|\u200d/u.test(char)) return 0;
  if (char === '\t') return 2.4;
  if (/\s/u.test(char)) return .34;
  if (!/^[\u0000-\u024f]$/u.test(char)) return 1.1;
  if (mono) return .66;
  return /[MW@%mW]/.test(char) ? .94 : /[ijlI.,'!|]/.test(char) ? .36 : .64;
}

function wrapText(value, capacity, mono) {
  const result = [];
  for (const paragraph of value.split(/\r?\n/)) {
    let line = '';
    let length = 0;
    // Preserve Latin words where they fit; CJK may wrap between glyphs.
    for (const token of paragraph.match(/[\u0021-\u007e]+|[^\u0021-\u007e]/gu) || []) {
      const size = [...token].reduce((sum, char) => sum + emWidth(char, mono), 0);
      if (line && length + size > capacity && token.trim() && size <= capacity) {
        result.push(line.trimEnd()); line = ''; length = 0;
      }
      for (const char of token) {
        const advance = emWidth(char, mono);
        if (line && length + advance > capacity) {
          result.push(line.trimEnd()); line = ''; length = 0;
        }
        if (!line && char === ' ' && !mono) continue;
        line += char; length += advance;
      }
    }
    result.push(mono ? line : line.trimEnd());
  }
  return result;
}

function fitText(value, bounds, preferred, mono, safety = WIDTH_SAFETY_IN) {
  const minimum = Math.min(preferred, 9);
  let lines;
  let fontSize = preferred;
  while (true) {
    lines = wrapText(value, Math.max(1, (bounds.w - safety) * 72 / fontSize), mono);
    if (lines.length * fontSize * 1.23 / 72 <= bounds.h || fontSize <= minimum) break;
    fontSize = Math.max(minimum, fontSize - 1);
  }
  return { text: lines.join('\n'), fontSize, overflow: lines.length * fontSize * 1.23 / 72 > bounds.h };
}

function placeBlocks(slide, region) {
  const { blocks, layout } = slide;
  if (!blocks.length) return [];
  if (['split-media', 'cover-split', 'chart-insight', 'table-evidence'].includes(layout)) {
    const visual = blocks.filter(isVisual);
    const copy = blocks.filter((block) => !isVisual(block));
    if (visual.length && copy.length) {
      const visualRight = ['cover-split', 'split-media'].includes(layout);
      const [left, right] = partition(region, visualRight ? [1, 1.13] : [1.9, 1], 'x', .38);
      const forCopy = stack(visualRight ? left : right, copy);
      const forVisual = stack(visualRight ? right : left, visual);
      return blocks.map((block) => isVisual(block) ? forVisual[visual.indexOf(block)] : forCopy[copy.indexOf(block)]);
    }
  }
  if (layout === 'bento-grid') return grid(region, blocks.length, blocks.length > 4 ? 3 : 2, true);
  if (layout === 'kpi-showcase') return grid(region, blocks.length, 3);
  if (layout === 'comparison-columns') return grid(region, blocks.length, 2);
  if (layout === 'timeline-horizontal' || layout === 'process-steps') {
    if (blocks.length > 1 && blocks.every((block) => !['timeline', 'process'].includes(block.type))) return grid(region, blocks.length, 4);
  }
  return stack(region, blocks);
}

/** `readImage(path)` is a scoped MiniApp callback. `resolveExternalImage` is optional and explicit; this module never fetches URLs. */
export async function compileSlideToScene(slide, theme = {}, { slideNumber = 1, readImage, resolveExternalImage, onDiagnostic } = {}) {
  validateSlideNode(slide);
  validateThemeConfig(theme);
  if (slide.layout === 'custom-html') throw new TypeError('custom-html must use the existing DOM export pipeline');
  const tokens = resolveThemeTokens(theme, slide.styleOverride);
  const nodes = [];
  const sourceNotes = new Set();
  const emit = (node) => nodes.push({ ...node, paintOrder: nodes.length });
  const warn = (code, sourceId, message) => onDiagnostic?.({ severity: 'degrade', code, slideNumber, sourceId, message });
  const shape = (id, b, fill, extra = {}) => emit({ type: 'shape', sourceId: id, ...b, shapeType: extra.shapeType || 'rect', style: { fill: hex(fill), line: extra.line ?? null, ...extra.style } });
  const addText = (id, value, b, t, role = 'body', opt = {}) => {
    if (!String(value ?? '').trim()) return;
    const mono = role === 'mono';
    const fontFace = firstFont(t.typography[`${role === 'muted' ? 'body' : role}Font`]);
    const preferred = opt.size ?? (role === 'heading' ? 28 : mono ? 15 : 18) * SCALE[t.typography.scale];
    const fitted = fitText(String(value), b, preferred, mono);
    if (fitted.overflow) warn('ir_text_overflow', id, 'Text needs more space; shorten the block or split the slide.');
    emit({ type: 'text', sourceId: id, ...b, text: fitted.text, style: {
      fontFace, fontSize: fitted.fontSize, color: hex(opt.color || t.palette[role === 'muted' ? 'muted' : 'ink']),
      bold: opt.bold ?? role === 'heading', align: opt.align || 'left', valign: opt.valign || 'top',
      margin: 0, lineSpacing: fitted.fontSize * 1.18, widthSafetyIn: WIDTH_SAFETY_IN,
      ...(opt.rotation == null ? {} : { rotate: opt.rotation }),
    } });
  };
  const panel = (id, b, t) => {
    const radius = ({ none: 0, sm: .09, md: .16, lg: .25 })[t.radius];
    const line = ['glass', 'bordered'].includes(t.surfaceStyle) ? { color: hex(t.palette.border), width: .8 } : null;
    const shadow = t.surfaceStyle === 'elevated' ? { type: 'outer', angle: 90, blur: 4, color: '000000', offset: 2, opacity: .13 } : undefined;
    shape(id, b, t.palette.surface, { line, shapeType: radius ? 'roundRect' : 'rect', style: { ...(radius ? { radius } : {}), ...(shadow ? { shadow } : {}) } });
  };
  const addImage = async (block, b, t) => {
    const { src, id } = block;
    const [region, caption] = block.caption && b.h > .66 ? partition(b, [b.h - .45, .36], 'y', .09) : [b];
    try {
      const loaded = RASTER_DATA_URL.test(src) ? src : isDeckImagePath(src)
        ? await readImage?.(src) : await resolveExternalImage?.(src);
      const data = typeof loaded === 'string' ? loaded : loaded?.dataUrl;
      const dims = readEditableRasterDimensions(data);
      if (!dims) throw new Error('Image is not a supported, valid raster');
      emit({ type: 'image', sourceId: id, ...region, src: data, intent: 'user-image',
        sizing: { fit: block.fit || 'contain', width: dims.width, height: dims.height },
        ...(block.rotation == null ? {} : { rotation: block.rotation }),
        ...(block.alt ? { altText: block.alt } : {}),
      });
    } catch {
      warn('ir_image_unavailable', id, 'Image could not be embedded. Import a supported raster into deck assets.');
      panel(`${id}:unavailable`, region, t);
      addText(`${id}:alt`, block.alt || 'Image unavailable', inset(region, .12), t, 'muted', { align: 'center', valign: 'mid', size: 13 });
    }
    if (caption) addText(`${id}:caption`, block.caption, caption, t, 'muted', { size: 11 });
  };

  const pad = { compact: .52, standard: .67, spacious: .8 }[tokens.density];
  const cover = ['cover-hero', 'cover-split', 'section-divider', 'closing-cta'].includes(slide.layout);
  const centered = slide.layout === 'cover-hero' || slide.layout === 'closing-cta';
  const titleY = cover && !slide.blocks.length ? 2.18 : cover ? .98 : .75;
  const titleH = cover ? 1.26 : .82;
  const headerWidth = W - 2 * pad;
  shape(`${slide.id}:accent`, box(pad, titleY - .21, cover ? .92 : .57, .046), tokens.palette.accent);
  addText(`${slide.id}:kicker`, slide.kicker, box(pad + 1.03, titleY - .34, headerWidth - 1.03, .29), tokens, 'muted', { size: 11 });
  addText(`${slide.id}:title`, slide.title, box(pad, titleY, headerWidth, titleH), tokens, 'heading', { size: cover ? 51 : 35, align: centered ? 'center' : 'left', valign: 'mid' });
  const subtitleY = titleY + titleH + .04;
  addText(`${slide.id}:subtitle`, slide.subtitle, box(pad, subtitleY, headerWidth, .55), tokens, 'muted', { size: cover ? 20 : 16, align: centered ? 'center' : 'left' });
  const contentY = subtitleY + (slide.subtitle ? .73 : .16);
  const content = box(pad, contentY, headerWidth, H - contentY - .5);
  const bounds = placeBlocks(slide, content);

  for (const [index, block] of slide.blocks.entries()) {
    const b = bounds[index];
    const id = block.id;
    const t = block.styleOverride ? resolveThemeTokens(theme, mergeThemeOverrides(slide.styleOverride, block.styleOverride)) : tokens;
    if (block.sourceNote) sourceNotes.add(block.sourceNote);
    if (block.type === 'image') { await addImage(block, b, t); continue; }
    if (['heading', 'text', 'bullets'].includes(block.type)) {
      addText(id, block.type === 'bullets' ? block.items.map((item) => `•  ${item}`).join('\n') : block.text, b, t, block.type === 'heading' ? 'heading' : 'body');
    } else if (block.type === 'metric' || block.type === 'quote' || block.type === 'code') {
      panel(`${id}:panel`, b, t);
      const inner = inset(b, Math.min(.24, b.h * .1, b.w * .1));
      if (block.type === 'metric') {
        const [value, label, detail] = partition(inner, [2, 1, 1], 'y', .055);
        addText(id, block.value, value, t, 'heading', { size: 44, color: t.palette.primary });
        addText(`${id}:label`, block.label, label, t, 'body', { size: 15, bold: true });
        addText(`${id}:detail`, block.detail, detail, t, 'muted', { size: 12 });
      } else if (block.type === 'quote') {
        const [statement, byline] = partition(inner, [3, 1], 'y', .12);
        addText(id, `“${block.text}”`, statement, t, 'heading', { size: 28 });
        addText(`${id}:byline`, block.attribution, byline, t, 'muted', { size: 12 });
      } else addText(id, block.text, inner, t, 'mono');
    } else if (['card-grid', 'comparison', 'timeline', 'process'].includes(block.type)) {
      const sequential = block.type === 'timeline' || block.type === 'process';
      const cards = grid(b, block.items.length, block.type === 'comparison' ? Math.min(4, block.items.length) : sequential ? 4 : 3);
      for (const [i, item] of block.items.entries()) {
        const card = cards[i];
        const key = `${id}:${i + 1}`;
        panel(`${key}:panel`, card, t);
        const [eyebrow, heading, body] = partition(inset(card, Math.min(.17, card.h * .09, card.w * .1)), [1, 1.45, 2], 'y', .05);
        addText(`${key}:label`, item.label || (sequential ? String(i + 1).padStart(2, '0') : ''), eyebrow, t, 'muted', { size: 11, color: t.palette.accent, bold: true });
        addText(`${key}:title`, item.title, heading, t, 'heading', { size: 19 });
        addText(`${key}:body`, item.body, body, t, 'body', { size: 14 });
        if (sequential && (i + 1) % 4 !== 0 && cards[i + 1]?.y === card.y) {
          const x = card.x + card.w + .025;
          emit({ type: 'line', sourceId: `${key}:connector`, x1: x, x2: cards[i + 1].x - .025, y1: card.y + card.h / 2, y2: card.y + card.h / 2, style: { color: hex(t.palette.accent), width: 1.25 } });
        }
      }
    } else if (block.type === 'chart') {
      const [area, caption] = block.caption ? partition(b, [8, 1], 'y', .08) : [b];
      emit({ type: 'chart', sourceId: id, ...area,
        chartType: block.chartType, categories: block.categories, series: block.series.map(({ name, values }) => ({ name, values })),
        style: { colors: [t.palette.primary, t.palette.accent, '#6479A8', '#009989', '#AF703F', '#986CA3', '#D3904A', '#699D55'].map(hex), ink: hex(t.palette.ink), muted: hex(t.palette.muted), fontFace: firstFont(t.typography.bodyFont) },
      });
      if (caption) addText(`${id}:caption`, block.caption, caption, t, 'muted', { size: 11 });
    } else if (block.type === 'table') {
      const cells = [block.columns, ...block.rows];
      const h = b.h / cells.length;
      const w = b.w / block.columns.length;
      const padding = Math.min(.08, .15 * w, .12 * h);
      const fitBounds = box(0, 0, w - 2 * padding, h - 2 * padding);
      const rows = cells.map((row, i) => ({ height: h, cells: row.map((value, column) => {
        const fitted = fitText(String(value), fitBounds, 14, false, .05);
        if (fitted.overflow) warn('ir_text_overflow', `${id}:${i}:${column}`, 'Table cell needs more space; split the table.');
        return { text: fitted.text, style: {
          fill: hex(i % 2 === 0 ? t.palette.surface : t.palette.canvas), border: { color: hex(t.palette.border), width: .5 },
          padding: [padding, padding, padding, padding], align: typeof value === 'number' ? 'right' : 'left', valign: 'mid',
          fontFamily: firstFont(t.typography.bodyFont), fontSize: fitted.fontSize, fontColor: hex(i === 0 ? t.palette.primary : t.palette.ink), bold: i === 0,
        } };
      }) }));
      emit({ type: 'table', sourceId: id, ...b, columnWidths: block.columns.map(() => w), rows });
    }
  }

  for (const overlay of slide.overlays || []) {
    const b = box(overlay.x * W, overlay.y * H, overlay.w * W, overlay.h * H);
    if (overlay.sourceNote) sourceNotes.add(overlay.sourceNote);
    if (overlay.type === 'image') await addImage(overlay, b, resolveThemeTokens(theme, mergeThemeOverrides(slide.styleOverride, overlay.styleOverride)));
    else if (overlay.type === 'text') addText(overlay.id, overlay.text, b, tokens, 'body', { color: overlay.color, rotation: overlay.rotation });
    else shape(overlay.id, b, overlay.color || tokens.palette.accent, { shapeType: overlay.shape, style: overlay.rotation == null ? {} : { rotate: overlay.rotation } });
  }

  return validateEditableSlideScene({
    width: W, height: H, slideNumber, background: hex(tokens.palette.canvas), nodes,
    speakerNotes: [slide.speakerNotes, ...[...sourceNotes].map((note) => `Source: ${note}`)].filter(Boolean).join('\n\n'),
  });
}
