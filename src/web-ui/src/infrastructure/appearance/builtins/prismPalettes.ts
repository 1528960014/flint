import type { AppearancePalette } from './AppearancePalette';
import { createFlintPalette } from './flintPalette';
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
}

const PRISM_PALETTE_DEFINITIONS: readonly PrismPaletteDefinition[] = [
  {
    id: FLINT_PRISM_OBSIDIAN_ID,
    name: 'Prism Obsidian',
    mode: 'dark',
    description: 'Smoked neutral obsidian surfaces with crisp specular edges and cobalt prism accents',
    colors: {
      canvas: '#0e0e11',
      sidebar: '#09090b',
      surface: '#151519',
      surfaceElevated: '#1c1c22',
      text: '#f2f2f5',
      textMuted: '#9898a6',
      border: '#26262f',
      borderStrong: '#444454',
      accent: '#5b89d6',
      accentForeground: '#ffffff',
      messageSurface: '#0e0e11',
      userMessageSurface: '#1b1b22',
      codeBackground: '#09090b',
      codeBorder: '#25262f',
      terminalBackground: '#09090b',
      terminalForeground: '#f2f2f5',
      selection: '#223250',
      success: '#63d297',
      warning: '#f2be5c',
      danger: '#f27c76',
      info: '#7eb1ff',
    },
  },
  {
    id: FLINT_PRISM_WARM_ID,
    name: 'Prism Warm',
    mode: 'dark',
    description: 'Warm basalt charcoal palette tuned for low-blue-light night reading with amber sheen',
    colors: {
      canvas: '#141413',
      sidebar: '#10100f',
      surface: '#1b1b19',
      surfaceElevated: '#242320',
      text: '#f3f1ec',
      textMuted: '#a6a196',
      border: '#2c2a26',
      borderStrong: '#4c4840',
      accent: '#d99252',
      accentForeground: '#19120a',
      messageSurface: '#141413',
      userMessageSurface: '#22211e',
      codeBackground: '#0f0f0e',
      codeBorder: '#2e2c28',
      terminalBackground: '#10100f',
      terminalForeground: '#f3f1ec',
      selection: '#382e22',
      success: '#74d498',
      warning: '#f2c063',
      danger: '#f28379',
      info: '#8ab6fa',
    },
  },
  {
    id: FLINT_PRISM_CRYSTAL_ID,
    name: 'Prism Crystal',
    mode: 'light',
    description: 'Cool daylight crystal workspace with airy slate-blue sidebar and cobalt clarity',
    colors: {
      canvas: '#f4f7fb',
      sidebar: '#e8eef6',
      surface: '#ffffff',
      surfaceElevated: '#ffffff',
      text: '#0f172a',
      textMuted: '#52627a',
      border: '#d4deeb',
      borderStrong: '#8c9db4',
      accent: '#2563eb',
      accentForeground: '#ffffff',
      messageSurface: '#f4f7fb',
      userMessageSurface: '#e7eff9',
      codeBackground: '#ecf1f8',
      codeBorder: '#d0dbe8',
      terminalBackground: '#f4f7fb',
      terminalForeground: '#0f172a',
      selection: '#dbeafe',
      success: '#166534',
      warning: '#854d0e',
      danger: '#b91c1c',
      info: '#1d4ed8',
    },
  },
  {
    id: FLINT_PRISM_ALABASTER_ID,
    name: 'Prism Alabaster',
    mode: 'light',
    description: 'Soft warm alabaster paper surfaces with gentle editorial contrast',
    colors: {
      canvas: '#f6f4ee',
      sidebar: '#ebe6dc',
      surface: '#fcfbf7',
      surfaceElevated: '#ffffff',
      text: '#1d1b18',
      textMuted: '#5e584e',
      border: '#dad3c6',
      borderStrong: '#918879',
      accent: '#9e5422',
      accentForeground: '#ffffff',
      messageSurface: '#f6f4ee',
      userMessageSurface: '#eae4d9',
      codeBackground: '#eeeae0',
      codeBorder: '#d8d1c4',
      terminalBackground: '#f6f4ee',
      terminalForeground: '#1d1b18',
      selection: '#e7dccb',
      success: '#1c6438',
      warning: '#7c4a0d',
      danger: '#a92a25',
      info: '#1f4f8f',
    },
  },
];

function createPrismPalette(definition: PrismPaletteDefinition): AppearancePalette {
  const base = createFlintPalette(definition.id, definition.name, definition.mode, definition.colors);
  const isDark = definition.mode === 'dark';

  return {
    ...base,
    description: definition.description,
    author: 'Flint',
    version: '1.0.0',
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
            xs: 'inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 1px 2px rgba(0, 0, 0, 0.44)',
            sm: 'inset 0 1px 0 rgba(255, 255, 255, 0.09), 0 4px 12px -4px rgba(0, 0, 0, 0.48)',
            base: 'inset 0 1px 0 rgba(255, 255, 255, 0.1), 0 12px 28px -8px rgba(0, 0, 0, 0.56)',
            lg: 'inset 0 1px 0 rgba(255, 255, 255, 0.11), 0 18px 40px -12px rgba(0, 0, 0, 0.64)',
            xl: 'inset 0 1px 0 rgba(255, 255, 255, 0.12), 0 28px 56px -14px rgba(0, 0, 0, 0.74)',
          }
        : {
            xs: 'inset 0 1px 0 rgba(255, 255, 255, 0.88), 0 1px 2px rgba(15, 23, 42, 0.05)',
            sm: 'inset 0 1px 0 rgba(255, 255, 255, 0.92), 0 4px 12px -4px rgba(15, 23, 42, 0.08)',
            base: 'inset 0 1px 0 rgba(255, 255, 255, 0.94), 0 10px 26px -8px rgba(15, 23, 42, 0.12)',
            lg: 'inset 0 1px 0 rgba(255, 255, 255, 0.96), 0 16px 36px -10px rgba(15, 23, 42, 0.15)',
            xl: 'inset 0 1px 0 rgba(255, 255, 255, 0.98), 0 24px 48px -12px rgba(15, 23, 42, 0.18)',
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
