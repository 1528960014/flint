import { buildBuiltinAppearance } from '../builtins/buildBuiltinAppearance';
import { createFlintPalette, FLINT_OBSIDIAN_ID, FLINT_PAPER_ID } from '../builtins/flintPalette';
import { flintColors } from '../builtins/flintColors';
import type { AppearanceMode, AppearancePackage, ResolvedAppearance } from '../types';
import { resolveSkinColors } from './flintSkin';
import type { FlintSkin, SkinColors } from './skinTypes';

export function skinPackage(id: string, skin: FlintSkin, mode: AppearanceMode): AppearancePackage {
  return buildBuiltinAppearance(createFlintPalette(id, skin.name, mode, resolveSkinColors(skin, mode)), 'imported');
}

export function resolveSkinMode(skin: FlintSkin, system: AppearanceMode): AppearanceMode {
  return skin.variants?.[system] ? system : skin.appearance;
}

export function exportResolvedSkin(current: ResolvedAppearance): FlintSkin {
  const { mode, name, renderers } = current;
  const tokens = renderers['theme-tokens']?.tokens;
  const terminal = renderers.xterm?.surfaces.terminal;
  const monaco = renderers.monaco?.colors;
  const colors: SkinColors = { ...flintColors[mode] };
  const projections = {
    canvas: tokens?.['--openbitfun-color-surface-canvas'], sidebar: tokens?.['--openbitfun-color-surface-chrome'],
    surface: tokens?.['--openbitfun-color-surface-panel'], surfaceElevated: tokens?.['--openbitfun-color-surface-raised'],
    text: tokens?.['--openbitfun-color-content-primary'], textMuted: tokens?.['--openbitfun-color-content-muted'],
    border: tokens?.['--openbitfun-color-border-subtle'], borderStrong: tokens?.['--openbitfun-color-border-strong'],
    accent: tokens?.['--openbitfun-color-accent-default'], accentForeground: tokens?.['--openbitfun-color-action-primary-content'],
    messageSurface: tokens?.['--openbitfun-color-surface-scene'],
    userMessageSurface: tokens?.['--openbitfun-component-conversation-user-surface'] ?? tokens?.['--openbitfun-color-action-quiet-hover'],
    codeBackground: tokens?.['--openbitfun-component-markdown-code-background'] ?? monaco?.['editor.background'],
    codeBorder: tokens?.['--openbitfun-component-markdown-code-border'] ?? tokens?.['--openbitfun-color-border-subtle'],
    terminalBackground: terminal?.background, terminalForeground: terminal?.foreground,
    selection: tokens?.['--openbitfun-color-selection-surface'],
    success: tokens?.['--openbitfun-color-status-success-content'], warning: tokens?.['--openbitfun-color-status-warning-content'],
    danger: tokens?.['--openbitfun-color-status-danger-content'], info: tokens?.['--openbitfun-color-status-info-content'],
  } satisfies Record<keyof SkinColors, string | undefined>;
  for (const role of Object.keys(projections) as (keyof SkinColors)[]) {
    if (projections[role] !== undefined) colors[role] = projections[role];
  }
  const signature = current.id === FLINT_PAPER_ID || current.id === FLINT_OBSIDIAN_ID;
  return { schema: 'flint.skin', version: 1, name, appearance: mode, colors,
    ...(signature ? { variants: { [mode === 'dark' ? 'light' : 'dark']: flintColors[mode === 'dark' ? 'light' : 'dark'] } } : {}),
  };
}
