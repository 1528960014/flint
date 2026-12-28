import { themes } from '@openbitfun/theme-openbitfun';
import { describe, expect, it } from 'vitest';
import { compositeOver, parseColor, relativeLuminance } from '../srgb';
import { SUBAGENT_AVATAR_IDS } from '../../../flow_chat/subagent-identity/catalog';
import { APPEARANCE_ROOT_TOKEN_NAMES } from '../appearanceTokenContract';

import { builtinAppearancePalettes } from './palettes';
import {
  DEFAULT_DARK_APPEARANCE_ID,
  DEFAULT_LIGHT_APPEARANCE_ID,
  getBuiltinAppearance,
  getBuiltinAppearanceThemeTokens,
} from './catalog';
import {
  PLUGIN_APPEARANCE_COLOR_KEYS,
  createPluginAppearanceColorProjection,
} from '../adapters/PluginAppearanceProjection';
import {
  createAccentScale,
  createGitColors,
  createSemanticColors,
  createSecondaryAccentScale,
  overlayBlack,
  overlayWhite,
  rgbFromHex,
  rgbaFromHex,
} from './paletteHelpers';

function statusContrast(content: string, tint: string, background: string): number {
  const parse = (css: string) => parseColor(css, false)!;
  const bg = compositeOver(parse(tint), parse(background));
  const first = relativeLuminance(compositeOver(parse(content), bg));
  const second = relativeLuminance(bg);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe('builtin appearance preset output', () => {
  it('keeps subagent hover colors distinct and readable in every conversation theme', () => {
    for (const palette of builtinAppearancePalettes) {
      const tokens = getBuiltinAppearanceThemeTokens(palette.id);
      for (const id of SUBAGENT_AVATAR_IDS) {
        const name = `--openbitfun-domain-subagent-${id}` as const;
        const accent = tokens[name];
        expect(APPEARANCE_ROOT_TOKEN_NAMES).toContain(name);
        expect(accent).not.toBe(palette.colors.text.primary);
        const background = palette.colors.background.scene;
        expect(statusContrast(accent!, background, background), `${palette.id}: ${name}`)
          .toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps field, placeholder, and action card tokens aligned across all official builtin palettes', () => {
    for (const palette of builtinAppearancePalettes) {
      const tokens = getBuiltinAppearanceThemeTokens(palette.id);
      expect(tokens['--openbitfun-color-action-card-background']).toBe(palette.colors.element.base);
      expect(tokens['--openbitfun-color-field-border']).toBe(palette.colors.border.base);
      expect(tokens['--openbitfun-color-field-border-focus']).toBe(palette.colors.accent[500]);
      expect(tokens['--openbitfun-color-field-border-active']).toBe(palette.colors.accent[500]);
      expect(tokens['--openbitfun-color-field-group-background']).toBe(palette.colors.background.tertiary);
      expect(tokens['--openbitfun-color-field-placeholder']).toBe(tokens['--openbitfun-color-content-muted']);
    }
  });

  it('preserves action colors and AA contrast across all official Prism palettes through the Button contract', () => {
    for (const palette of builtinAppearancePalettes) {
      const tokens = getBuiltinAppearanceThemeTokens(palette.id);
      expect(tokens['--openbitfun-component-button-primary-background']).toBe(tokens['--openbitfun-color-action-primary-background']);
      expect(statusContrast(tokens['--openbitfun-component-button-text-content']!, tokens['--openbitfun-color-action-neutral-surface-hover']!,
        tokens['--openbitfun-color-surface-raised']!), palette.id).toBeGreaterThanOrEqual(4.5);
      expect(tokens['--openbitfun-component-button-content']).toBe(tokens['--openbitfun-color-action-neutral-content']);
      expect(tokens['--openbitfun-color-action-neutral-content']).toBe(tokens['--openbitfun-component-button-content']);
    }
  });

  it('formats hex palette references as stable rgb strings', () => {
    expect(rgbFromHex('#00e6ff')).toBe('rgb(0, 230, 255)');
    expect(rgbaFromHex('#00e6ff', 0.12)).toBe('rgba(0, 230, 255, 0.12)');
    expect(rgbaFromHex('#00e6ff', '0.12')).toBe('rgba(0, 230, 255, 0.12)');
    expect(overlayBlack(0.3)).toBe('rgba(0, 0, 0, 0.3)');
    expect(overlayWhite(0.08)).toBe('rgba(255, 255, 255, 0.08)');
  });

  it('preserves published statuses in existing presets and the shared Git lifecycle in every theme', () => {
    for (const appearance of builtinAppearancePalettes) {
      const mode = appearance.type;
      const values = themes[mode];
      const tokens = getBuiltinAppearanceThemeTokens(appearance.id);
      for (const [key, tone] of [['success', 'success'], ['warning', 'warning'], ['error', 'danger'], ['info', 'info']] as const) {
        if (appearance.flint) {
          expect(tokens[`--openbitfun-color-status-${tone}-content`]).toBe(appearance.flint[tone]);
          continue;
        }
        expect(appearance.colors.semantic[key]).toBe(values[`color.status.${tone}.content`]);
        expect(appearance.colors.semantic[`${key}Bg`]).toBe(values[`color.status.${tone}.surface`]);
        expect(appearance.colors.semantic[`${key}Border`]).toBe(values[`color.status.${tone}.border`]);
        for (const role of ['emphasis', 'content', 'surface', 'border'] as const) {
          expect(tokens[`--openbitfun-color-status-${tone}-${role}`]).toBe(values[`color.status.${tone}.${role}`]);
        }
      }
      expect(appearance.colors.git).toMatchObject({
        added: values['color.codeChange.added'],
        staged: values['color.codeChange.added'],
        deleted: values['color.codeChange.removed'],
        changes: values['color.status.warning.emphasis'],
      });
      expect(createGitColors(mode, { branch: 'currentColor', branchBg: 'transparent' })).toMatchObject(
        { ...appearance.colors.git, branch: 'currentColor', branchBg: 'transparent' },
      );
      if (!appearance.flint) expect(createSemanticColors(mode)).toEqual(appearance.colors.semantic);
      const chromeTokens = getBuiltinAppearance(appearance.id)?.renderers?.['theme-tokens']?.settings.scopes?.chrome;
      for (const tone of ['info', 'success', 'warning', 'danger'] as const) {
        const contentKey = `--openbitfun-color-status-${tone}-content` as const;
        const surfaceKey = `--openbitfun-color-status-${tone}-surface` as const;
        for (const background of Object.values(appearance.colors.background)) {
          expect(statusContrast(tokens[contentKey], tokens[surfaceKey], background), `${appearance.id} ${tone}`).toBeGreaterThanOrEqual(4.5);
        }
        if (chromeTokens && appearance.colors.chrome) {
          expect(chromeTokens[contentKey]).toBe(themes[appearance.colors.chrome.type ?? mode][`color.status.${tone}.content`]);
          for (const background of Object.values(appearance.colors.chrome.background)) {
            expect(statusContrast(chromeTokens[contentKey], chromeTokens[surfaceKey], background), `${appearance.id} chrome ${tone}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it('derives repeated palette families from compact authoring inputs', () => {
    expect(createAccentScale({
      base: '#60a5fa',
      hover: '#3b82f6',
    })).toEqual({
      50: 'rgba(96, 165, 250, 0.04)',
      100: 'rgba(96, 165, 250, 0.08)',
      200: 'rgba(96, 165, 250, 0.15)',
      300: 'rgba(96, 165, 250, 0.25)',
      400: 'rgba(96, 165, 250, 0.4)',
      500: '#60a5fa',
      600: '#3b82f6',
      700: 'rgba(59, 130, 246, 0.8)',
    });

    expect(createSecondaryAccentScale({
      base: '#8b5cf6',
      hover: '#7c3aed',
    })).toEqual({
      100: 'rgba(139, 92, 246, 0.08)',
      200: 'rgba(139, 92, 246, 0.15)',
      500: '#8b5cf6',
      600: '#7c3aed',
    });
  });

  it('does not carry retired runtime-only authoring stops in builtin appearance schemas', () => {
    for (const appearance of builtinAppearancePalettes) {
      expect(appearance.colors.accent).not.toHaveProperty('800');
      expect(appearance.colors.purple).not.toHaveProperty('50');
      expect(appearance.colors.purple).not.toHaveProperty('400');
      expect(appearance.colors.purple).not.toHaveProperty('800');
      expect(appearance.colors.background).not.toHaveProperty('quaternary');
      expect(appearance.colors.background).not.toHaveProperty('tooltip');
      expect(appearance.colors.element).not.toHaveProperty('elevated');
    }
  });

  it('keeps default light and dark appearance ids anchored to the Prism warm pair', () => {
    expect(DEFAULT_LIGHT_APPEARANCE_ID).toBe('flint-prism-alabaster');
    expect(DEFAULT_DARK_APPEARANCE_ID).toBe('flint-prism-warm');

    const lightTokens = getBuiltinAppearanceThemeTokens(DEFAULT_LIGHT_APPEARANCE_ID);
    expect(lightTokens['--openbitfun-color-surface-chrome']).toBe('#eeece6');
    expect(lightTokens['--openbitfun-color-surface-scene']).toBe('#faf8f4');

    const darkTokens = getBuiltinAppearanceThemeTokens(DEFAULT_DARK_APPEARANCE_ID);
    expect(darkTokens['--openbitfun-color-surface-chrome']).toBe('#120f0c');
    expect(darkTokens['--openbitfun-color-surface-scene']).toBe('#1a1511');
  });

  it('keeps settings row hover feedback separated from scene surfaces across all official presets', () => {
    for (const appearance of builtinAppearancePalettes) {
      const tokens = getBuiltinAppearanceThemeTokens(appearance.id);
      expect(tokens['--openbitfun-component-config-page-row-hover-background'], appearance.id)
        .toBeTruthy();
      expect(tokens['--openbitfun-component-config-page-row-hover-background'], appearance.id)
        .not.toBe(tokens['--openbitfun-component-config-page-section-background']);
    }
  });

  it('projects builtin appearances to a compact OpenCode-compatible plugin color key set', () => {
    expect(PLUGIN_APPEARANCE_COLOR_KEYS).toEqual([
      'primary',
      'secondary',
      'accent',
      'success',
      'warning',
      'error',
      'info',
    ]);

    for (const appearance of builtinAppearancePalettes) {
      const projection = createPluginAppearanceColorProjection(appearance);

      expect(Object.keys(projection).sort()).toEqual([...PLUGIN_APPEARANCE_COLOR_KEYS].sort());
      expect(projection.primary).toBe(appearance.colors.accent[500]);
      expect(projection.secondary).toBe(appearance.colors.purple?.[500] ?? appearance.colors.accent[600]);
      expect(projection.accent).toBe(appearance.colors.accent[600]);
      expect(projection.success).toBe(appearance.colors.semantic.success);
      expect(projection.warning).toBe(appearance.colors.semantic.warning);
      expect(projection.error).toBe(appearance.colors.semantic.error);
      expect(projection.info).toBe(appearance.colors.semantic.info);
    }
  });
});
