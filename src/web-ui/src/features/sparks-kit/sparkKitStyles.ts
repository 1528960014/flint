/**
 * Offline CSS projection for inline Sparks.
 *
 * Spark documents never link a CDN stylesheet. The host mirrors its semantic
 * appearance tokens into the sandboxed document, so a Spark inherits the active
 * light/dark mode, custom JSON skin, radius, and typography without a network
 * request or a second theme implementation.
 */

import sparkUiKitCss from '../../../../shared/spark-ui/spark-ui.css?raw';

export type SparkKitColorScheme = 'light' | 'dark';

export type SparkKitTokens = Record<string, string>;

export interface SparkKitTheme {
  tokens: SparkKitTokens;
  colorScheme: SparkKitColorScheme;
}

/**
 * The contract handed to Spark templates. `font` and `type` are both mirrored
 * because appearance packages may publish either family while product
 * typography tokens use `--openbitfun-type-*`.
 */
export const SPARK_KIT_THEME_TOKEN_PREFIXES = [
  '--openbitfun-color-',
  '--openbitfun-radius',
  '--openbitfun-font-',
  '--openbitfun-type-',
  '--openbitfun-bg',
  '--openbitfun-text',
  '--openbitfun-accent',
  '--openbitfun-border',
  '--openbitfun-element-',
  '--openbitfun-field-',
  '--openbitfun-focus-',
  '--openbitfun-link',
  '--openbitfun-shadow-',
  '--openbitfun-success',
  '--openbitfun-warning',
  '--openbitfun-error',
  '--openbitfun-info',
  '--openbitfun-scrollbar-',
  '--openbitfun-surface',
] as const;

export const SPARK_KIT_ROOT_ID = 'flint-spark-root';
export const SPARK_KIT_THEME_STYLE_ID = 'flint-spark-theme';

const THEME_TOKEN_NAME_PATTERN = /^--openbitfun-[a-z0-9-]+$/;

export function isSparkKitThemeToken(name: string): boolean {
  if (!THEME_TOKEN_NAME_PATTERN.test(name)) return false;
  return SPARK_KIT_THEME_TOKEN_PREFIXES.some(prefix => name.startsWith(prefix));
}

/** A token value must not be able to close the generated `:root` block. */
export function isSafeSparkKitTokenValue(value: string): boolean {
  return value.length > 0 && !/[;{}<>\\\r\n]/.test(value);
}

export function renderSparkKitThemeCss(theme: SparkKitTheme): string {
  const declarations: string[] = [`color-scheme:${theme.colorScheme}`];
  for (const [name, value] of Object.entries(theme.tokens)) {
    if (!isSparkKitThemeToken(name) || !isSafeSparkKitTokenValue(value)) continue;
    declarations.push(`${name}:${value}`);
  }
  return `:root{${declarations.join(';')}}`;
}

/**
 * Guest reset + unified Spark UI Kit. Maps host semantic tokens into the same
 * `--openbitfun-*` / `--spark-*` design language used by full-page Sparks so
 * inline chat cards and standalone windows look identical in light and dark mode.
 */
