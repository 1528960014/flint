export type AppearanceMode = 'light' | 'dark';

export const SKIN_ROLES = [
  'canvas',
  'sidebar',
  'surface',
  'surfaceElevated',
  'text',
  'textMuted',
  'border',
  'borderStrong',
  'accent',
  'accentForeground',
  'messageSurface',
  'userMessageSurface',
  'codeBackground',
  'codeBorder',
  'terminalBackground',
  'terminalForeground',
  'selection',
  'success',
  'warning',
  'danger',
  'info',
] as const;

export type SkinRole = (typeof SKIN_ROLES)[number];
export type SkinColors = Record<SkinRole, string>;
export type SkinOverrides = Partial<SkinColors>;
export type SkinFormat = 'flint' | 't3' | 'vscode';

/** Base roles apply to `appearance`; the opposite mode inherits Flint defaults unless overridden in `variants`. */
export interface FlintSkin {
  schema: 'flint.skin';
  version: 1;
  name: string;
  appearance: AppearanceMode;
  colors: SkinOverrides;
  variants?: Partial<Record<AppearanceMode, SkinOverrides>>;
  css?: string;
}

export interface ParsedSkin {
  skin: FlintSkin;
  format: SkinFormat;
}

export type SkinValidationCode =
  | 'json'
  | 'format'
  | 'field'
  | 'color'
  | 'size'
  | 'cssSize'
  | 'cssSyntax'
  | 'cssUnsafe';

export class SkinValidationError extends Error {
  readonly code: SkinValidationCode;
  readonly path: string;

  constructor(code: SkinValidationCode, path = '') {
    super(`${code}${path ? `: ${path}` : ''}`);
    this.name = 'SkinValidationError';
    this.code = code;
    this.path = path;
  }
}

export const SKIN_ROLE_CSS_VARS: Readonly<Record<SkinRole, `--flint-${string}`>> = {
  canvas: '--flint-canvas',
  sidebar: '--flint-sidebar',
  surface: '--flint-surface',
  surfaceElevated: '--flint-surface-elevated',
  text: '--flint-text',
  textMuted: '--flint-text-muted',
  border: '--flint-border',
  borderStrong: '--flint-border-strong',
  accent: '--flint-accent',
  accentForeground: '--flint-accent-fg',
  messageSurface: '--flint-msg-surface',
  userMessageSurface: '--flint-user-msg-surface',
  codeBackground: '--flint-code-bg',
  codeBorder: '--flint-code-border',
  terminalBackground: '--flint-term-bg',
  terminalForeground: '--flint-term-fg',
  selection: '--flint-selection',
  success: '--flint-success',
  warning: '--flint-warning',
  danger: '--flint-danger',
  info: '--flint-info',
};

/** Startup compatibility mirror aligned with Electron preload.ts bootstrap variables. */
export const LEGACY_BOOTSTRAP_CSS_MIRROR: Readonly<Partial<Record<SkinRole, string>>> = {
  canvas: '--openbitfun-color-surface-canvas',
  sidebar: '--openbitfun-color-surface-chrome',
  surface: '--openbitfun-color-surface-panel',
  surfaceElevated: '--openbitfun-color-surface-raised',
  text: '--openbitfun-color-content-primary',
  textMuted: '--openbitfun-color-content-muted',
  accent: '--openbitfun-color-accent-default',
  messageSurface: '--openbitfun-color-surface-scene',
};
