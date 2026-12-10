import Color from 'colorjs.io';
import { describe, expect, it } from 'vitest';
import { flintColors } from '../builtins/flintColors';
import { MAX_SKIN_BYTES, parseSkin, resolveSkinColors } from './flintSkin';
import { sanitizeSkinCss } from './skinCss';
import { resolveSkinMode, skinPackage } from './skinPackage';
import type { FlintSkin } from './skinTypes';

const sample: FlintSkin = {
  schema: 'flint.skin', version: 1, name: 'Community', appearance: 'dark', colors: { canvas: '#18222c' },
};

describe('Flint Skin v1', () => {
  it('preserves author syntax and resolves interoperable CSS colors for renderers', () => {
    const colors = { ...sample.colors, sidebar: 'rgb(20% 30% 40% / .5)', surface: 'hsl(140 30% 25%)',
      accent: 'oklch(0.6 0.08 200)', text: 'aliceblue', selection: 'color(display-p3 1 0 0)' };
    const { skin, format } = parseSkin(JSON.stringify({ ...sample, colors }));
    expect(format).toBe('flint');
    expect(skin.colors).toEqual(colors);
    expect(resolveSkinColors(skin, 'dark')).toMatchObject({
      canvas: '#18222c', sidebar: '#334d6680', surface: '#2d5339', accent: '#3b8f93', text: '#f0f8ff',
    });
    expect(resolveSkinColors(skin, 'dark').selection).toMatch(/^#[a-f0-9]{6}$/);
  });

  it.each([
    [{ version: 2 }, 'field: schema / version'], [{ name: ' ' }, 'field: name'],
    [{ appearance: 'night' }, 'field: appearance'], [{ colors: null }, 'field: colors'],
    [{ colors: { accentt: '#fff' } }, 'field: colors.accentt'],
    [{ colors: { accent: 'rgb(x)' } }, 'color: colors.accent'],
    [{ colors: { accent: 'var(--foo)' } }, 'color: colors.accent'],
    [{ variants: { contrast: {} } }, 'field: variants.contrast'],
    [{ variants: { light: { canvas: 1 } } }, 'color: variants.light.canvas'],
  ])('rejects invalid fields and identifies the path: %j', (override, expected) => {
    expect(() => parseSkin(JSON.stringify({ ...sample, ...override }))).toThrow(expected);
  });

  it('distinguishes syntax, unidentified documents, and oversized input', () => {
    expect(() => parseSkin('{')).toThrow('json');
    expect(() => parseSkin('[]')).toThrow('format');
    expect(() => parseSkin(' '.repeat(MAX_SKIN_BYTES + 1))).toThrow('size');
  });

  it('layers same-mode overrides over the base and never carries dark roles into light', () => {
    const skin = { ...sample, colors: { canvas: '#20252a', accent: '#ff9600' },
      variants: { dark: { canvas: '#010203' }, light: { accent: '#884400' } } };
    expect(resolveSkinColors(skin, 'dark')).toMatchObject({ canvas: '#010203', accent: '#ff9600' });
    expect(resolveSkinColors(skin, 'light')).toMatchObject({ canvas: flintColors.light.canvas, accent: '#884400' });
    expect(resolveSkinMode(skin, 'light')).toBe('light');
    expect(resolveSkinMode(sample, 'light')).toBe('dark');
  });

  it('leaves authored reading colors alone, even if the builtin contrast target would change them', () => {
    const { renderers } = skinPackage('flint-skin.author', {
      ...sample, colors: { ...sample.colors, textMuted: '#414141', accentForeground: '#787878' },
    }, 'dark');
    expect(renderers!['theme-tokens']!.settings.tokens).toMatchObject({
      '--openbitfun-color-content-muted': '#414141',
      '--openbitfun-color-field-placeholder': '#414141',
      '--openbitfun-color-action-primary-content': '#787878',
    });
  });

  it('projects derivations and selection consistently, with an opaque Monaco background', () => {
    const skin = { ...sample, colors: { canvas: '#202020', codeBackground: '#cccccc80', accent: '#e0a442',
      accentForeground: '#1f1000', selection: '#22446680', terminalBackground: '#212223', terminalForeground: '#eeeeee',
      userMessageSurface: '#333333', codeBorder: '#454545', warning: '#dab21e' } };
    const { renderers } = skinPackage('flint-skin.test', skin, 'dark');
    const tokens = renderers?.['theme-tokens']?.settings.tokens;
    expect(tokens).toMatchObject({
      '--openbitfun-color-action-primary-content': '#1f1000', '--openbitfun-color-selection-surface': '#22446680',
      '--openbitfun-component-conversation-user-surface': '#333333', '--openbitfun-color-status-warning-content': '#dab21e',
    });
    expect(tokens?.['--openbitfun-color-action-primary-hover']).not.toBe(skin.colors.accent);
    expect(tokens?.['--openbitfun-color-status-warning-border']).not.toBe(tokens?.['--openbitfun-color-status-warning-surface']);
    expect(renderers?.monaco?.settings.colors).toMatchObject({ 'editor.background': '#767676', 'editor.selectionBackground': '#22446680', 'editorWidget.border': '#454545' });
    expect(renderers?.xterm?.settings.surfaces.terminal).toMatchObject({ background: '#212223', foreground: '#eeeeee', selectionBackground: '#22446680' });
  });

  it.each(['light', 'dark'] as const)('meets WCAG AA across common %s text and action pairs', mode => {
    const colors = flintColors[mode];
    const tokens = skinPackage('flint-skin.test', { ...sample, appearance: mode, colors }, mode).renderers!['theme-tokens']!.settings.tokens;
    for (const backdrop of [colors.canvas, colors.sidebar, colors.surface, colors.surfaceElevated, colors.userMessageSurface, colors.codeBackground, colors.selection]) {
      expect(new Color(colors.text).contrast(backdrop, 'WCAG21')).toBeGreaterThanOrEqual(4.5);
      expect(new Color(colors.textMuted).contrast(backdrop, 'WCAG21')).toBeGreaterThanOrEqual(4.5);
    }
    for (const backdrop of ['background', 'hover', 'pressed'] as const) {
      const bg = tokens[`--openbitfun-color-action-primary-${backdrop}`]!;
      expect(new Color(colors.accentForeground).contrast(bg, 'WCAG21')).toBeGreaterThanOrEqual(4.5);
    }
    for (const role of ['success', 'warning', 'danger', 'info'] as const) {
      expect(new Color(colors[role]).contrast(tokens[`--openbitfun-color-status-${role}-surface`]!, 'WCAG21')).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('Flint CSS sandbox', () => {
  it('preserves local paint declarations and scopes every selector to the applied revision', () => {
    const scope = ':root[data-openbitfun-appearance-revision="17"]';
    expect(sanitizeSkinCss(':root { font-family: "Noto Sans SC", sans-serif; } .panel, button:hover { border-radius: 6px; background: linear-gradient(red, blue) }', scope))
      .toBe(`${scope}{font-family:"Noto Sans SC", sans-serif}\n${scope} .panel,${scope} button:hover{border-radius:6px;background:linear-gradient(red, blue)}`);
  });
  it.each([
    '.panel{background:url(https://example.invalid/a.png)}', '.panel{background:URL(//example.invalid/a)}',
    '.panel{background:url(./a.png)}', '@import "theme.css";', '@font-face{font-family:test;src:local(Arial)}',
    '.panel{color:expression(1)}', '.panel{background:image-set("a.png" 1x)}', '.panel{background:var(--asset)}',
    '.panel{position:fixed}', '.panel{color:red!important}', '.panel{--local:url(https://example.invalid)}',
    ':has(input){color:red}', '.panel{&:hover{color:red}}', '> body{color:red}',
  ])('blocks unsupported stylesheet constructs: %s', css => {
    expect(() => sanitizeSkinCss(css)).toThrow('cssUnsafe');
  });
  it('enforces the cap in UTF-8 bytes and reports malformed CSS separately', () => {
    expect(sanitizeSkinCss(`/*${' '.repeat(19_996)}*/`)).toBe('');
    expect(() => sanitizeSkinCss(`/*${'皮'.repeat(6_666)}*/`)).toThrow('cssSize');
    expect(() => sanitizeSkinCss('.panel { border-radius: 8px')).toThrow('cssSyntax');
  });
});

describe('community theme converters', () => {
  it('maps T3 seed and ThemeFile shapes without importing product-specific CSS', () => {
    const file = { version: 1, name: 'Orbit', appearance: 'dark', canvas: '#112233', accent: '#ffaa55',
      colors: { messageSurface: '#123456', surfaceRaised: '#223344', codeBackground: '#102030' },
      variants: { light: { canvas: '#fff', accent: '#854400', sidebar: '#efe' } }, css: '.t3-only{color:red}' };
    const { skin, format } = parseSkin(JSON.stringify(file));
    expect(format).toBe('t3');
    expect(skin.colors).toMatchObject({ canvas: '#112233', userMessageSurface: '#123456', surfaceElevated: '#223344', accent: '#ffaa55' });
    expect(skin.variants?.light).toMatchObject({ canvas: '#fff', accent: '#854400', sidebar: '#efe' });
    expect(skin.css).toBeUndefined();
    expect(parseSkin(JSON.stringify({ version: 1, name: 'Gallery', appearance: 'light', colors: { canvas: '#fff', text: '#222' } })).skin.colors.text).toBe('#222');
  });
  it('projects VS Code workbench colors, ignoring syntax tokens and null resets', () => {
    const { skin, format } = parseSkin(JSON.stringify({ colors: { 'editor.background': '#fafafa', 'editor.foreground': '#222',
      'button.background': null, 'focusBorder': '#2368bb', 'terminal.foreground': '#333', 'editor.selectionBackground': '#3466aa44' }, tokenColors: [] }), 'Worktree');
    expect(format).toBe('vscode');
    expect(skin).toMatchObject({ name: 'Worktree', appearance: 'light', colors: { accent: '#2368bb', canvas: '#fafafa', text: '#222', terminalForeground: '#333', selection: '#3466aa44' } });
    expect(() => parseSkin('{"colors":{"unrecognized":"#fff"}}')).toThrow('field: colors');
  });
});
