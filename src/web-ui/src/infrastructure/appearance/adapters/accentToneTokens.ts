import type { PrismAccentTone } from '../preferences/appearancePreferencesStore';
import type { AppearanceMode } from '../types';

export const ACCENT_TONE_TOKEN_NAMES = Object.freeze([
  '--openbitfun-color-accent-default',
  '--openbitfun-color-accent-hover',
  '--openbitfun-color-focus-ring',
  '--openbitfun-color-field-border-focus',
  '--openbitfun-color-field-border-active',
  '--openbitfun-color-action-primary-background',
  '--openbitfun-color-action-primary-hover',
  '--openbitfun-color-action-primary-pressed',
  '--openbitfun-color-action-primary-content',
  '--openbitfun-color-action-secondary-content',
  '--openbitfun-color-link-default',
  '--openbitfun-color-link-hover',
  '--openbitfun-component-button-primary-background',
  '--openbitfun-component-button-primary-background-hover',
  '--openbitfun-component-button-primary-background-pressed',
  '--openbitfun-component-button-text-content',
  '--openbitfun-component-button-text-content-hover',
] as const);

type ConcreteAccentTone = Exclude<PrismAccentTone, 'follow'>;

interface TonePalette {
  accent: string;
  hover: string;
  pressed: string;
  focus: string;
  fg: string | 'surface-raised';
  text: string;
  textHover: string | 'content-on-dark';
  secondaryContent: string;
}

const TONE_PALETTES: Readonly<Record<AppearanceMode, Readonly<Record<ConcreteAccentTone, TonePalette>>>> = {
  dark: {
    cobalt: {
      accent: '#5e92f3',
      hover: '#7ba9f8',
      pressed: '#92b9fb',
      focus: '#5e92f3',
      fg: '#070b14',
      text: '#7ea8f5',
      textHover: '#92b9fb',
      secondaryContent: '#7ea8f5',
    },
    iris: {
      accent: '#a884f8',
      hover: '#b99afa',
      pressed: '#cab1fc',
      focus: '#a884f8',
      fg: '#120a24',
      text: '#b697fa',
      textHover: '#cab1fc',
      secondaryContent: '#b697fa',
    },
    amber: {
      accent: '#e08e45',
      hover: '#ec9f55',
      pressed: '#f4b06b',
      focus: '#e08e45',
      fg: '#1a1007',
      text: '#e59b57',
      textHover: '#f4b06b',
      secondaryContent: '#e59b57',
    },
    mono: {
      accent: '#dfe3ea',
      hover: '#eef1f6',
      pressed: '#ffffff',
      focus: '#c2c9d6',
      fg: '#0b0d12',
      text: '#dfe3ea',
      textHover: 'content-on-dark',
      secondaryContent: '#dfe3ea',
    },
  },
  light: {
    cobalt: {
      accent: '#1e50c6',
      hover: '#1740a8',
      pressed: '#12338c',
      focus: '#1e50c6',
      fg: 'surface-raised',
      text: '#1e50c6',
      textHover: '#1740a8',
      secondaryContent: '#1740a8',
    },
    iris: {
      accent: '#6535c9',
      hover: '#5328ad',
      pressed: '#421e91',
      focus: '#6535c9',
      fg: 'surface-raised',
      text: '#6535c9',
      textHover: '#5328ad',
      secondaryContent: '#5328ad',
    },
    amber: {
      accent: '#ab4616',
      hover: '#913910',
      pressed: '#782d0b',
      focus: '#ab4616',
      fg: 'surface-raised',
      text: '#913910',
      textHover: '#782d0b',
      secondaryContent: '#913910',
    },
    mono: {
      accent: '#1d2432',
      hover: '#121722',
      pressed: '#0a0d14',
      focus: '#3d485c',
      fg: 'surface-raised',
      text: '#1d2432',
      textHover: '#0a0d14',
      secondaryContent: '#121722',
    },
  },
};

/**
 * 将用户选择的强调色（`cobalt`/`iris`/`amber`/`mono`）投影为具体 token 值，
 * 避免根元素内联变量盖住样式表规则导致切换强调色失效。
 */
export function resolveAccentToneTokens(
  tone: PrismAccentTone,
  mode: AppearanceMode,
  baseTokens: Readonly<Partial<Record<string, string>>>,
): Partial<Record<typeof ACCENT_TONE_TOKEN_NAMES[number], string>> {
  if (tone === 'follow') return {};
  const palette = TONE_PALETTES[mode][tone];
  const fg = palette.fg === 'surface-raised'
    ? baseTokens['--openbitfun-color-surface-raised'] ?? '#ffffff'
    : palette.fg;
  const textHover = palette.textHover === 'content-on-dark'
    ? baseTokens['--openbitfun-color-content-on-dark'] ?? '#ffffff'
    : palette.textHover;
  const pressed = tone === 'mono' && mode === 'dark'
    ? baseTokens['--openbitfun-color-content-on-dark'] ?? palette.pressed
    : palette.pressed;
  return {
    '--openbitfun-color-accent-default': palette.accent,
    '--openbitfun-color-accent-hover': palette.hover,
    '--openbitfun-color-focus-ring': palette.focus,
    '--openbitfun-color-field-border-focus': palette.focus,
    '--openbitfun-color-field-border-active': palette.focus,
    '--openbitfun-color-action-primary-background': palette.accent,
    '--openbitfun-color-action-primary-hover': palette.hover,
    '--openbitfun-color-action-primary-pressed': pressed,
    '--openbitfun-color-action-primary-content': fg,
    '--openbitfun-color-action-secondary-content': palette.secondaryContent,
    '--openbitfun-color-link-default': palette.text,
    '--openbitfun-color-link-hover': textHover,
    '--openbitfun-component-button-primary-background': palette.accent,
    '--openbitfun-component-button-primary-background-hover': palette.hover,
    '--openbitfun-component-button-primary-background-pressed': pressed,
    '--openbitfun-component-button-text-content': palette.text,
    '--openbitfun-component-button-text-content-hover': textHover,
  };
}
