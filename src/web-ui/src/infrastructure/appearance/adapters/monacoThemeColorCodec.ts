import type {
  MonacoAppearanceSettings,
  MonacoAppearanceTokenRule,
} from '../types';

import { compositeOver, formatHex, parseColor, type RgbaColor } from '../srgb';

function parseRequiredColor(value: string, path: string, allowBareHex: boolean): RgbaColor {
  const parsed = parseColor(value, allowBareHex);
  if (!parsed) throw new Error(`${path} is not a supported color`);
  return parsed;
}

function projectOpaqueColor(
  color: RgbaColor,
  path: string,
  editorBackground: RgbaColor | null,
): string {
  if (color.alpha === 1) return formatHex(color, false);
  if (!editorBackground) {
    throw new Error(`${path} uses alpha but colors.editor.background is not an opaque color`);
  }
  return formatHex(compositeOver(color, editorBackground), false);
}

function projectTokenRule(
  rule: MonacoAppearanceTokenRule,
  index: number,
  editorBackground: RgbaColor | null,
): MonacoAppearanceTokenRule {
  const projectTokenColor = (value: string, field: 'foreground' | 'background'): string => {
    const parsed = parseRequiredColor(value, `rules.${index}.${field}`, true);
    return projectOpaqueColor(parsed, `rules.${index}.${field}`, editorBackground);
  };

  return {
    ...rule,
    ...(rule.foreground === undefined
      ? {}
      : { foreground: projectTokenColor(rule.foreground, 'foreground') }),
    ...(rule.background === undefined
      ? {}
      : { background: projectTokenColor(rule.background, 'background') }),
  };
}

export function isMonacoAppearanceColor(value: string, allowBareHex = false): boolean {
  return parseColor(value, allowBareHex) !== null;
}

export function validateMonacoAppearanceColorSemantics(
  settings: Readonly<MonacoAppearanceSettings>,
): string[] {
  const errors: string[] = [];
  const backgroundValue = settings.colors['editor.background'];
  const background = backgroundValue === undefined ? null : parseColor(backgroundValue, false);
  const opaqueBackground = background?.alpha === 1 ? background : null;
  if (background && background.alpha < 1) {
    errors.push('colors.editor.background must be opaque because Monaco also uses it as a token color');
  }

  const requireBackgroundForAlpha = (
    value: string | undefined,
    path: string,
    allowBareHex: boolean,
  ): void => {
    if (value === undefined) return;
    const parsed = parseColor(value, allowBareHex);
    if (parsed && parsed.alpha < 1 && !opaqueBackground) {
      errors.push(`${path} uses alpha and requires an opaque colors.editor.background`);
    }
  };
  requireBackgroundForAlpha(
    settings.colors['editor.foreground'],
    'colors.editor.foreground',
    false,
  );
  settings.rules.forEach((rule, index) => {
    requireBackgroundForAlpha(rule.foreground, `rules.${index}.foreground`, true);
    requireBackgroundForAlpha(rule.background, `rules.${index}.background`, true);
  });
  return errors;
}

/**
 * Converts OpenBitFun Appearance colors to the narrower formats accepted by Monaco.
 * Monaco workbench colors accept hex alpha, while token colors must be opaque.
 */
export function projectMonacoAppearanceSettings(
  settings: Readonly<MonacoAppearanceSettings>,
): MonacoAppearanceSettings {
  const configuredBackground = settings.colors['editor.background'];
  const editorBackground = configuredBackground === undefined
    ? null
    : parseRequiredColor(configuredBackground, 'colors.editor.background', false);
  if (editorBackground && editorBackground.alpha < 1) {
    throw new Error('colors.editor.background must be opaque because Monaco also uses it as a token color');
  }

  const colors = Object.fromEntries(Object.entries(settings.colors).map(([key, value]) => {
    const parsed = parseRequiredColor(value, `colors.${key}`, false);
    return [key, formatHex(parsed, true)];
  }));
  const configuredForeground = settings.colors['editor.foreground'];
  if (configuredForeground !== undefined) {
    const foreground = parseRequiredColor(configuredForeground, 'colors.editor.foreground', false);
    colors['editor.foreground'] = projectOpaqueColor(
      foreground,
      'colors.editor.foreground',
      editorBackground,
    );
  }

  return {
    ...settings,
    rules: settings.rules.map((rule, index) => projectTokenRule(rule, index, editorBackground)),
    colors,
  };
}