export const SPARK_KIT_TOKEN_BRIDGE_STYLE = [
  ':root{',
  '--openbitfun-bg:var(--openbitfun-color-surface-canvas, #0e0e10);',
  '--openbitfun-bg-secondary:var(--openbitfun-color-surface-panel, #1c1c1f);',
  '--openbitfun-bg-tertiary:var(--openbitfun-color-surface-subtle, #141417);',
  '--openbitfun-bg-elevated:var(--openbitfun-color-surface-elevated, #222226);',
  '--openbitfun-text:var(--openbitfun-color-content-primary, #e8e8e8);',
  '--openbitfun-text-secondary:var(--openbitfun-color-content-secondary, #b0b0b0);',
  '--openbitfun-text-muted:var(--openbitfun-color-content-muted, #858585);',
  '--openbitfun-text-on-accent:var(--openbitfun-color-accent-on, #ffffff);',
  '--openbitfun-accent:var(--openbitfun-color-accent-default, #60a5fa);',
  '--openbitfun-accent-hover:var(--openbitfun-color-accent-hover, #3b82f6);',
  '--openbitfun-border:var(--openbitfun-color-border-default, rgba(255,255,255,0.14));',
  '--openbitfun-border-subtle:var(--openbitfun-color-border-subtle, rgba(255,255,255,0.08));',
  '--openbitfun-element-bg:var(--openbitfun-color-fill-subtle, rgba(255,255,255,0.07));',
  '--openbitfun-element-hover:var(--openbitfun-color-fill-hover, rgba(255,255,255,0.12));',
  '--openbitfun-field-bg:var(--openbitfun-color-surface-panel, #1c1c1f);',
  '--openbitfun-field-border:var(--openbitfun-color-border-default, rgba(255,255,255,0.14));',
  '--openbitfun-focus-ring:var(--openbitfun-color-accent-default, #60a5fa);',
  '--openbitfun-success:var(--openbitfun-color-status-success-content, #5fc178);',
  '--openbitfun-warning:var(--openbitfun-color-status-warning-content, #ff930f);',
  '--openbitfun-error:var(--openbitfun-color-status-danger-content, #f47f7d);',
  '--openbitfun-info:var(--openbitfun-color-status-info-content, #7dafff);',
  '--openbitfun-radius:var(--openbitfun-radius-md, 8px);',
  '--openbitfun-radius-lg:var(--openbitfun-radius-lg, 12px);',
  '--openbitfun-font-sans:var(--openbitfun-type-flow-body-font-family, system-ui, -apple-system, sans-serif);',
  '}',
  'html[data-openbitfun-appearance-mode="light"]{',
  '--openbitfun-bg:var(--openbitfun-color-surface-canvas, #fdfdfd);',
  '--openbitfun-bg-secondary:var(--openbitfun-color-surface-panel, #ffffff);',
  '--openbitfun-bg-tertiary:var(--openbitfun-color-surface-subtle, #f4f5f7);',
  '--openbitfun-bg-elevated:var(--openbitfun-color-surface-elevated, #ffffff);',
  '--openbitfun-text:var(--openbitfun-color-content-primary, rgba(0,0,0,0.84));',
  '--openbitfun-text-secondary:var(--openbitfun-color-content-secondary, rgba(0,0,0,0.62));',
  '--openbitfun-text-muted:var(--openbitfun-color-content-muted, #6a6a6a);',
  '--openbitfun-border:var(--openbitfun-color-border-default, rgba(16,26,39,0.14));',
  '--openbitfun-border-subtle:var(--openbitfun-color-border-subtle, rgba(16,26,39,0.08));',
  '--openbitfun-element-bg:var(--openbitfun-color-fill-subtle, rgba(0,0,0,0.04));',
  '--openbitfun-element-hover:var(--openbitfun-color-fill-hover, rgba(0,0,0,0.08));',
  '--openbitfun-field-bg:var(--openbitfun-color-surface-panel, #ffffff);',
  '--openbitfun-field-border:var(--openbitfun-color-border-default, rgba(16,26,39,0.12));',
  '}',
].join('');

export const SPARK_KIT_BASE_STYLE = [
  SPARK_KIT_TOKEN_BRIDGE_STYLE,
  'html,body{margin:0;padding:0;background:transparent;}',
  'body{font-family:var(--openbitfun-type-flow-body-font-family, var(--openbitfun-font-sans));',
  'font-size:var(--openbitfun-type-flow-body-font-size, 13px);',
  'line-height:var(--openbitfun-type-flow-body-line-height, 1.5);',
  'color:var(--openbitfun-color-content-primary, var(--openbitfun-text));overflow:hidden;}',
  '*,*::before,*::after{box-sizing:border-box;}',
  'img,svg,video,canvas{max-width:100%;}',
  'a{color:var(--openbitfun-color-accent-default, var(--openbitfun-accent));}',
  `#${SPARK_KIT_ROOT_ID}{display:flow-root;min-inline-size:0;}`,
  sparkUiKitCss,
].join('\n');
