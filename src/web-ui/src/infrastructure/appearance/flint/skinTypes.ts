import type { AppearanceMode } from '../types';

export const MAX_SKIN_BYTES = 512 * 1024;

export const skinRoles = [
  'canvas', 'sidebar', 'surface', 'surfaceElevated', 'text', 'textMuted',
  'border', 'borderStrong', 'accent', 'accentForeground', 'messageSurface',
  'userMessageSurface', 'codeBackground', 'codeBorder', 'terminalBackground',
  'terminalForeground', 'selection', 'success', 'warning', 'danger', 'info',
] as const;

export type SkinRole = typeof skinRoles[number];
export type SkinColors = Record<SkinRole, string>;
export type SkinOverrides = Partial<SkinColors>;

/** Base roles apply to appearance; the other mode inherits its Flint defaults. */
export interface FlintSkin {
  schema: 'flint.skin';
  version: 1;
  name: string;
  appearance: AppearanceMode;
  colors: SkinOverrides;
  variants?: Partial<Record<AppearanceMode, SkinOverrides>>;
  css?: string;
}
export interface ParsedSkin { skin: FlintSkin; format: SkinFormat }

export type SkinFormat = 'flint' | 't3' | 'vscode';

export class SkinValidationError extends Error {
  constructor(
    readonly code: 'json' | 'format' | 'field' | 'color' | 'size' | 'cssSize' | 'cssSyntax' | 'cssUnsafe',
    readonly path = '',
  ) {
    super(`${code}${path ? `: ${path}` : ''}`);
    this.name = 'SkinValidationError';
  }
}
