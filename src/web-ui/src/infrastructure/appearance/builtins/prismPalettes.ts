import type { AppearancePalette, SecondaryAccentColors } from './AppearancePalette';
import { blendColor, createFlintPalette } from './flintPalette';
import { createSecondaryAccentScale } from './paletteHelpers';
import {
  FLINT_PRISM_ALABASTER_ID,
  FLINT_PRISM_CRYSTAL_ID,
  FLINT_PRISM_OBSIDIAN_ID,
  FLINT_PRISM_WARM_ID,
  PRISM_APPEARANCE_IDS,
  PRISM_PALETTE_DEFINITIONS,
  type PrismAppearanceId,
  type PrismPaletteDefinition,
} from './prismPaletteDefinitions';
import type { AppearanceMode } from '../types';

export {
  FLINT_PRISM_ALABASTER_ID,
  FLINT_PRISM_CRYSTAL_ID,
  FLINT_PRISM_OBSIDIAN_ID,
  FLINT_PRISM_WARM_ID,
  PRISM_APPEARANCE_IDS,
  type PrismAppearanceId,
};

export type PrismTemperature = 'cool' | 'warm';

/**
 * 同色温配对映射：跟随系统时在同色温组内切换深/浅模式。
 * - 冷色组：Crystal（冷浅）↔ Obsidian（冷暗）
 * - 暖色组：Alabaster（暖浅）↔ Warm（暖暗）
 */
export const PRISM_TEMPERATURE_PAIRS: Readonly<Record<PrismTemperature, Readonly<{ dark: PrismAppearanceId; light: PrismAppearanceId }>>> = Object.freeze({
  cool: Object.freeze({
    dark: FLINT_PRISM_OBSIDIAN_ID,
    light: FLINT_PRISM_CRYSTAL_ID,
  }),
  warm: Object.freeze({
    dark: FLINT_PRISM_WARM_ID,
    light: FLINT_PRISM_ALABASTER_ID,
  }),
});

export function isPrismAppearanceId(id: string | null | undefined): id is PrismAppearanceId {
  return typeof id === 'string' && (PRISM_APPEARANCE_IDS as readonly string[]).includes(id);
}

export function getPrismTemperature(id: string | null | undefined): PrismTemperature {
  if (id === FLINT_PRISM_OBSIDIAN_ID || id === FLINT_PRISM_CRYSTAL_ID) return 'cool';
  return 'warm';
}

export function getPairedPrismAppearanceId(
  temperature: PrismTemperature,
  mode: AppearanceMode,
): PrismAppearanceId {
  return PRISM_TEMPERATURE_PAIRS[temperature][mode];
}

