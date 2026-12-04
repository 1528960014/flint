import Color from 'colorjs.io';

/**
 * Builds the `srcdoc` document for an inline visual card.
 *
 * Security model: the iframe is `sandbox="allow-scripts"` (no `allow-same-origin`),
 * so the content gets an opaque origin and cannot read the host DOM, storage, or
 * cookies. The document itself also carries a strict CSP: no network requests,
 * no navigation, inline styles and scripts only. Height and theme messages are
 * correlation-checked with a per-instance nonce.
 */
export const INLINE_VISUAL_MIN_HEIGHT = 80;
export const INLINE_VISUAL_MAX_HEIGHT = 2400;
export const INLINE_VISUAL_IFRAME_SANDBOX = 'allow-scripts';

export const INLINE_VISUAL_HEIGHT_MESSAGE = 'flint-visual:height';
export const INLINE_VISUAL_THEME_MESSAGE = 'flint-visual:theme';

export const INLINE_VISUAL_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export type InlineVisualColorScheme = 'light' | 'dark';

export type InlineVisualTokens = Record<string, string>;

export interface InlineVisualTheme {
  tokens: InlineVisualTokens;
  colorScheme: InlineVisualColorScheme;
}

/** Semantic typography roles the guest document consumes directly. */
const INLINE_VISUAL_TYPOGRAPHY_TOKENS = [
  '--openbitfun-type-flow-body-font-family',
  '--openbitfun-type-flow-body-font-size',
  '--openbitfun-type-flow-body-line-height',
] as const;

/**
 * Design tokens exposed to visual content. The left side is the shadcn-style
 * vocabulary generated visuals already use; the right side is the host token it
 * resolves from. Values are read from the host's computed custom properties so
 * user appearance packages flow through unchanged.
 */
export const INLINE_VISUAL_TOKEN_SOURCES: Readonly<Record<string, string>> = {
  '--background': '--openbitfun-color-surface-scene',
  '--foreground': '--openbitfun-color-content-primary',
  '--card': '--openbitfun-color-surface-raised',
  '--card-foreground': '--openbitfun-color-content-primary',
  '--muted': '--openbitfun-color-surface-subtle',
  '--muted-foreground': '--openbitfun-color-content-secondary',
  '--border': '--openbitfun-color-border-subtle',
  '--primary': '--openbitfun-color-accent-default',
  '--primary-foreground': '--openbitfun-color-content-on-dark',
  '--accent': '--openbitfun-color-accent-surface',
  '--accent-foreground': '--openbitfun-color-content-primary',
  '--radius': '--openbitfun-radius-lg',
};

// Compatibility only: persisted visual documents may use these names. Build the
// keys dynamically so they do not extend the static CSS-token contract.
const legacyToken = (name: string): string => `--${name}`;

const LEGACY_TOKEN_ALIASES: Readonly<Record<string, string>> = {
  [legacyToken('bg-primary')]: '--background',
  [legacyToken('color-text-primary')]: '--foreground',
  [legacyToken('color-text-secondary')]: '--muted-foreground',
  [legacyToken('border-subtle')]: '--border',
  [legacyToken('color-accent-500')]: '--primary',
};

function parseColor(value: string): Color | undefined {
  try {
    return new Color(value);
  } catch {
    return undefined;
  }
}

function readableForeground(value: string | undefined, background: Color | undefined, scheme: InlineVisualColorScheme): string | undefined {
  if (!value || !background) return value;
  const foreground = parseColor(value);
  if (!foreground || background.alpha !== 1) return value;
  const alpha = foreground.alpha;
  let luminance = foreground.luminance;
  if (alpha !== 1) {
    const [r, g, b] = foreground.to('srgb').coords;
    const [bgR, bgG, bgB] = background.to('srgb').coords;
    const inverseAlpha = 1 - alpha;
    // In non-interpolating CSS color operations, missing channels act as zero.
    luminance = new Color('srgb', [
      (r ?? 0) * alpha + (bgR ?? 0) * inverseAlpha,
      (g ?? 0) * alpha + (bgG ?? 0) * inverseAlpha,
      (b ?? 0) * alpha + (bgB ?? 0) * inverseAlpha,
    ]).luminance;
  }
  const ratio = (Math.max(luminance, background.luminance) + 0.05) / (Math.min(luminance, background.luminance) + 0.05);
  if (ratio >= 4.5) return value;
  // Use the browser's light/dark text pair, including on a contrasting card.
  return (background.luminance > 0.179) === (scheme === 'light') ? 'CanvasText' : 'Canvas';
}

