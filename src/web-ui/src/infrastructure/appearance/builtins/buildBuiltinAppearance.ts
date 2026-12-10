import { themeCssVariables, themes, type ThemeTokenName } from '@openbitfun/theme-openbitfun';

import type { AppearancePalette } from './AppearancePalette';
import { withLegacyButtonTokens } from './buttonThemeCompatibility';
import { blendColor } from './flintPalette';
import { tunePresetReadingTokens } from './presetReadingContrast';
import { createSubagentAvatarTokens } from './subagentAvatarTokens';
import type {
  AppearanceColorValue,
  AppearanceDurationValue,
  AppearanceLengthValue,
  AppearanceNumberValue,
  AppearancePackage,
  AppearanceThemeTokenName,
} from '../types';
import {
  WIDGET_APPEARANCE_VARIABLE_NAMES,
  type WidgetAppearanceVariableName,
} from '../adapters/widgetAppearanceVariables';

const OVERLAY_WHITE_04 = 'rgba(255, 255, 255, 0.04)';

// Unified WCAG AA+ syntax palettes shared across Markdown code fences,
// CodePreview, WindowedCodeContent, and InlineDiffPreview in Flint themes.
const PRISM_LIGHT_SYNTAX = {
  foreground: '#1f1e1c',
  comment: '#535b64',
  keyword: '#b91c1c',
  string: '#0451a5',
  function: '#6d28d9',
  number: '#0550ae',
  tag: '#116329',
  punctuation: '#535b64',
  property: '#9a3412',
} as const;

const PRISM_DARK_SYNTAX = {
  foreground: '#e5e5e5',
  comment: '#82ac72',
  keyword: '#d896d4',
  string: '#e0a084',
  function: '#e5dc9b',
  number: '#b8d8a8',
  tag: '#6cb4ee',
  punctuation: '#c7c4be',
  property: '#6cb4ee',
} as const;

