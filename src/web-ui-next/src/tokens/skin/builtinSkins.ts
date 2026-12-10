import { PRISM_SKINS } from './prismSkins';
import type { AppearanceMode, FlintSkin, SkinColors } from './skinRoles';

export const FLINT_OBSIDIAN_ID = 'flint-obsidian';
export const FLINT_PAPER_ID = 'flint-paper';

export const FLINT_OBSIDIAN_COLORS: Readonly<SkinColors> = {
  canvas: '#181818',
  sidebar: '#141414',
  surface: '#1d1d1f',
  surfaceElevated: '#242426',
  text: '#ededed',
  textMuted: '#a0a0a7',
  border: '#ffffff12',
  borderStrong: '#ffffff2e',
  accent: '#a3b3eb',
  accentForeground: '#151928',
  messageSurface: '#181818',
  userMessageSurface: '#24252a',
  codeBackground: '#111111',
  codeBorder: '#ffffff12',
  terminalBackground: '#111111',
  terminalForeground: '#ededed',
  selection: '#2b2d36',
  success: '#8ac9a4',
  warning: '#dbb682',
  danger: '#ec9b9f',
  info: '#99bbe8',
};

export const FLINT_PAPER_COLORS: Readonly<SkinColors> = {
  canvas: '#ffffff',
  sidebar: '#f1f2f6',
  surface: '#f7f8fb',
  surfaceElevated: '#ffffff',
  text: '#18181b',
  textMuted: '#525866',
  border: '#0f172a12',
  borderStrong: '#0f172a2e',
  accent: '#394ba6',
  accentForeground: '#ffffff',
  messageSurface: '#ffffff',
  userMessageSurface: '#eff1f8',
  codeBackground: '#f6f7fa',
  codeBorder: '#0f172a12',
  terminalBackground: '#f8f9fc',
  terminalForeground: '#18181b',
  selection: '#e4e9f7',
  success: '#24603f',
  warning: '#795011',
  danger: '#a33143',
  info: '#26579d',
};

export const BUILTIN_SKIN_COLORS: Readonly<Record<AppearanceMode, Readonly<SkinColors>>> = {
  dark: FLINT_OBSIDIAN_COLORS,
  light: FLINT_PAPER_COLORS,
};

export const FLINT_OBSIDIAN_SKIN: FlintSkin = {
  schema: 'flint.skin',
  version: 1,
  name: 'Flint Obsidian',
  appearance: 'dark',
  colors: { ...FLINT_OBSIDIAN_COLORS },
  variants: {
    light: { ...FLINT_PAPER_COLORS },
  },
};

export const FLINT_PAPER_SKIN: FlintSkin = {
  schema: 'flint.skin',
  version: 1,
  name: 'Flint Paper',
  appearance: 'light',
  colors: { ...FLINT_PAPER_COLORS },
  variants: {
    dark: { ...FLINT_OBSIDIAN_COLORS },
  },
};

export const BUILTIN_SKINS: Readonly<Record<string, FlintSkin>> = {
  ...PRISM_SKINS,
  [FLINT_OBSIDIAN_ID]: FLINT_OBSIDIAN_SKIN,
  [FLINT_PAPER_ID]: FLINT_PAPER_SKIN,
};