/** Values must not be able to break out of the `:root{...}` block. */
function isSafeTokenValue(value: string): boolean {
  return value.length > 0 && !/[;{}<>\\]/.test(value);
}

export function resolveInlineVisualTheme(target: HTMLElement, fallbackScheme: InlineVisualColorScheme): InlineVisualTheme {
  const computed = getComputedStyle(target);
  const tokens: InlineVisualTokens = {};
  for (const [alias, source] of Object.entries(INLINE_VISUAL_TOKEN_SOURCES)) {
    const value = computed.getPropertyValue(source).trim();
    if (isSafeTokenValue(value)) tokens[alias] = value;
  }
  const paintedBackground = computed.backgroundColor;
  const paint = parseColor(paintedBackground);
  if (paint?.alpha === 1) tokens['--background'] = paintedBackground;
  const background = parseColor(tokens['--background']);
  const card = parseColor(tokens['--card']) ?? background;
  const colorScheme = background?.alpha === 1
    ? (background.luminance > 0.179 ? 'light' : 'dark')
    : computed.colorScheme === 'light' || computed.colorScheme === 'dark' ? computed.colorScheme : fallbackScheme;
  const primary = tokens['--foreground'];
  const foreground = readableForeground(primary, background, colorScheme);
  const cardForeground = readableForeground(primary, card, colorScheme);
  const secondary = readableForeground(tokens['--muted-foreground'], background, colorScheme);
  const accentForeground = readableForeground(primary, parseColor(tokens['--accent']), colorScheme);
  if (foreground) tokens['--foreground'] = foreground;
  if (cardForeground) tokens['--card-foreground'] = cardForeground;
  if (secondary) tokens['--muted-foreground'] = secondary;
  if (accentForeground) tokens['--accent-foreground'] = accentForeground;
  for (const [alias, source] of Object.entries(INLINE_VISUAL_TOKEN_SOURCES)) {
    // A single host foreground role supplies several distinct guest roles.
    if (alias === '--card-foreground' || alias === '--accent-foreground') continue;
    if (tokens[alias]) tokens[source] = tokens[alias];
  }
  for (const [alias, source] of Object.entries(LEGACY_TOKEN_ALIASES)) {
    if (tokens[source]) tokens[alias] = tokens[source];
  }
  for (const name of INLINE_VISUAL_TYPOGRAPHY_TOKENS) {
    const value = computed.getPropertyValue(name).trim();
    if (isSafeTokenValue(value)) tokens[name] = value;
  }
  return { tokens, colorScheme };
}

export function renderTokenStyle(tokens: InlineVisualTokens, colorScheme?: InlineVisualColorScheme): string {
  const declarations: string[] = [];
  if (colorScheme) declarations.push(`color-scheme: ${colorScheme}`);
  for (const [name, value] of Object.entries(tokens)) {
    if (!name.startsWith('--') || !isSafeTokenValue(value)) continue;
    declarations.push(`${name}: ${value}`);
  }
  return `:root{${declarations.join(';')}}`;
}

const BASE_STYLE = [
  'html,body{margin:0;padding:0;background:transparent;}',
  'body{font-family:var(--openbitfun-type-flow-body-font-family);font-size:var(--openbitfun-type-flow-body-font-size);',
  'line-height:var(--openbitfun-type-flow-body-line-height);color:var(--openbitfun-color-content-primary);',
  'overflow:hidden;}',
  '*,*::before,*::after{box-sizing:border-box;}',
  'img,svg,video{max-width:100%;height:auto;}',
  'a{color:var(--openbitfun-color-accent-default);}',
  '.flint-visual-root{display:flow-root;}',
].join('');

