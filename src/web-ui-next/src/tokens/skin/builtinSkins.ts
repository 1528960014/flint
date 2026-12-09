import type { AppearanceMode, FlintSkin, SkinColors } from './skinRoles';

export const FLINT_OBSIDIAN_ID = 'flint-obsidian';
export const FLINT_PAPER_ID = 'flint-paper';

export const FLINT_OBSIDIAN_COLORS: Readonly<SkinColors> = {
  canvas: '#1e1d1b',
  sidebar: '#171614',
  surface: '#23221f',
  surfaceElevated: '#282724',
  text: '#eceae6',
  textMuted: '#aba69e',
  border: '#32302c',
  borderStrong: '#635e57',
  accent: '#e89b52',
  accentForeground: '#1e140a',
  messageSurface: '#1e1d1b',
  userMessageSurface: '#2f2c29',
  codeBackground: '#171614',
  codeBorder: '#32302c',
  terminalBackground: '#171614',
  terminalForeground: '#eceae6',
  selection: '#3b3228',
  success: '#73dc99',
  warning: '#ebb96a',
  danger: '#f28c86',
  info: '#8eb8fa',
};

export const FLINT_PAPER_COLORS: Readonly<SkinColors> = {
  canvas: '#f8f7f4',
  sidebar: '#efeee9',
  surface: '#f2f1ec',
  surfaceElevated: '#ffffff',
  text: '#1f1e1c',
  textMuted: '#57534c',
  border: '#dbd8d0',
  borderStrong: '#7c776e',
  accent: '#a34612',
  accentForeground: '#ffffff',
  messageSurface: '#f8f7f4',
  userMessageSurface: '#e9e7e1',
  codeBackground: '#f0eee8',
  codeBorder: '#dad6cd',
  terminalBackground: '#f8f7f4',
  terminalForeground: '#1f1e1c',
  selection: '#e5ddd1',
  success: '#1f6a3c',
  warning: '#7a4f12',
  danger: '#a8302c',
  info: '#235699',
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
  [FLINT_OBSIDIAN_ID]: FLINT_OBSIDIAN_SKIN,
  [FLINT_PAPER_ID]: FLINT_PAPER_SKIN,
};
