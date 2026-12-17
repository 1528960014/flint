import type { AppearancePalette, SecondaryAccentColors } from './AppearancePalette';
import { blendColor, createFlintPalette } from './flintPalette';
import { createSecondaryAccentScale } from './paletteHelpers';
import type { SkinColors } from '../flint/skinTypes';
import type { AppearanceMode } from '../types';

export const FLINT_PRISM_OBSIDIAN_ID = 'flint-prism-obsidian';
export const FLINT_PRISM_WARM_ID = 'flint-prism-warm';
export const FLINT_PRISM_CRYSTAL_ID = 'flint-prism-crystal';
export const FLINT_PRISM_ALABASTER_ID = 'flint-prism-alabaster';

export const PRISM_APPEARANCE_IDS = Object.freeze([
  FLINT_PRISM_OBSIDIAN_ID,
  FLINT_PRISM_WARM_ID,
  FLINT_PRISM_CRYSTAL_ID,
  FLINT_PRISM_ALABASTER_ID,
] as const);

export type PrismAppearanceId = typeof PRISM_APPEARANCE_IDS[number];

export function isPrismAppearanceId(id: string | null | undefined): id is PrismAppearanceId {
  return typeof id === 'string' && (PRISM_APPEARANCE_IDS as readonly string[]).includes(id);
}

interface PrismPaletteDefinition {
  id: PrismAppearanceId;
  name: string;
  mode: AppearanceMode;
  description: string;
  colors: SkinColors;
  /** Dedicated hover/pressed accent stops tuned in hue/chroma so primary actions never wash out or turn muddy. */
  accentStops: {
    hover: string;
    active: string;
  };
  /** Secondary purple/iris family harmonized with the theme temperature. */
  purple: {
    base: string;
    hover: string;
  };
  /** Temperature-calibrated shadow RGB channels (`r, g, b`) for multi-layer ambient occlusion. */
  shadowRgb: string;
  /** Specular hairline RGB channels (`r, g, b`) for top 1px optical rim lighting. */
  specularRgb: string;
}

const PRISM_PALETTE_DEFINITIONS: readonly PrismPaletteDefinition[] = [
  {
    id: FLINT_PRISM_OBSIDIAN_ID,
    name: 'Prism Obsidian',
    mode: 'dark',
    description: 'Cool graphite obsidian with five-tier optical elevation, soft glare-free ink, and luminous ice-cobalt accents',
    colors: {
      canvas: '#11151d',
      sidebar: '#0b0d12',
      surface: '#171c26',
      surfaceElevated: '#1f2532',
      text: '#e9ecf2',
      textMuted: '#9ea9be',
      border: '#262d3d',
      borderStrong: '#5a6784',
      accent: '#5e92f3',
      accentForeground: '#070b14',
      messageSurface: '#11151d',
      userMessageSurface: '#1c2436',
      codeBackground: '#0e1117',
      codeBorder: '#262d3d',
      terminalBackground: '#080a0e',
      terminalForeground: '#e9ecf2',
      selection: '#213558',
      success: '#5cd69a',
      warning: '#f0be5e',
      danger: '#f27979',
      info: '#79b2fa',
    },
    accentStops: {
      hover: '#7ba9f8',
      active: '#92b9fb',
    },
    purple: {
      base: '#a282f7',
      hover: '#b69bfa',
    },
    shadowRgb: '4, 7, 14',
    specularRgb: '226, 236, 255',
  },
  {
    id: FLINT_PRISM_WARM_ID,
    name: 'Prism Warm',
    mode: 'dark',
    description: 'Deep roasted espresso charcoal tuned for low-blue-light reading with warm terracotta-amber optics',
    colors: {
      canvas: '#1a1511',
      sidebar: '#120f0c',
      surface: '#221c17',
      surfaceElevated: '#2d251e',
      text: '#efeae1',
      textMuted: '#b3a594',
      border: '#382f27',
      borderStrong: '#766556',
      accent: '#e08e45',
      accentForeground: '#1a1007',
      messageSurface: '#1a1511',
      userMessageSurface: '#32261c',
      codeBackground: '#16120e',
      codeBorder: '#382f27',
      terminalBackground: '#0e0c09',
      terminalForeground: '#efeae1',
      selection: '#47321f',
      success: '#6fd194',
      warning: '#f2c15a',
      danger: '#f07c6b',
      info: '#7fb0e8',
    },
    accentStops: {
      hover: '#ec9f55',
      active: '#f4b06b',
    },
    purple: {
      base: '#c08ce0',
      hover: '#cfa2eb',
    },
    shadowRgb: '12, 8, 5',
    specularRgb: '255, 241, 222',
  },
  {
    id: FLINT_PRISM_CRYSTAL_ID,
    name: 'Prism Crystal',
    mode: 'light',
    description: 'Crisp alpine daylight glass with cool glacier-mist sidebar, layered snow surfaces, and deep sapphire accents',
    colors: {
      canvas: '#f1f5fb',
      sidebar: '#e5ecf5',
      surface: '#f8fafe',
      surfaceElevated: '#ffffff',
      text: '#101828',
      textMuted: '#4c5b73',
      border: '#d3dde9',
      borderStrong: '#607089',
      accent: '#1e50c6',
      accentForeground: '#ffffff',
      messageSurface: '#f1f5fb',
      userMessageSurface: '#dfe9f8',
      codeBackground: '#eaf0f8',
      codeBorder: '#d3dde9',
      terminalBackground: '#edf2f9',
      terminalForeground: '#101828',
      selection: '#d2e3fc',
      success: '#136b43',
      warning: '#8c4f0a',
      danger: '#b8252a',
      info: '#1a56b8',
    },
    accentStops: {
      hover: '#1740a8',
      active: '#12338c',
    },
    purple: {
      base: '#6442c8',
      hover: '#5333b0',
    },
    shadowRgb: '16, 24, 40',
    specularRgb: '255, 255, 255',
  },
  {
    id: FLINT_PRISM_ALABASTER_ID,
    name: 'Prism Alabaster',
    mode: 'light',
    description: 'Clean archival gallery plaster paper with linen sidebar, warm espresso ink, and kiln-terracotta accents',
    colors: {
      canvas: '#faf8f4',
      sidebar: '#eeece6',
      surface: '#fdfcf9',
      surfaceElevated: '#ffffff',
      text: '#1c1917',
      textMuted: '#574f47',
      border: '#dfd9d0',
      borderStrong: '#756c62',
      accent: '#ab4616',
      accentForeground: '#ffffff',
      messageSurface: '#faf8f4',
      userMessageSurface: '#f1e7dc',
      codeBackground: '#f3f0ea',
      codeBorder: '#dfd9d0',
      terminalBackground: '#f6f3ed',
      terminalForeground: '#1c1917',
      selection: '#f2dfd0',
      success: '#1c6844',
      warning: '#8a4c0b',
      danger: '#ab2a26',
      info: '#1f548c',
    },
    accentStops: {
      hover: '#913910',
      active: '#782d0b',
    },
    purple: {
      base: '#76499e',
      hover: '#623a85',
    },
    shadowRgb: '28, 25, 23',
    specularRgb: '255, 253, 249',
  },
];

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
