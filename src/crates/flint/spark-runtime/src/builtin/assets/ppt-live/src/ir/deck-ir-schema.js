import { PALETTE_KEYS, THEME_PRESETS } from './deck-ir-themes.js';

export const SMART_LAYOUTS = Object.freeze([
  'cover-hero', 'cover-split', 'section-divider', 'split-media', 'bento-grid', 'kpi-showcase',
  'comparison-columns', 'timeline-horizontal', 'process-steps', 'chart-insight', 'table-evidence', 'closing-cta',
]);
export const SLIDE_LAYOUTS = Object.freeze([...SMART_LAYOUTS, 'custom-html']);
export const BLOCK_TYPES = Object.freeze(['heading', 'text', 'bullets', 'metric', 'card-grid', 'comparison', 'timeline', 'process', 'chart', 'table', 'quote', 'code', 'image']);
export const CHART_TYPES = Object.freeze(['bar', 'line', 'pie', 'doughnut']);
export const IMAGE_MODES = Object.freeze(['typography', 'ai-visual']);
export const DECK_RUN_MODES = Object.freeze(['outline_only', 'from_outline', 'full', 'revise_slide', 'revise_block']);
export const SLIDE_ID_PATTERN = /^slide-\d{2,4}$/;
export const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;
export const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;

