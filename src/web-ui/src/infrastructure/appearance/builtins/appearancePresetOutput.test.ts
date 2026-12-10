import { themeCssVariables, themes, type ThemeTokenName } from '@openbitfun/theme-openbitfun';
import { describe, expect, it } from 'vitest';
import { compositeOver, parseColor, relativeLuminance } from '../srgb';
import { SUBAGENT_AVATAR_IDS } from '../../../flow_chat/subagent-identity/catalog';
import { APPEARANCE_ROOT_TOKEN_NAMES } from '../appearanceTokenContract';

import { builtinAppearancePalettes } from './palettes';
import {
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

  it('keeps published light field states in root and chrome while preserving named palettes', () => {
    const settings = getBuiltinAppearance('openbitfun-light')?.renderers?.['theme-tokens']?.settings;
    for (const tokens of [settings?.tokens, settings?.scopes?.chrome].filter(Boolean)) {
      for (const [name, value] of Object.entries(themes.light)) {
        // Paint states stay public. Text-bearing placeholders use the preset's AA ink.
        if ((name.startsWith('color.field.') && name !== 'color.field.placeholder')
          || name === 'color.actionCard.background' || name.startsWith('color.composer.')) {
          expect(tokens?.[themeCssVariables[name as ThemeTokenName]]).toBe(value);
        }
      }
    }
    expect(settings?.tokens['--openbitfun-color-number-badge-background']).toBe(themes.light['color.numberBadge.background']);
    expect(statusContrast(settings!.tokens['--openbitfun-color-key-hint-content']!,
      settings!.tokens['--openbitfun-color-key-hint-background']!, settings!.tokens['--openbitfun-color-surface-raised']!))
      .toBeGreaterThanOrEqual(4.5);
    expect(settings?.tokens['--openbitfun-color-scrollbar-thumb']).toBe(themes.light['color.scrollbar.thumb']);
    expect(settings?.tokens['--openbitfun-color-field-border']).toBe('rgba(0, 0, 0, 0.08)');
    expect(settings?.tokens['--openbitfun-color-field-border-hover']).toBe('rgba(0, 0, 0, 0.20)');
    expect(settings?.tokens['--openbitfun-color-field-border-active']).toBe('rgba(0, 0, 0, 0.20)');
    expect(settings?.tokens['--openbitfun-color-field-border-focus']).toBe(themes.light['color.field.borderFocus']);
    expect(settings?.tokens['--openbitfun-color-field-group-background']).toBe('rgba(0, 0, 0, 0.03)');
    expect(settings?.tokens['--openbitfun-color-field-placeholder']).toBe(settings?.tokens['--openbitfun-color-content-muted']);
    for (const palette of builtinAppearancePalettes) {
      if (palette.id === 'openbitfun-light') continue;
      const tokens = getBuiltinAppearanceThemeTokens(palette.id);
      expect(tokens['--openbitfun-color-action-card-background']).toBe(palette.colors.element.base);
      expect(tokens['--openbitfun-color-field-border']).toBe(palette.colors.border.base);
      expect(tokens['--openbitfun-color-field-border-focus']).toBe(palette.colors.accent[500]);
      expect(tokens['--openbitfun-color-field-border-active']).toBe(palette.colors.accent[500]);
      expect(tokens['--openbitfun-color-field-group-background']).toBe(palette.colors.background.tertiary);
      expect(tokens['--openbitfun-color-field-placeholder']).toBe(tokens['--openbitfun-color-content-muted']);
    }
  });
  it('uses the public Button palette in default appearances without changing shared action colors', () => {
    for (const mode of ['light', 'dark'] as const) {
      const appearance = getBuiltinAppearance(`openbitfun-${mode}`);
      const settings = appearance?.renderers?.['theme-tokens']?.settings;
      for (const [name, value] of Object.entries(themes[mode])) {
        if (!name.startsWith('component.button.')) continue;
        const actual = settings?.tokens[themeCssVariables[name as ThemeTokenName]];
        if (['component.button.content', 'component.button.textContent', 'component.button.textContentHover'].includes(name)) {
          // Foregrounds remain readable on top of the published Button paint.
          expect(statusContrast(actual!, settings!.tokens['--openbitfun-component-button-fill-background-hover']!,
            settings!.tokens['--openbitfun-color-surface-raised']!)).toBeGreaterThanOrEqual(4.5);
        } else {
          expect(actual).toBe(value);
        }
      }
    }
    const light = getBuiltinAppearanceThemeTokens('openbitfun-light');
    expect(light['--openbitfun-component-button-content']).toBe('rgba(0, 0, 0, 0.80)');
    expect(light['--openbitfun-component-button-text-content']).toBe(light['--openbitfun-color-link-default']);
    expect(light['--openbitfun-color-action-primary-background']).toBe('#101a27');
    expect(light['--openbitfun-color-action-neutral-content']).toBe('rgba(0, 0, 0, 0.80)');
  });

  it('preserves the action colors of branded presets through the Button contract', () => {
    for (const palette of builtinAppearancePalettes) {
      if (palette.id === 'openbitfun-light' || palette.id === 'openbitfun-dark') continue;
      const tokens = getBuiltinAppearanceThemeTokens(palette.id);
      expect(tokens['--openbitfun-component-button-primary-background']).toBe(tokens['--openbitfun-color-action-primary-background']);
      expect(statusContrast(tokens['--openbitfun-component-button-text-content']!, tokens['--openbitfun-color-action-neutral-surface-hover']!,
        tokens['--openbitfun-color-surface-raised']!), palette.id).toBeGreaterThanOrEqual(4.5);
      expect(tokens['--openbitfun-component-button-content']).toBe(tokens['--openbitfun-color-action-neutral-content']);
    }
  });

  it('keeps menu label and caption colors consistent between the public light theme and product portals', () => {
    const settings = getBuiltinAppearance('openbitfun-light')!.renderers!['theme-tokens']!.settings;
    for (const tokens of [settings.tokens, ...(settings.scopes?.chrome ? [settings.scopes.chrome] : [])]) {
      expect(tokens['--openbitfun-color-action-neutral-content']).toBe(themes.light['color.action.neutral.content']);
      expect(tokens['--openbitfun-color-content-caption']).toBe(tokens['--openbitfun-color-content-muted']);
    }
    for (const palette of builtinAppearancePalettes.filter(p => p.id !== 'openbitfun-light')) {
      const tokens = getBuiltinAppearanceThemeTokens(palette.id);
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

  it('keeps approved near-neutral preset stops scoped to their semantic roles', () => {
    const serializedAppearances = JSON.stringify(builtinAppearancePalettes).toLowerCase();
    const lightAppearance = builtinAppearancePalettes.find(appearance => appearance.id === 'openbitfun-light');

    expect(lightAppearance?.colors.background.primary).toBe('#fdfdfd');
    expect(lightAppearance?.monaco?.colors.background).toBe('#ffffff');
    expect(lightAppearance?.monaco?.colors.lineHighlight).toBe('rgba(16, 26, 39, 0.03)');
    expect(serializedAppearances.match(/#fdfdfd/g)).toHaveLength(1);
    expect(serializedAppearances).not.toContain('#e2e6eb');
    expect(serializedAppearances).not.toContain('#f0f2f5');
  });

  it('keeps the default light appearance on the neutral, navy, and restrained semantic palette', () => {
    const lightAppearance = builtinAppearancePalettes.find(appearance => appearance.id === 'openbitfun-light');
    const tokens = getBuiltinAppearanceThemeTokens('openbitfun-light');

    expect(lightAppearance).toMatchObject({
      description: 'Light appearance - Crisp white surfaces, soft neutral grays, deep navy actions',
      version: '2.5.0',
      colors: {
        background: {
          primary: '#fdfdfd',
          secondary: '#ffffff',
          tertiary: '#f7f7f7',
          elevated: '#ffffff',
          workbench: '#f3f3f5',
          scene: '#ffffff',
          chrome: '#f8f8f9',
        },
        text: {
          primary: 'rgba(0, 0, 0, 0.80)',
          secondary: 'rgba(0, 0, 0, 0.60)',
          muted: '#6a6a6a',
          disabled: 'rgba(0, 0, 0, 0.30)',
        },
        accent: {
          50: 'rgba(16, 26, 39, 0.03)',
          100: '#f3f3f5',
          500: '#101a27',
          600: '#1c1c1f',
          700: '#000000',
        },
        semantic: createSemanticColors('light'),
        border: {
          base: 'rgba(16, 26, 39, 0.15)',
        },
        element: {
          subtle: 'rgba(16, 26, 39, 0.03)',
          soft: '#f3f3f5',
        },
      },
      components: {
        button: {
          primary: {
            default: { background: '#101a27', color: '#ffffff' },
            hover: { background: '#1c1c1f', color: '#ffffff' },
            active: { background: '#000000', color: '#ffffff' },
          },
        },
      },
      monaco: {
        colors: {
          background: '#ffffff',
          lineHighlight: 'rgba(16, 26, 39, 0.03)',
        },
      },
    });
    expect(tokens).toMatchObject({
      '--openbitfun-color-surface-chrome': '#f8f8f9',
      '--openbitfun-color-selection-surface': 'rgba(0, 0, 0, 0.08)',
      '--openbitfun-component-config-page-section-background': '#f7f7f7',
      '--openbitfun-component-config-page-section-border': 'rgba(16, 26, 39, 0.08)',
      '--openbitfun-component-config-page-section-border-width': '1px',
      '--openbitfun-component-config-page-divider': 'rgba(16, 26, 39, 0.08)',
    });
  });

  it('keeps settings row hover feedback separated from dark scene surfaces', () => {
    const darkAppearance = builtinAppearancePalettes.find(
      appearance => appearance.id === 'openbitfun-dark',
    );
    const tokens = getBuiltinAppearanceThemeTokens('openbitfun-dark');

    expect(tokens).toMatchObject({
      '--openbitfun-color-surface-scene': '#1c1c1f',
      '--openbitfun-color-surface-tertiary': '#0e0e10',
      '--openbitfun-color-action-quiet-hover': 'rgba(255, 255, 255, 0.06)',
      '--openbitfun-color-action-neutral-surface': 'rgba(255, 255, 255, 0.1)',
      '--openbitfun-component-config-page-row-hover-background': 'rgba(255, 255, 255, 0.1)',
    });

    expect(tokens['--openbitfun-component-config-page-row-hover-background'])
      .toBe(darkAppearance?.colors.element.base);
    expect(tokens['--openbitfun-component-config-page-row-hover-background'])
      .not.toBe(darkAppearance?.colors.element.soft);

    for (const appearance of builtinAppearancePalettes.filter(
      entry => entry.type === 'dark' && !entry.components?.configPage?.rowHover,
    )) {
      expect(
        getBuiltinAppearanceThemeTokens(appearance.id)[
          '--openbitfun-component-config-page-row-hover-background'
        ],
        appearance.id,
      ).toBe(appearance.colors.element.base);
    }
  });

  it('keeps monochrome content readable while projecting inverse structural chrome', () => {
    const monochrome = builtinAppearancePalettes.find(
      appearance => appearance.id === 'openbitfun-monochrome',
    );
    const monochromePackage = getBuiltinAppearance('openbitfun-monochrome');
    const tokens = getBuiltinAppearanceThemeTokens('openbitfun-monochrome');
    const chromeTokens = monochromePackage?.renderers?.['theme-tokens']?.settings.scopes?.chrome;

    expect(monochrome).toMatchObject({
      type: 'light',
      description: 'Black-and-white contrast appearance - Deep black chrome, bright white workspace, soft neutral blocks',
      colors: {
        background: {
          primary: '#ffffff',
          scene: '#ffffff',
        },
        text: {
          primary: 'rgba(0, 0, 0, 0.80)',
          secondary: 'rgba(0, 0, 0, 0.60)',
          muted: '#6a6a6a',
        },
        border: {
          subtle: 'rgba(16, 26, 39, 0.08)',
          base: 'rgba(16, 26, 39, 0.15)',
          prominent: 'rgba(16, 26, 39, 0.48)',
        },
        element: {
          subtle: 'rgba(16, 26, 39, 0.03)',
          soft: '#f3f3f5',
          strong: 'rgba(0, 0, 0, 0.10)',
        },
        accent: {
          500: '#1c1c1f',
          600: '#000000',
        },
        chrome: {
          background: {
            primary: '#1c1c1f',
            secondary: '#262626',
          },
          text: {
            primary: '#f3f3f5',
            secondary: '#b0b0b0',
            muted: '#858585',
            disabled: '#555555',
          },
          accent: {
            500: '#f3f3f5',
            600: '#ffffff',
          },
        },
      },
      components: {
        button: {
          primary: {
            default: { background: '#1c1c1f', color: '#ffffff' },
            hover: { background: '#000000', color: '#ffffff' },
          },
        },
        configPage: {
          section: {
            background: '#f3f3f5',
            border: 'transparent',
            borderWidth: '0',
            shadow: 'none',
          },
          divider: 'rgba(16, 26, 39, 0.08)',
          rowHover: 'rgba(16, 26, 39, 0.03)',
        },
      },
    });
    expect(tokens).toMatchObject({
      '--openbitfun-color-surface-canvas': '#ffffff',
      '--openbitfun-color-content-primary': 'rgba(0, 0, 0, 0.80)',
      '--openbitfun-color-content-disabled': 'rgba(0, 0, 0, 0.30)',
      '--openbitfun-color-border-subtle': 'rgba(16, 26, 39, 0.08)',
      '--openbitfun-color-border-default': 'rgba(16, 26, 39, 0.15)',
      '--openbitfun-color-surface-subtle': 'rgba(16, 26, 39, 0.03)',
      '--openbitfun-color-action-quiet-hover': '#f3f3f5',
      '--openbitfun-color-scrollbar-thumb': 'rgba(0, 0, 0, 0.2)',
      '--openbitfun-component-config-page-section-background': '#f3f3f5',
      '--openbitfun-component-config-page-section-border': 'transparent',
      '--openbitfun-component-config-page-section-border-width': '0',
      '--openbitfun-component-config-page-section-shadow': 'none',
      '--openbitfun-component-config-page-divider': 'rgba(16, 26, 39, 0.08)',
    });
    expect(statusContrast(tokens!['--openbitfun-color-content-secondary']!,
      tokens!['--openbitfun-color-action-quiet-hover']!, tokens!['--openbitfun-color-surface-canvas']!)).toBeGreaterThanOrEqual(4.5);
    expect(statusContrast(chromeTokens!['--openbitfun-color-content-primary']!,
      chromeTokens!['--openbitfun-color-action-neutral-surface-pressed']!, chromeTokens!['--openbitfun-color-surface-chrome']!))
      .toBeGreaterThanOrEqual(4.5);
    expect(chromeTokens).toMatchObject({
      '--openbitfun-color-surface-canvas': '#1c1c1f',
      '--openbitfun-color-action-quiet-hover': 'rgba(255, 255, 255, 0.06)',
    });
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