function createPrismPalette(definition: PrismPaletteDefinition): AppearancePalette {
  const skin = definition.colors;
  const base = createFlintPalette(definition.id, definition.name, definition.mode, skin);
  const isDark = definition.mode === 'dark';
  const neutral = (amount: number) => blendColor(skin.text, skin.surface, amount);
  const tertiary = isDark
    ? blendColor(skin.surfaceElevated, skin.surface, 0.50)
    : blendColor(skin.canvas, skin.sidebar, 0.60);
  const primaryButton = (background: string) => ({
    background,
    color: skin.accentForeground,
    border: 'transparent',
    shadow: 'none',
  });
  const purple: SecondaryAccentColors = createSecondaryAccentScale({
    base: definition.purple.base,
    hover: definition.purple.hover,
    alpha: isDark ? { 100: 0.10, 200: 0.18 } : { 100: 0.08, 200: 0.15 },
  });
  const { shadowRgb, specularRgb } = definition;

  return {
    ...base,
    description: definition.description,
    author: 'Flint',
    version: '1.0.0',
    colors: {
      ...base.colors,
      background: {
        ...base.colors.background,
        tertiary,
      },
      text: {
        ...base.colors.text,
        secondary: blendColor(skin.text, skin.textMuted, 0.48),
        disabled: neutral(0.40),
      },
      accent: {
        ...base.colors.accent,
        500: skin.accent,
        600: definition.accentStops.hover,
        700: definition.accentStops.active,
      },
      purple,
      border: {
        ...base.colors.border,
        subtle: blendColor(skin.border, skin.surface, 0.78),
        base: skin.border,
        medium: blendColor(skin.borderStrong, skin.border, 0.45),
        strong: skin.borderStrong,
        prominent: skin.borderStrong,
      },
      element: {
        subtle: neutral(0.035),
        soft: neutral(0.06),
        base: neutral(0.085),
        medium: neutral(0.12),
        strong: neutral(0.155),
      },
      git: {
        ...base.colors.git,
        branch: skin.textMuted,
        branchBg: neutral(0.08),
      },
      scrollbar: {
        thumb: blendColor(skin.borderStrong, skin.border, 0.55),
        thumbHover: skin.textMuted,
      },
    },
    components: {
      ...base.components,
      button: {
        primary: {
          default: primaryButton(skin.accent),
          hover: primaryButton(definition.accentStops.hover),
          active: primaryButton(definition.accentStops.active),
        },
        ghost: {
          default: { color: skin.textMuted },
          hover: { ...primaryButton(neutral(0.065)), color: skin.text },
        },
      },
      configPage: {
        section: {
          background: skin.surface,
          border: skin.border,
          borderWidth: '1px',
          shadow: 'none',
        },
        divider: blendColor(skin.border, skin.surface, 0.78),
        rowHover: neutral(0.065),
      },
    },
    effects: {
      ...base.effects,
      radius: {
        ...base.effects.radius,
        sm: '6px',
        base: '8px',
        lg: '10px',
        xl: '14px',
      },
      blur: {
        subtle: 'blur(12px) saturate(145%)',
        base: 'blur(20px) saturate(165%)',
      },
      shadow: isDark
        ? {
            xs: `inset 0 1px 0 rgba(${specularRgb}, 0.07), 0 1px 2px rgba(${shadowRgb}, 0.42)`,
            sm: `inset 0 1px 0 rgba(${specularRgb}, 0.08), 0 4px 12px -4px rgba(${shadowRgb}, 0.48)`,
            base: `inset 0 1px 0 rgba(${specularRgb}, 0.09), 0 12px 28px -8px rgba(${shadowRgb}, 0.56)`,
            lg: `inset 0 1px 0 rgba(${specularRgb}, 0.1), 0 18px 40px -12px rgba(${shadowRgb}, 0.64)`,
            xl: `inset 0 1px 0 rgba(${specularRgb}, 0.11), 0 28px 56px -14px rgba(${shadowRgb}, 0.72)`,
          }
        : {
            xs: `inset 0 1px 0 rgba(${specularRgb}, 0.9), 0 1px 2px rgba(${shadowRgb}, 0.045)`,
            sm: `inset 0 1px 0 rgba(${specularRgb}, 0.92), 0 4px 12px -4px rgba(${shadowRgb}, 0.075)`,
            base: `inset 0 1px 0 rgba(${specularRgb}, 0.95), 0 10px 26px -8px rgba(${shadowRgb}, 0.11)`,
            lg: `inset 0 1px 0 rgba(${specularRgb}, 0.96), 0 16px 36px -10px rgba(${shadowRgb}, 0.14)`,
            xl: `inset 0 1px 0 rgba(${specularRgb}, 0.98), 0 24px 48px -12px rgba(${shadowRgb}, 0.17)`,
          },
    },
    motion: {
      duration: {
        instant: '0.09s',
        fast: '0.14s',
        base: '0.22s',
        slow: '0.32s',
      },
      easing: {
        standard: 'cubic-bezier(0.23, 1, 0.32, 1)',
        decelerate: 'cubic-bezier(0.16, 1, 0.3, 1)',
        smooth: 'cubic-bezier(0.22, 1.08, 0.36, 1)',
      },
    },
  };
}

export const flintPrismObsidianPalette: AppearancePalette = createPrismPalette(PRISM_PALETTE_DEFINITIONS[0]);
export const flintPrismWarmPalette: AppearancePalette = createPrismPalette(PRISM_PALETTE_DEFINITIONS[1]);
export const flintPrismCrystalPalette: AppearancePalette = createPrismPalette(PRISM_PALETTE_DEFINITIONS[2]);
export const flintPrismAlabasterPalette: AppearancePalette = createPrismPalette(PRISM_PALETTE_DEFINITIONS[3]);

export const prismAppearancePalettes: readonly AppearancePalette[] = Object.freeze([
  flintPrismObsidianPalette,
  flintPrismWarmPalette,
  flintPrismCrystalPalette,
  flintPrismAlabasterPalette,
]);