// Not a general file reader: deck assets are portable, unescaped relative paths.
export function isDeckImagePath(src) {
  return typeof src === 'string' && /^(?:assets\/|\.openbitfun\/generated-images\/)/.test(src)
    && /\.(?:png|jpe?g|webp)$/i.test(src)
    && src.split('/').every((part) => part && part === part.trim() && part !== '.' && part !== '..'
      && !/[\\:%?#<>"|*\x00-\x1f\x7f]/.test(part) && !part.endsWith('.'));
}

function isImageSource(src) {
  if (isDeckImagePath(src) || src?.match?.(RASTER_DATA_URL)) return true;
  if (typeof src !== 'string' || !/^https:\/\//i.test(src)) return false;
  try {
    const url = new URL(src);
    return Boolean(url.hostname && !url.username && !url.password);
  } catch { return false; }
}

export class DeckIrValidationError extends TypeError {
  constructor(path, reason) {
    super(`${path}: ${reason}`);
    this.name = 'DeckIrValidationError';
    this.path = path;
  }
}
const check = (condition, path, reason) => { if (!condition) throw new DeckIrValidationError(path, reason); };
const record = (value, path) => check(value !== null && typeof value === 'object' && !Array.isArray(value), path, 'expected object');
const text = (value, path, nonempty = false) => check(typeof value === 'string' && (!nonempty || value.trim()), path, nonempty ? 'expected non-empty string' : 'expected string');
const oneOf = (value, choices, path) => check(choices.includes(value), path, `expected one of ${choices.join(', ')}`);
const optional = (value, path, validate) => { if (value !== undefined) validate(value, path); };
const fields = (object, names, path) => names.forEach((key) => optional(object[key], `${path}.${key}`, text));
const list = (value, path, validate, minimum = 0, maximum = Infinity) => {
  check(Array.isArray(value) && value.length >= minimum && value.length <= maximum, path, `expected array (${minimum}–${maximum} items)`);
  for (let i = 0; i < value.length; i += 1) validate(value[i], `${path}[${i}]`);
};
const unique = (values, path) => check(new Set(values).size === values.length, path, 'duplicate IDs');
const density = (value, path) => oneOf(value, ['compact', 'standard', 'spacious'], path);
const color = (value, path) => check(typeof value === 'string' && HEX_COLOR_PATTERN.test(value), path, 'expected #RRGGBB');

export function validateThemeConfig(theme, path = 'theme') {
  record(theme, path);
  optional(theme.presetId, `${path}.presetId`, (v, p) => check(typeof v === 'string' && Object.hasOwn(THEME_PRESETS, v), p, 'unknown preset'));
  optional(theme.colorMode, `${path}.colorMode`, (v, p) => oneOf(v, ['light', 'dark'], p));
  optional(theme.density, `${path}.density`, density);
  optional(theme.surfaceStyle, `${path}.surfaceStyle`, (v, p) => oneOf(v, ['flat', 'bordered', 'elevated', 'glass'], p));
  optional(theme.radius, `${path}.radius`, (v, p) => oneOf(v, ['none', 'sm', 'md', 'lg'], p));
  optional(theme.palette, `${path}.palette`, (v, p) => {
    record(v, p);
    for (const [key, value] of Object.entries(v)) {
      oneOf(key, PALETTE_KEYS, p);
      color(value, `${p}.${key}`);
    }
  });
  optional(theme.typography, `${path}.typography`, (v, p) => {
    record(v, p);
    fields(v, ['headingFont', 'bodyFont', 'monoFont'], p);
    optional(v.scale, `${p}.scale`, density);
  });
  return theme;
}

export function validateOutlineCard(card, path = 'outlineCard') {
  record(card, path);
  text(card.id, `${path}.id`, true);
  text(card.title, `${path}.title`, true);
  check(typeof card.slide_id === 'string' && SLIDE_ID_PATTERN.test(card.slide_id), `${path}.slide_id`, 'expected slide-NN');
  list(card.bullets, `${path}.bullets`, text);
  optional(card.layoutHint, `${path}.layoutHint`, (v, p) => oneOf(v, SLIDE_LAYOUTS, p));
  fields(card, ['visualIntent', 'chapter'], path);
  return card;
}

const titleItem = (item, p) => {
  record(item, p);
  text(item.title, `${p}.title`, true);
  fields(item, ['body', 'label'], p);
};

export function validateContentBlock(block, path = 'block') {
  record(block, path);
  text(block.id, `${path}.id`, true);
  oneOf(block.type, BLOCK_TYPES, `${path}.type`);
  fields(block, ['sourceNote'], path);
  optional(block.styleOverride, `${path}.styleOverride`, validateThemeConfig);
  switch (block.type) {
    case 'heading': case 'text': case 'quote': case 'code':
      text(block.text, `${path}.text`);
      fields(block, ['attribution', 'language'], path);
      break;
    case 'bullets': list(block.items, `${path}.items`, text, 1); break;
    case 'metric':
      text(block.label, `${path}.label`, true);
      check(typeof block.value === 'string' || Number.isFinite(block.value), `${path}.value`, 'expected string or number');
      fields(block, ['detail'], path);
      break;
    case 'comparison': list(block.items, `${path}.items`, titleItem, 2, 4); break;
    case 'card-grid': case 'timeline': case 'process': list(block.items, `${path}.items`, titleItem, 1, 8); break;
    case 'chart': {
      oneOf(block.chartType, CHART_TYPES, `${path}.chartType`);
      list(block.categories, `${path}.categories`, text, 1, 32);
      const circular = ['pie', 'doughnut'].includes(block.chartType);
      list(block.series, `${path}.series`, (series, p) => {
        record(series, p);
        text(series.name, `${p}.name`, true);
        list(series.values, `${p}.values`, (v, vp) => check(Number.isFinite(v) && (!circular || v >= 0), vp, 'expected finite chart value'), block.categories.length, block.categories.length);
        if (circular) check(series.values.some((v) => v > 0), `${p}.values`, 'expected a positive value');
      }, 1, circular ? 1 : 8);
      fields(block, ['caption'], path);
      break;
    }
    case 'table':
      list(block.columns, `${path}.columns`, text, 1, 10);
      list(block.rows, `${path}.rows`, (row, p) => list(row, p, (cell, cp) => check(typeof cell === 'string' || Number.isFinite(cell), cp, 'expected string or number'), block.columns.length, block.columns.length), 0, 30);
      break;
    case 'image':
      check(isImageSource(block.src), `${path}.src`, 'expected deck raster path, raster data URL or HTTPS source');
      fields(block, ['alt', 'caption'], path);
      if (/^https:/i.test(block.src)) text(block.sourceNote, `${path}.sourceNote`, true);
      optional(block.fit, `${path}.fit`, (v, p) => oneOf(v, ['contain', 'cover'], p));
      if (block.width !== undefined || block.height !== undefined) {
        check(Number.isFinite(block.width) && block.width > 0 && Number.isFinite(block.height) && block.height > 0, path, 'width and height must both be positive');
      }
      break;
  }
  return block;
}

/** Geometry normalized to the 16:9 slide (0–1). Overlays paint in array order. */
export function validateFreeformOverlay(overlay, path = 'overlay') {
  record(overlay, path);
  text(overlay.id, `${path}.id`, true);
  oneOf(overlay.type, ['text', 'image', 'shape'], `${path}.type`);
  for (const key of ['x', 'y', 'w', 'h']) check(Number.isFinite(overlay[key]) && overlay[key] >= 0, `${path}.${key}`, 'expected nonnegative fraction');
  check(overlay.w > 0 && overlay.h > 0 && overlay.x + overlay.w <= 1.000001 && overlay.y + overlay.h <= 1.000001, path, 'overlay must fit within the slide');
  optional(overlay.rotation, `${path}.rotation`, (v, p) => check(Number.isFinite(v) && v >= -360 && v <= 360, p, 'expected degrees between -360 and 360'));
  optional(overlay.color, `${path}.color`, color);
  if (overlay.type === 'text') text(overlay.text, `${path}.text`);
  if (overlay.type === 'image') validateContentBlock(overlay, path);
  if (overlay.type === 'shape') oneOf(overlay.shape, ['rect', 'roundRect', 'ellipse'], `${path}.shape`);
  return overlay;
}

export function validateSlideNode(slide, path = 'slide') {
  record(slide, path);
  check(typeof slide.id === 'string' && SLIDE_ID_PATTERN.test(slide.id), `${path}.id`, 'expected slide-NN');
  text(slide.title, `${path}.title`);
  oneOf(slide.layout, SLIDE_LAYOUTS, `${path}.layout`);
  fields(slide, ['chapter', 'kicker', 'subtitle', 'speakerNotes'], path);
  list(slide.blocks, `${path}.blocks`, validateContentBlock, 0, 32);
  optional(slide.overlays, `${path}.overlays`, (v, p) => list(v, p, validateFreeformOverlay, 0, 64));
  unique([...slide.blocks, ...(slide.overlays ?? [])].map(({ id }) => id), path);
  optional(slide.styleOverride, `${path}.styleOverride`, validateThemeConfig);
  if (slide.layout === 'custom-html') {
    text(slide.customHtml, `${path}.customHtml`, true);
    check(!slide.blocks.length && !slide.overlays?.length, path, 'custom-html uses the legacy renderer, not semantic blocks/overlays');
  }
  return slide;
}

export function validateProjectManifestV2(deck) {
  record(deck, 'deck');
  check(deck.schemaVersion === 2, 'schemaVersion', 'expected version 2');
  fields(deck, ['id', 'language'], 'deck');
  text(deck.title, 'title');
  optional(deck.aspectRatio, 'aspectRatio', (v, p) => oneOf(v, ['16:9'], p));
  oneOf(deck.status, ['planning', 'outline_ready', 'complete'], 'status');
  validateThemeConfig(deck.theme);
  optional(deck.imageMode, 'imageMode', (v, p) => oneOf(v, IMAGE_MODES, p));
  list(deck.outline, 'outline', validateOutlineCard, deck.status === 'planning' ? 0 : 1);
  unique(deck.outline.map(({ id }) => id), 'outline.id');
  const ids = deck.outline.map(({ slide_id }) => slide_id);
  unique(ids, 'outline.slide_id');
  list(deck.slide_order, 'slide_order', text);
  unique(deck.slide_order, 'slide_order');
  check(ids.length === deck.slide_order.length && deck.slide_order.every((id) => ids.includes(id)), 'slide_order', 'must match outline slide IDs');
  return deck;
}

export function validateDeckDocumentV2(deck) {
  validateProjectManifestV2(deck);
  list(deck.slides, 'slides', validateSlideNode);
  unique(deck.slides.map(({ id }) => id), 'slides');
  const ids = deck.slides.map(({ id }) => id);
  check(ids.every((id) => deck.slide_order.includes(id)), 'slides', 'unexpected slide ID');
  if (deck.status === 'complete') check(ids.length === deck.slide_order.length, 'slides', 'missing slide');
  return deck;
}
