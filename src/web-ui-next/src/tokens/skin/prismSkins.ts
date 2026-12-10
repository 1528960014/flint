import type { FlintSkin, SkinColors } from './skinRoles';

// Palette source: src/web-ui/src/infrastructure/appearance/builtins/prismPalettes.ts.
// Only its data crosses this boundary, not its registry or effects. Cool and warm twins
// provide the opposite-mode variant, as Paper/Obsidian do for each other.
// Text/accent inks are calibrated on the selected row and lightly tinted
// workbench surfaces as well as the plain canvas (materials.test.ts).
const obsidian: SkinColors = {
  canvas: '#0e0e11',
  sidebar: '#09090b',
  surface: '#151519',
  surfaceElevated: '#1c1c22',
  text: '#f2f2f5',
  textMuted: '#9d9dab',
  border: '#26262f',
  borderStrong: '#444454',
  accent: '#78a1e5',
  // The published white on cobalt is below 4.5:1. Use the palette's own dark ink.
  accentForeground: '#0e0e11',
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
};

const warm: SkinColors = {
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
};

const crystal: SkinColors = {
  canvas: '#f4f7fb',
  sidebar: '#e8eef6',
  surface: '#ffffff',
  surfaceElevated: '#ffffff',
  text: '#0f172a',
  textMuted: '#52627a',
  border: '#d4deeb',
  borderStrong: '#8c9db4',
  accent: '#2057d3',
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
};

const alabaster: SkinColors = {
  canvas: '#f6f4ee',
  sidebar: '#ebe6dc',
  surface: '#fcfbf7',
  surfaceElevated: '#ffffff',
  text: '#1d1b18',
  textMuted: '#5e584e',
  border: '#dad3c6',
  borderStrong: '#918879',
  accent: '#91491c',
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
};

export const PRISM_SKINS = {
  'flint-prism-obsidian': {
    schema: 'flint.skin', version: 1, name: 'Prism Obsidian', appearance: 'dark',
    colors: obsidian, variants: { light: crystal },
  },
  'flint-prism-warm': {
    schema: 'flint.skin', version: 1, name: 'Prism Warm', appearance: 'dark',
    colors: warm, variants: { light: alabaster },
  },
  'flint-prism-crystal': {
    schema: 'flint.skin', version: 1, name: 'Prism Crystal', appearance: 'light',
    colors: crystal, variants: { dark: obsidian },
  },
  'flint-prism-alabaster': {
    schema: 'flint.skin', version: 1, name: 'Prism Alabaster', appearance: 'light',
    colors: alabaster, variants: { dark: warm },
  },
} satisfies Record<string, FlintSkin>;