function color(value: string): AppearanceColorValue {
  const trimmed = value.trim();
  if (trimmed === 'transparent') return { kind: 'transparent' };
  if (/^#[0-9a-f]{3,8}$/i.test(trimmed)) return { kind: 'hex', value: trimmed };
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(trimmed);
  if (rgb) {
    return {
      kind: 'rgb',
      r: Number(rgb[1]),
      g: Number(rgb[2]),
      b: Number(rgb[3]),
      ...(rgb[4] === undefined ? {} : { a: Number(rgb[4]) }),
    };
  }
  const hsl = /^hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(trimmed);
  if (hsl) {
    return {
      kind: 'hsl',
      h: Number(hsl[1]),
      s: Number(hsl[2]),
      l: Number(hsl[3]),
      ...(hsl[4] === undefined ? {} : { a: Number(hsl[4]) }),
    };
  }
  throw new Error(`Appearance palette color is invalid: ${value}`);
}

function length(value: string): AppearanceLengthValue {
  const trimmed = value.trim();
  if (trimmed === '0') return { kind: 'zero' };
  const match = /^(-?[\d.]+)(px|rem|%)$/.exec(trimmed);
  if (!match) throw new Error(`Appearance palette length is invalid: ${value}`);
  const unit = match[2] === '%' ? 'percent' : match[2];
  return { kind: unit, value: Number(match[1]) } as AppearanceLengthValue;
}

function duration(value: string): AppearanceDurationValue {
  const trimmed = value.trim();
  const match = /^([\d.]+)(ms|s)$/.exec(trimmed);
  if (!match) throw new Error(`Appearance palette duration is invalid: ${value}`);
  return { kind: 'ms', value: Number(match[1]) * (match[2] === 's' ? 1000 : 1) };
}

function number(value: number): AppearanceNumberValue {
  return { kind: 'number', value };
}

type ThemeValue = string | number | boolean;

function themeValuesToCssTokens(
  values: Readonly<Record<ThemeTokenName, ThemeValue>>,
  palette: AppearancePalette,
): Record<AppearanceThemeTokenName, string> {
  const tokens = Object.fromEntries(
    (Object.entries(values) as [ThemeTokenName, ThemeValue][])
      .map(([name, value]) => [themeCssVariables[name], String(value)]),
  ) as Record<AppearanceThemeTokenName, string>;
  if (palette.id === 'openbitfun-light' || palette.id === 'openbitfun-dark') {
    if (palette.id === 'openbitfun-light') {
      // Neutral action labels are primary text in the public theme. The generic
      // palette's secondary text projection used to make product menus too faint.
      tokens['--openbitfun-color-action-neutral-content'] = String(themes.light['color.action.neutral.content']);
      tokens['--openbitfun-color-scrollbar-thumb'] = String(themes.light['color.scrollbar.thumb']);
      tokens['--openbitfun-color-number-badge-background'] = String(themes.light['color.numberBadge.background']);
      tokens['--openbitfun-color-key-hint-content'] = String(themes.light['color.keyHint.content']);
      tokens['--openbitfun-color-action-card-background'] = String(themes.light['color.actionCard.background']);
      tokens['--openbitfun-color-content-caption'] = String(themes.light['color.content.caption']);
      // Default light fields use the published neutral states in both root and
      // chrome. Branded palettes and imported overrides retain their own colors.
      for (const name of Object.keys(themes.light) as ThemeTokenName[]) {
        if (name.startsWith('color.field.') || name.startsWith('color.composer.')) {
          tokens[themeCssVariables[name] as AppearanceThemeTokenName] = String(themes.light[name]);
        }
      }
    }
    return tokens;
  }
  // Branded presets retain their existing action palette; the default product
  // themes consume the component colors published by the design system.
  const legacyTokens = Object.fromEntries(
    Object.entries(tokens).filter(([name]) => !name.startsWith('--openbitfun-component-button-')),
  );
  for (const [name, value] of Object.entries(withLegacyButtonTokens(legacyTokens))) {
    if (value !== undefined) tokens[name as AppearanceThemeTokenName] = value;
  }
  return tokens;
}

function createThemeTokenValues(palette: AppearancePalette): Record<ThemeTokenName, ThemeValue> {
  const { colors, effects } = palette;
  const purple = colors.purple ?? {
    100: colors.element.subtle,
    200: colors.element.soft,
    500: colors.accent[500],
    600: colors.accent[600],
  };
  const scrollbar = colors.scrollbar ?? {
    thumb: palette.type === 'dark' ? 'rgba(255, 255, 255, 0.2)' : 'rgba(0, 0, 0, 0.2)',
    thumbHover: palette.type === 'dark' ? 'rgba(255, 255, 255, 0.3)' : 'rgba(0, 0, 0, 0.3)',
  };
  const button = palette.components?.button;
  const values: Record<ThemeTokenName, ThemeValue> = { ...themes[palette.type] };

  Object.assign(values, {
    'color.surface.canvas': colors.background.primary,
    'color.surface.panel': colors.background.secondary,
    'color.surface.raised': colors.background.elevated,
    'color.surface.scene': colors.background.scene,
    'color.surface.workbench': colors.background.workbench,
    'color.surface.tertiary': colors.background.tertiary,
    'color.surface.chrome': colors.background.chrome
      ?? colors.chrome?.background.chrome
      ?? colors.chrome?.background.primary
      ?? colors.background.primary,
    'color.surface.subtle': colors.element.subtle,
    'color.scrollbar.thumb': scrollbar.thumb,
    'color.scrollbar.thumbHover': scrollbar.thumbHover,
    'color.content.primary': colors.text.primary,
    'color.content.caption': colors.text.muted,
    'color.keyHint.content': colors.text.muted,
    'color.numberBadge.background': colors.element.base,
    'color.content.secondary': colors.text.secondary,
    'color.content.muted': colors.text.muted,
    'color.content.disabled': colors.text.disabled,
    'color.accent.default': colors.accent[500],
    'color.accent.hover': colors.accent[600],
    'color.accent.secondary': purple[500],
    'color.accent.secondaryHover': purple[600],
    'color.border.subtle': colors.border.subtle,
    'color.border.default': colors.border.base,
    'color.border.strong': colors.border.strong,
    'color.action.neutral.border': colors.border.base,
    'color.action.neutral.content': colors.text.secondary,
    'color.action.neutral.contentDisabled': colors.text.disabled,
    'color.action.neutral.fillBorder': colors.element.base,
    'color.actionCard.background': colors.element.base,
    'color.action.neutral.surface': colors.element.base,
    'color.action.neutral.surfaceHover': colors.element.medium,
    'color.action.neutral.surfacePressed': colors.element.strong,
    'color.action.primary.background': button?.primary.default.background ?? colors.accent[500],
    'color.action.primary.hover': button?.primary.hover.background ?? colors.accent[600],
    'color.action.primary.pressed': button?.primary.active.background ?? colors.accent[700],
    'color.action.primary.content': button?.primary.default.color ?? values['color.content.inverse'],
    'color.action.secondary.background': colors.accent[100],
    'color.action.secondary.hover': colors.accent[200],
    'color.action.secondary.pressed': colors.accent[300],
    'color.action.secondary.content': colors.accent[600],
    'color.action.quiet.hover': colors.element.soft,
    'color.action.quiet.pressed': colors.element.base,
    'color.action.quiet.content': colors.text.secondary,
    'color.selection.surface': colors.element.medium,
    'color.field.groupBackground': colors.background.tertiary,
    'color.field.background': colors.background.secondary,
    'color.field.backgroundHover': colors.element.subtle,
    'color.composer.border': colors.border.base,
    'color.composer.contextBackground': colors.element.subtle,
    'color.field.border': colors.border.base,
    'color.field.borderHover': colors.border.medium,
    'color.field.borderFocus': colors.accent[500],
    'color.field.borderActive': colors.accent[500],
    'color.field.placeholder': colors.text.muted,
    'color.focus.ring': colors.accent[500],
    'color.status.info.content': colors.semantic.info,
    'color.status.info.surface': colors.semantic.infoBg,
    'color.status.info.border': colors.semantic.infoBorder,
    'color.status.success.content': colors.semantic.success,
    'color.status.success.surface': colors.semantic.successBg,
    'color.status.success.border': colors.semantic.successBorder,
    'color.status.warning.content': colors.semantic.warning,
    'color.status.warning.surface': colors.semantic.warningBg,
    'color.status.warning.border': colors.semantic.warningBorder,
    'color.status.danger.content': colors.semantic.error,
    'color.status.danger.surface': colors.semantic.errorBg,
    'color.status.danger.border': colors.semantic.errorBorder,
    'shadow.xs': effects.shadow.xs,
    'shadow.sm': effects.shadow.sm,
    'shadow.base': effects.shadow.base,
    'shadow.lg': effects.shadow.lg,
    'shadow.xl': effects.shadow.xl,
    'shadow.raised': effects.shadow.sm,
    'effect.blur.subtle': effects.blur.subtle,
    'effect.blur.base': effects.blur.base,
    'opacity.disabled': effects.opacity.disabled,
    'opacity.hover': effects.opacity.hover,
    'opacity.focus': effects.opacity.focus,
    'opacity.muted': effects.opacity.hover,
  } satisfies Partial<Record<ThemeTokenName, ThemeValue>>);

  return values;
}

function createChromeThemeTokens(
  palette: AppearancePalette,
): Record<AppearanceThemeTokenName, string> | undefined {
  const chrome = palette.colors.chrome;
  if (!chrome) return undefined;
  const values = createThemeTokenValues(palette);
  const statusTheme = themes[chrome.type ?? palette.type];
  for (const name of Object.keys(statusTheme) as ThemeTokenName[]) {
    if (name.startsWith('color.status.')) values[name] = statusTheme[name];
  }
  const scrollbar = chrome.scrollbar ?? palette.colors.scrollbar ?? {
    thumb: palette.type === 'dark' ? 'rgba(255, 255, 255, 0.2)' : 'rgba(0, 0, 0, 0.2)',
    thumbHover: palette.type === 'dark' ? 'rgba(255, 255, 255, 0.3)' : 'rgba(0, 0, 0, 0.3)',
  };

  Object.assign(values, {
    'color.surface.canvas': chrome.background.primary,
    'color.surface.panel': chrome.background.secondary,
    'color.surface.raised': chrome.background.elevated,
    'color.surface.scene': chrome.background.scene,
    'color.surface.workbench': chrome.background.workbench,
    'color.surface.tertiary': chrome.background.tertiary,
    'color.surface.chrome': chrome.background.chrome ?? chrome.background.primary,
    'color.surface.subtle': chrome.element.subtle,
    'color.content.primary': chrome.text.primary,
    'color.content.caption': chrome.text.muted,
    'color.keyHint.content': chrome.text.muted,
    'color.numberBadge.background': chrome.element.base,
    'color.content.secondary': chrome.text.secondary,
    'color.content.muted': chrome.text.muted,
    'color.content.disabled': chrome.text.disabled,
    'color.accent.default': chrome.accent[500],
    'color.accent.hover': chrome.accent[600],
    'color.border.subtle': chrome.border.subtle,
    'color.border.default': chrome.border.base,
    'color.border.strong': chrome.border.strong,
    'color.action.neutral.border': chrome.border.base,
    'color.action.neutral.content': chrome.text.secondary,
    'color.action.neutral.contentDisabled': chrome.text.disabled,
    'color.action.neutral.fillBorder': chrome.element.base,
    'color.actionCard.background': chrome.element.base,
    'color.action.neutral.surface': chrome.element.base,
    'color.action.neutral.surfaceHover': chrome.element.medium,
    'color.action.neutral.surfacePressed': chrome.element.strong,
    'color.action.secondary.background': chrome.accent[100],
    'color.action.secondary.hover': chrome.accent[200],
    'color.action.secondary.pressed': chrome.accent[300],
    'color.action.secondary.content': chrome.accent[600],
    'color.action.quiet.hover': chrome.element.soft,
    'color.action.quiet.pressed': chrome.element.base,
    'color.action.quiet.content': chrome.text.secondary,
    'color.selection.surface': chrome.element.medium,
    'color.field.groupBackground': chrome.background.tertiary,
    'color.field.background': chrome.background.secondary,
    'color.field.backgroundHover': chrome.element.subtle,
    'color.composer.border': chrome.border.base,
    'color.composer.contextBackground': chrome.element.subtle,
    'color.field.border': chrome.border.base,
    'color.field.borderHover': chrome.border.medium,
    'color.field.borderFocus': chrome.accent[500],
    'color.field.borderActive': chrome.accent[500],
    'color.field.placeholder': chrome.text.muted,
    'color.focus.ring': chrome.accent[500],
    'color.scrollbar.thumb': scrollbar.thumb,
    'color.scrollbar.thumbHover': scrollbar.thumbHover,
  } satisfies Partial<Record<ThemeTokenName, ThemeValue>>);

  return themeValuesToCssTokens(values, palette);
}

function createAppearanceOwnedTokens(
  palette: AppearancePalette,
): Record<AppearanceThemeTokenName, string> {
  const { colors } = palette;
  const flint = palette.flint;
  const purple = colors.purple ?? {
    100: colors.element.subtle,
    200: colors.element.soft,
    500: colors.accent[500],
    600: colors.accent[600],
  };
  const configPage = palette.components?.configPage;
  // On the default dark palette, the quiet hover tint composites over the
  // tertiary section surface to almost exactly the surrounding scene color.
  // Use the stronger neutral layer for dark settings rows so hover feedback
  // remains visually contained by the section instead of appearing as a gap.
  const configPageRowHover = configPage?.rowHover
    ?? (palette.type === 'dark' ? colors.element.base : colors.element.soft);
  const syntax = palette.type === 'light' ? PRISM_LIGHT_SYNTAX : PRISM_DARK_SYNTAX;
  return {
    ...themeValuesToCssTokens(createThemeTokenValues(palette), palette),
    ...(flint ? {
      '--openbitfun-component-conversation-user-surface': flint.userMessageSurface,
      '--openbitfun-component-markdown-code-background': flint.codeBackground,
      '--openbitfun-component-markdown-code-border': flint.codeBorder,
      '--openbitfun-color-accent-border-subtle': colors.accent[400],
      '--openbitfun-color-selection-surface': flint.selection,
      '--openbitfun-color-status-success-emphasis': flint.success,
      '--openbitfun-color-status-warning-emphasis': flint.warning,
      '--openbitfun-color-status-danger-emphasis': flint.danger,
      '--openbitfun-color-status-info-emphasis': flint.info,
      '--openbitfun-color-code-diff-foreground': flint.text,
      '--openbitfun-color-code-diff-syntax-comment': syntax.comment,
      '--openbitfun-color-code-diff-syntax-punctuation': syntax.punctuation,
      '--openbitfun-color-code-diff-syntax-keyword': syntax.keyword,
      '--openbitfun-color-code-diff-syntax-declaration': palette.type === 'light' ? syntax.function : syntax.tag,
      '--openbitfun-color-code-diff-syntax-function': syntax.function,
      '--openbitfun-color-code-diff-syntax-string': syntax.string,
      '--openbitfun-color-code-diff-syntax-number': syntax.number,
      '--openbitfun-color-code-diff-syntax-property': syntax.property,
      '--openbitfun-color-code-diff-syntax-variable': syntax.property,
      '--openbitfun-color-code-diff-syntax-operator': palette.type === 'light' ? syntax.number : syntax.punctuation,
    } : {}),
    ...createSubagentAvatarTokens(palette),
    '--openbitfun-component-config-page-section-background': configPage?.section.background ?? colors.background.tertiary,
    '--openbitfun-component-config-page-section-border': configPage?.section.border ?? colors.border.subtle,
    '--openbitfun-component-config-page-section-border-width': configPage?.section.borderWidth ?? '1px',
    '--openbitfun-component-config-page-section-shadow': configPage?.section.shadow
      ?? `inset 0 1px 0 ${OVERLAY_WHITE_04}`,
    '--openbitfun-component-config-page-divider': configPage?.divider ?? colors.border.subtle,
    '--openbitfun-component-config-page-row-hover-background': configPageRowHover,
    '--openbitfun-component-scene-viewport-border-width': palette.layout?.sceneViewportBorder === false ? '0' : '1px',
    '--openbitfun-component-badge-padding-block': '2px',
    // Annotation selections retain the UIKit cyan across named product themes.
    '--openbitfun-component-conversation-excerpt-accent': String(themes.light['color.accent.default']),
    // Update glass retains its cyan companion when a dark theme's accent becomes blue.
    '--openbitfun-component-update-material-cyan': String(themes.light['color.accent.default']),
    // Token series stay chromatic even when a product theme uses neutral accents.
    '--openbitfun-component-session-usage-input': String(themes[palette.type]['color.status.info.emphasis']),
    '--openbitfun-component-session-usage-output': String(themes[palette.type]['color.accent.secondary']),
    '--openbitfun-domain-context-compression': purple[500],
    '--openbitfun-domain-generative-ui': '#06b6d4',
    '--openbitfun-domain-mini-app': purple[500],
    '--openbitfun-domain-mermaid-diagram': colors.semantic.success,
    '--openbitfun-domain-tool-search': colors.accent[600],
    '--openbitfun-domain-tool-web-search': '#06b6d4',
    '--openbitfun-domain-tool-git': colors.semantic.warning,
    '--openbitfun-domain-tool-terminal': '#14b8a6',
    '--openbitfun-domain-tool-mcp': purple[500],
    '--openbitfun-domain-tool-assistant-action': purple[500],
    '--openbitfun-domain-tool-review-summary': '#06b6d4',
    '--openbitfun-domain-capability-docs': colors.semantic.success,
    '--openbitfun-domain-capability-testing': colors.semantic.warning,
    '--openbitfun-domain-capability-creative': purple[500],
    '--openbitfun-domain-capability-ops': '#06b6d4',
    '--openbitfun-domain-progress-compacting': '#14b8a6',
    '--openbitfun-domain-template-memories': purple[500],
    '--openbitfun-domain-review-member-default': '#64748b',
    '--openbitfun-domain-review-worker': colors.accent[600],
    '--openbitfun-domain-review-judge': purple[500],
    '--openbitfun-domain-teal-action': '#14b8a6',
    '--openbitfun-domain-todo': '#14b8a6',
    '--openbitfun-domain-git-branch': colors.git.branch,
    '--openbitfun-domain-git-branch-background': colors.git.branchBg,
    '--openbitfun-domain-git-branch-background-hover': colors.element.medium,
    '--openbitfun-domain-git-changes': colors.git.changes,
    '--openbitfun-domain-git-added': colors.git.added,
    '--openbitfun-domain-git-deleted': colors.git.deleted,
    '--openbitfun-domain-git-staged': colors.git.staged,
    '--openbitfun-domain-git-lane-0': colors.accent[600],
    '--openbitfun-domain-git-lane-1': colors.semantic.success,
    '--openbitfun-domain-git-lane-2': colors.semantic.warning,
    '--openbitfun-domain-git-lane-3': purple[500],
    '--openbitfun-domain-git-lane-4': colors.semantic.error,
    '--openbitfun-domain-git-lane-5': '#06b6d4',
    '--openbitfun-domain-git-lane-6': '#14b8a6',
    '--openbitfun-domain-git-lane-7': '#64748b',
    '--openbitfun-domain-text-stroke-0': colors.semantic.warning,
    '--openbitfun-domain-text-stroke-1': colors.semantic.error,
    '--openbitfun-domain-text-stroke-2': colors.accent[600],
    '--openbitfun-domain-text-stroke-3': '#06b6d4',
    '--openbitfun-domain-text-stroke-4': purple[500],
    '--openbitfun-domain-inspector-active-border': colors.accent[600],
    '--openbitfun-domain-inspector-active-background': `color-mix(in srgb, ${colors.accent[600]} 15%, transparent)`,
    '--openbitfun-domain-inspector-active-border-subtle': `color-mix(in srgb, ${colors.accent[600]} 40%, transparent)`,
    '--openbitfun-domain-inspector-selected-border': colors.semantic.success,
    '--openbitfun-domain-inspector-selected-background': `color-mix(in srgb, ${colors.semantic.success} 18%, transparent)`,
    '--openbitfun-domain-inspector-browser-tooltip-background': 'rgba(10, 10, 10, 0.92)',
    '--openbitfun-domain-inspector-main-tooltip-background': 'rgba(15, 23, 42, 0.95)',
    '--openbitfun-domain-inspector-tooltip-text': '#e2e8f0',
    '--openbitfun-domain-inspector-tooltip-shadow': 'rgba(0, 0, 0, 0.5)',
    '--openbitfun-domain-language-blue': '#3178c6',
    '--openbitfun-domain-language-cyan': '#00add8',
    '--openbitfun-domain-language-yellow': '#f7df1e',
    '--openbitfun-domain-language-orange': '#e38c00',
    '--openbitfun-domain-language-red': colors.semantic.error,
    '--openbitfun-domain-language-green': colors.semantic.success,
    '--openbitfun-domain-language-purple': purple[500],
    '--openbitfun-domain-language-slate': '#64748b',
    '--openbitfun-domain-prism-light-foreground': PRISM_LIGHT_SYNTAX.foreground,
    '--openbitfun-domain-prism-light-comment': PRISM_LIGHT_SYNTAX.comment,
    '--openbitfun-domain-prism-light-keyword': PRISM_LIGHT_SYNTAX.keyword,
    '--openbitfun-domain-prism-light-string': PRISM_LIGHT_SYNTAX.string,
    '--openbitfun-domain-prism-light-function': PRISM_LIGHT_SYNTAX.function,
    '--openbitfun-domain-prism-light-number': PRISM_LIGHT_SYNTAX.number,
    '--openbitfun-domain-prism-light-tag': PRISM_LIGHT_SYNTAX.tag,
    '--openbitfun-domain-prism-light-punctuation': PRISM_LIGHT_SYNTAX.punctuation,
    '--openbitfun-domain-prism-light-property': PRISM_LIGHT_SYNTAX.property,
    '--openbitfun-domain-prism-dark-foreground': PRISM_DARK_SYNTAX.foreground,
    '--openbitfun-domain-prism-dark-comment': PRISM_DARK_SYNTAX.comment,
    '--openbitfun-domain-prism-dark-keyword': PRISM_DARK_SYNTAX.keyword,
    '--openbitfun-domain-prism-dark-string': PRISM_DARK_SYNTAX.string,
    '--openbitfun-domain-prism-dark-function': PRISM_DARK_SYNTAX.function,
    '--openbitfun-domain-prism-dark-number': PRISM_DARK_SYNTAX.number,
    '--openbitfun-domain-prism-dark-tag': PRISM_DARK_SYNTAX.tag,
    '--openbitfun-domain-prism-dark-punctuation': PRISM_DARK_SYNTAX.punctuation,
    '--openbitfun-domain-prism-dark-property': PRISM_DARK_SYNTAX.property,
  };
}

function createWidgetAppearanceVars(
  themeTokens: Readonly<Record<string, string>>,
): Record<WidgetAppearanceVariableName, string> {
  return Object.fromEntries(WIDGET_APPEARANCE_VARIABLE_NAMES.map(name => {
    const value = themeTokens[name];
    if (!value) throw new Error(`Builtin Appearance does not define Widget token ${name}`);
    return [name, value];
  })) as Record<WidgetAppearanceVariableName, string>;
}

export function buildBuiltinAppearance(palette: AppearancePalette, source: 'builtin' | 'imported' = 'builtin'): AppearancePackage {
  const themeTokens = createAppearanceOwnedTokens(palette);
  const chromeThemeTokens = createChromeThemeTokens(palette);
  if (source === 'builtin') {
    tunePresetReadingTokens(themeTokens, palette.type === 'dark', Boolean(chromeThemeTokens));
    if (chromeThemeTokens) {
      tunePresetReadingTokens(chromeThemeTokens, (palette.colors.chrome?.type ?? palette.type) === 'dark');
    }
  }
  const purple = palette.colors.purple ?? {
    100: palette.colors.element.subtle,
    200: palette.colors.element.soft,
    500: palette.colors.accent[500],
    600: palette.colors.accent[600],
  };
  const colors = {
    'bg-primary': color(palette.colors.background.primary),
    'bg-elevated': color(palette.colors.background.elevated),
    'text-primary': color(themeTokens['--openbitfun-color-content-primary']),
    'text-secondary': color(themeTokens['--openbitfun-color-content-secondary']),
    'text-muted': color(themeTokens['--openbitfun-color-content-muted']),
    'accent': color(palette.colors.accent[500]),
    'accent-active': color(palette.colors.accent[600]),
    'border-subtle': color(palette.colors.border.subtle),
    'border-base': color(palette.colors.border.base),
    'border-strong': color(themeTokens['--openbitfun-color-border-strong']),
    'element-subtle': color(palette.colors.element.subtle),
    'element-soft': color(palette.colors.element.soft),
    'element-base': color(palette.colors.element.base),
    'element-medium': color(palette.colors.element.medium),
    'error': color(palette.colors.semantic.error),
    'error-bg': color(palette.colors.semantic.errorBg),
    'error-border': color(palette.colors.semantic.errorBorder),
    'success': color(palette.colors.semantic.success),
    'success-bg': color(palette.colors.semantic.successBg),
    'purple': color(purple[500]),
    'purple-bg': color(purple[100]),
  };
  const monaco = palette.monaco;
  const flint = palette.flint;
  const xtermBackground = flint?.terminalBackground ?? palette.colors.background.scene;
  const xtermForeground = flint?.terminalForeground ?? palette.colors.text.primary;
  const xtermSelection = flint?.selection ?? (palette.type === 'dark' ? 'rgba(255, 255, 255, 0.3)' : 'rgba(173, 214, 255, 0.45)');
  const xtermInactiveSelection = flint ? blendColor(flint.selection, xtermBackground, 0.5)
    : palette.type === 'dark' ? 'rgba(255, 255, 255, 0.15)' : 'rgba(173, 214, 255, 0.25)';
  const xtermAnsi = palette.type === 'dark' ? {
    black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510', blue: '#2472c8',
    magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5', brightBlack: '#666666',
    brightRed: '#f14c4c', brightGreen: '#23d18b', brightYellow: '#f5f543', brightBlue: '#3b8eea',
    brightMagenta: '#d670d6', brightCyan: '#29b8db', brightWhite: '#e5e5e5',
  } : {
    black: '#000000', red: '#cd3131', green: '#107C10', yellow: '#949800', blue: '#0451a5',
    magenta: '#bc05bc', cyan: '#0598bc', white: '#555555', brightBlack: '#666666',
    brightRed: '#cd3131', brightGreen: '#14CE14', brightYellow: '#b5ba00', brightBlue: '#0451a5',
    brightMagenta: '#bc05bc', brightCyan: '#0598bc', brightWhite: '#a5a5a5',
  };
  const monacoColors: Record<string, string> = {
    'editor.background': monaco?.colors.background ?? palette.colors.background.scene,
    'editor.foreground': monaco?.colors.foreground ?? palette.colors.text.primary,
    'editorLineNumber.foreground': palette.colors.text.muted,
    'editorCursor.foreground': monaco?.colors.cursor ?? palette.colors.accent[500],
    'editor.selectionBackground': monaco?.colors.selection ?? palette.colors.accent[300],
    'editor.inactiveSelectionBackground': palette.colors.accent[200],
    'editor.selectionHighlightBackground': palette.colors.accent[200],
    'editor.selectionHighlightBorder': palette.colors.accent[400],
    'editor.wordHighlightBackground': palette.colors.accent[100],
    'editor.wordHighlightStrongBackground': palette.colors.accent[200],
    'editor.lineHighlightBackground': monaco?.colors.lineHighlight ?? palette.colors.background.secondary,
    focusBorder: '#00000000',
    contrastBorder: '#00000000',
    'diffEditor.insertedTextBorder': '#00000000',
    'diffEditor.removedTextBorder': '#00000000',
  };
  Object.entries(monaco?.colors ?? {}).forEach(([key, value]) => {
    if (!['background', 'foreground', 'lineHighlight', 'selection', 'cursor'].includes(key)) {
      monacoColors[key] = value;
    }
  });

  return {
    schema: 'openbitfun.appearance',
    schemaVersion: 2,
    id: palette.id,
    name: palette.name,
    version: /^\d+\.\d+\.\d+/.test(palette.version ?? '') ? palette.version! : '1.0.0',
    mode: palette.type,
    requiredCapabilities: ['renderers.v1'],
    globals: {
      colors,
      lengths: {
        'border-one': { kind: 'px', value: 1 },
        'radius-sm': length(palette.effects.radius.sm),
        'radius-base': length(palette.effects.radius.base),
        'radius-lg': length(palette.effects.radius.lg),
        'gap-1': length(palette.effects.spacing[1]),
        'gap-2': length(palette.effects.spacing[2]),
        'gap-3': length(palette.effects.spacing[3]),
        'gap-4': length(palette.effects.spacing[4]),
        'gap-6': length(palette.effects.spacing[6]),
      },
      numbers: {
        'opacity-disabled': number(palette.effects.opacity.disabled),
      },
      durations: {
        fast: duration(palette.motion.duration.fast),
        base: duration(palette.motion.duration.base),
      },
      easings: {
        standard: { kind: 'easing', value: 'standard' },
      },
    },
    renderers: {
      'theme-tokens': {
        version: 1,
        settings: {
          tokens: themeTokens,
          ...(chromeThemeTokens ? { scopes: { chrome: chromeThemeTokens } } : {}),
        },
      },
      monaco: {
        version: 1,
        settings: {
          id: `openbitfun-appearance-${palette.id.replace(/\./g, '-')}`,
          base: monaco?.base ?? (palette.type === 'dark' ? 'vs-dark' : 'vs'),
          inherit: monaco?.inherit ?? true,
          rules: monaco?.rules ?? [],
          colors: monacoColors,
        },
      },
      xterm: {
        version: 1,
        settings: {
          surfaces: {
            terminal: {
              background: xtermBackground,
              foreground: xtermForeground,
              cursor: xtermForeground,
              cursorAccent: palette.colors.background.secondary,
              selectionBackground: xtermSelection,
              selectionInactiveBackground: xtermInactiveSelection,
              ...xtermAnsi,
            },
            output: {
              background: xtermBackground,
              foreground: xtermForeground,
              cursor: 'transparent',
              cursorAccent: 'transparent',
              selectionBackground: xtermSelection,
              selectionInactiveBackground: xtermInactiveSelection,
              ...xtermAnsi,
            },
          },
        },
      },
      mermaid: {
        version: 1,
        settings: {
          mode: palette.type,
          palette: {
            nodeFill: palette.colors.element.base,
            nodeFillHover: palette.colors.element.medium,
            nodeText: palette.colors.text.primary,
            nodeStroke: palette.colors.border.strong,
            nodeStrokeHover: palette.colors.accent[500],
            clusterFill: palette.colors.background.secondary,
            clusterText: palette.colors.text.secondary,
            clusterStroke: palette.colors.border.base,
            edgeStroke: palette.colors.text.muted,
            edgeLabelBackground: palette.colors.background.elevated,
            edgeLabelText: palette.colors.text.secondary,
            noteFill: palette.colors.semantic.warningBg,
            noteText: palette.colors.text.primary,
            noteStroke: palette.colors.semantic.warning,
            activationFill: palette.colors.element.medium,
            activationStroke: palette.colors.border.strong,
            success: palette.colors.semantic.success,
            warning: palette.colors.semantic.warning,
            error: palette.colors.semantic.error,
            errorBackground: palette.colors.semantic.errorBg,
            info: palette.colors.accent[500],
            highlight: palette.colors.accent[500],
            pieColors: [
              palette.colors.accent[500], palette.colors.semantic.success, palette.colors.semantic.warning,
              palette.colors.semantic.error, purple[500], palette.colors.accent[400],
              palette.colors.accent[600], palette.colors.text.muted,
            ],
          },
        },
      },
      'generative-widget': {
        version: 1,
        settings: {
          id: `builtin.${palette.id}`,
          mode: palette.type,
          vars: createWidgetAppearanceVars(themeTokens),
        },
      },
    },
  };
}
