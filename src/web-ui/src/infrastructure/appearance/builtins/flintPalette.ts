import { openBitFunDarkPalette } from './dark';
import { openBitFunLightPalette } from './light';
import { flintColors } from './flintColors';
import type { AppearancePalette } from './AppearancePalette';
import type { SkinColors } from '../flint/skinTypes';
import type { AppearanceMode } from '../types';

export const FLINT_PAPER_ID = 'flint-paper';
export const FLINT_OBSIDIAN_ID = 'flint-obsidian';

// Inputs are resolved sRGB hex colors. Premultiplied interpolation matches CSS color-mix.
function channels(hex: string): number[] {
  const raw = hex.slice(1);
  const full = raw.length <= 4 ? raw.replace(/./g, digit => digit + digit) : raw;
  return (full.length === 6 ? `${full}ff` : full).match(/../g)!.map(pair => parseInt(pair, 16));
}

export function blendColor(first: string, second: string, weight: number): string {
  const a = channels(first);
  const b = channels(second);
  const wa = a[3] * weight;
  const wb = b[3] * (1 - weight);
  const alpha = wa + wb;
  const result = a.slice(0, 3).map((channel, index) => alpha ? (channel * wa + b[index] * wb) / alpha : 0);
  if (Math.round(alpha) !== 255) result.push(alpha);
  return `#${result.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`;
}

function opaqueOver(color: string, background: string): string {
  const [r, g, b, a] = channels(color);
  const base = channels(background);
  return `#${[r, g, b].map((channel, i) => Math.round((channel * a + base[i] * (255 - a)) / 255).toString(16).padStart(2, '0')).join('')}`;
}

export function createFlintPalette(id: string, name: string, mode: AppearanceMode, skin: SkinColors): AppearancePalette {
  const inherited = mode === 'dark' ? openBitFunDarkPalette : openBitFunLightPalette;
  const neutral = (amount: number) => blendColor(skin.text, skin.surface, amount);
  const tint = (amount: number) => blendColor(skin.accent, skin.surface, amount);
  // Move away from the action foreground so hover/active do not erode contrast.
  const pole = flintColors[mode].text;
  const highlight = (amount: number) => blendColor(pole, skin.accent, amount);
  const status = (color: string, amount: number) => blendColor(color, skin.surface, amount);
  const primary = (background: string) => ({ background, color: skin.accentForeground, border: 'transparent', shadow: 'none' });
  const editorBackground = opaqueOver(skin.codeBackground, opaqueOver(skin.canvas, flintColors[mode].canvas));
  const terminalBackground = opaqueOver(skin.terminalBackground, opaqueOver(skin.canvas, flintColors[mode].canvas));

  return {
    ...inherited,
    id, name, type: mode, description: undefined, author: undefined, version: '1.0.0',
    colors: {
      background: {
        primary: skin.canvas, secondary: skin.surface, tertiary: skin.surface,
        elevated: skin.surfaceElevated, chrome: skin.sidebar, workbench: skin.canvas, scene: skin.messageSurface,
      },
      text: { primary: skin.text, secondary: blendColor(skin.text, skin.textMuted, 0.45), muted: skin.textMuted, disabled: neutral(0.43) },
      accent: { 50: tint(0.06), 100: tint(0.1), 200: tint(0.17), 300: tint(0.25), 400: tint(0.48), 500: skin.accent, 600: highlight(0.10), 700: highlight(0.19) },
      purple: inherited.colors.purple,
      border: { subtle: skin.border, base: skin.border, medium: blendColor(skin.borderStrong, skin.border, 0.55), strong: skin.borderStrong, prominent: skin.borderStrong },
      element: { subtle: neutral(0.04), soft: neutral(0.07), base: neutral(0.1), medium: neutral(0.14), strong: neutral(0.19) },
      semantic: {
        success: skin.success, successBg: status(skin.success, 0.10), successBorder: status(skin.success, 0.30),
        warning: skin.warning, warningBg: status(skin.warning, 0.10), warningBorder: status(skin.warning, 0.30),
        error: skin.danger, errorBg: status(skin.danger, 0.10), errorBorder: status(skin.danger, 0.30),
        info: skin.info, infoBg: status(skin.info, 0.10), infoBorder: status(skin.info, 0.30),
      },
      git: inherited.colors.git,
      scrollbar: { thumb: skin.borderStrong, thumbHover: skin.textMuted },
    },
    components: {
      button: {
        primary: { default: primary(skin.accent), hover: primary(highlight(0.10)), active: primary(highlight(0.19)) },
        ghost: { default: { color: skin.textMuted }, hover: { ...primary(neutral(0.07)), color: skin.text } },
      },
      configPage: { section: { background: skin.surface, border: skin.border, borderWidth: '1px', shadow: 'none' }, divider: skin.border, rowHover: neutral(0.07) },
    },
    effects: {
      ...inherited.effects,
      radius: { ...inherited.effects.radius, sm: '6px', base: '8px', lg: '8px' },
      shadow: { xs: 'none', sm: 'none', base: 'none', lg: '0 4px 12px rgb(0 0 0 / 14%)', xl: '0 6px 18px rgb(0 0 0 / 19%)' },
    },
    monaco: {
      base: mode === 'dark' ? 'vs-dark' : 'vs', inherit: true, rules: inherited.monaco?.rules ?? [],
      colors: { background: editorBackground, foreground: skin.text, lineHighlight: neutral(0.07), selection: skin.selection, cursor: skin.accent, 'editorWidget.border': skin.codeBorder },
    },
    flint: { ...skin, terminalBackground },
  };
}