const BRIDGE_SCRIPT = `
(function () {
  var nonce = '__NONCE__';
  var themeStyle = document.getElementById('flint-visual-theme');
  var pending = 0;
  function report() {
    pending = 0;
    parent.postMessage({
      type: '${INLINE_VISUAL_HEIGHT_MESSAGE}',
      nonce: nonce,
      height: Math.ceil(Math.max(
        document.documentElement.scrollHeight,
        document.body ? document.body.scrollHeight : 0,
      )),
    }, '*');
  }
  function schedule() {
    if (pending) return;
    pending = requestAnimationFrame(report);
  }
  if (document.body) {
    new ResizeObserver(schedule).observe(document.documentElement);
    new ResizeObserver(schedule).observe(document.body);
  }
  window.addEventListener('load', schedule);
  window.addEventListener('resize', schedule);
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.type !== '${INLINE_VISUAL_THEME_MESSAGE}' || data.nonce !== nonce) return;
    if (themeStyle && typeof data.css === 'string') themeStyle.textContent = data.css;
    if (data.colorScheme) document.documentElement.style.colorScheme = data.colorScheme;
    schedule();
  });
  schedule();
})();
`.trim();

export interface BuildInlineVisualDocumentOptions {
  html: string;
  tokens?: InlineVisualTokens;
  nonce: string;
  colorScheme?: InlineVisualColorScheme;
  /** Standalone export keeps the same CSP and styles but drops the bridge. */
  standalone?: boolean;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function headInjection(options: BuildInlineVisualDocumentOptions): string {
  const theme = renderTokenStyle(options.tokens ?? {}, options.colorScheme);
  return [
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(INLINE_VISUAL_CONTENT_SECURITY_POLICY)}">`,
    `<meta name="color-scheme" content="${options.colorScheme ?? 'light dark'}">`,
    `<style id="flint-visual-theme">${theme}</style>`,
    `<style id="flint-visual-base">${BASE_STYLE}</style>`,
  ].join('');
}

function scriptInjection(options: BuildInlineVisualDocumentOptions): string {
  if (options.standalone) return '';
  const nonce = options.nonce.replace(/[^A-Za-z0-9_-]/g, '');
  return `<script nonce="${nonce}">${BRIDGE_SCRIPT.replace('__NONCE__', nonce)}</script>`;
}

/** Full HTML documents keep their own shell; inject head/body payloads in place. */
function injectIntoDocument(html: string, options: BuildInlineVisualDocumentOptions): string {
  const head = headInjection(options);
  const script = scriptInjection(options);
  let output = html;
  if (/<head[^>]*>/i.test(output)) {
    output = output.replace(/<head[^>]*>/i, match => `${match}${head}`);
  } else {
    output = output.replace(/<html[^>]*>/i, match => `${match}<head>${head}</head>`);
  }
  if (script) {
    output = /<\/body>/i.test(output)
      ? output.replace(/<\/body>/i, `${script}</body>`)
      : `${output}${script}`;
  }
  return output;
}

export function buildInlineVisualDocument(options: BuildInlineVisualDocumentOptions): string {
  const html = options.html.trim();
  if (/^\s*(?:<!doctype|<html[\s>])/i.test(html)) return injectIntoDocument(html, options);

  const lang = options.colorScheme === 'dark' ? 'dark' : 'light';
  return [
    '<!doctype html>',
    `<html lang="${lang}">`,
    '<head>',
    '<meta charset="utf-8">',
    headInjection(options),
    '</head>',
    '<body>',
    `<div class="flint-visual-root">${html}</div>`,
    scriptInjection(options),
    '</body>',
    '</html>',
  ].join('');
}

export interface InlineVisualHeightMessage {
  type: typeof INLINE_VISUAL_HEIGHT_MESSAGE;
  nonce: string;
  height: number;
}

export interface InlineVisualThemeMessage {
  type: typeof INLINE_VISUAL_THEME_MESSAGE;
  nonce: string;
  css: string;
  colorScheme: InlineVisualColorScheme;
}

export function readInlineVisualHeightMessage(value: unknown): InlineVisualHeightMessage | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { type?: unknown; nonce?: unknown; height?: unknown };
  if (candidate.type !== INLINE_VISUAL_HEIGHT_MESSAGE) return null;
  if (typeof candidate.nonce !== 'string' || typeof candidate.height !== 'number') return null;
  if (!Number.isFinite(candidate.height)) return null;
  return { type: INLINE_VISUAL_HEIGHT_MESSAGE, nonce: candidate.nonce, height: candidate.height };
}

export function clampInlineVisualHeight(height: number): number {
  return Math.min(INLINE_VISUAL_MAX_HEIGHT, Math.max(INLINE_VISUAL_MIN_HEIGHT, Math.ceil(height)));
}

let nonceCounter = 0;

export function createInlineVisualNonce(): string {
  nonceCounter += 1;
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);
  return `${random}-${nonceCounter}`;
}
