import { describe, expect, it } from 'vitest';
import {
  FLINT_OBSIDIAN_SKIN,
  FLINT_PAPER_SKIN,
  SKIN_ROLES,
  SKIN_ROLE_CSS_VARS,
  SkinValidationError,
  parseSkin,
  projectSkinToDocument,
  resolveSkinColors,
  sanitizeSkinCss,
} from '../index';

describe('tokens/skin (flint.skin v1 + t3 + vscode + PostCSS sanitizer)', () => {
  it('exposes all 21 semantic skin roles and projects them onto documentElement', () => {
    expect(SKIN_ROLES).toHaveLength(21);
    const result = projectSkinToDocument(FLINT_OBSIDIAN_SKIN, 'dark', document);
    expect(result.mode).toBe('dark');
    for (const role of SKIN_ROLES) {
      expect(document.documentElement.style.getPropertyValue(SKIN_ROLE_CSS_VARS[role])).toBe(
        result.colors[role],
      );
    }
    expect(document.documentElement.style.getPropertyValue('--openbitfun-color-surface-canvas')).toBe(
      FLINT_OBSIDIAN_SKIN.colors.canvas,
    );
    expect(document.documentElement.getAttribute('data-color-scheme')).toBe('dark');
  });

  it('parses flint.skin v1, t3, and vscode theme formats', () => {
    const flintParsed = parseSkin(JSON.stringify(FLINT_PAPER_SKIN));
    expect(flintParsed.format).toBe('flint');
    expect(flintParsed.skin.appearance).toBe('light');

    const t3Json = JSON.stringify({
      version: 1,
      name: 'Midnight T3',
      appearance: 'dark',
      canvas: '#121316',
      accent: '#4f9cff',
      colors: {
        chrome: '#0d0e11',
        surfaceRaised: '#1c1e24',
        errorForeground: '#ff6b6b',
      },
    });
    const t3Parsed = parseSkin(t3Json);
    expect(t3Parsed.format).toBe('t3');
    expect(t3Parsed.skin.colors.sidebar).toBe('#0d0e11');
    expect(t3Parsed.skin.colors.surfaceElevated).toBe('#1c1e24');
    expect(t3Parsed.skin.colors.danger).toBe('#ff6b6b');

    const vscodeJson = JSON.stringify({
      name: 'One Light',
      type: 'light',
      colors: {
        'editor.background': '#fafafa',
        'editor.foreground': '#383a42',
        'sideBar.background': '#f0f0f0',
        'button.background': '#4078f2',
      },
    });
    const vscodeParsed = parseSkin(vscodeJson);
    expect(vscodeParsed.format).toBe('vscode');
    expect(vscodeParsed.skin.appearance).toBe('light');
    const resolved = resolveSkinColors(vscodeParsed.skin, 'light');
    expect(resolved.canvas).toBe('#fafafa');
    expect(resolved.accent).toBe('#4078f2');
  });

  it('sanitizes allowlisted CSS and blocks unsafe properties, functions, and at-rules', () => {
    const safe = sanitizeSkinCss('.card:hover { color: rgb(20, 30, 40); border-radius: 12px; }');
    expect(safe).toContain(':root .card:hover');
    expect(safe).toContain('color:rgb(20, 30, 40)');

    expect(() => sanitizeSkinCss('@import url("https://evil.example/x.css");')).toThrow(
      SkinValidationError,
    );
    expect(() => sanitizeSkinCss('.card { background-image: url(https://evil.example/a.png); }')).toThrow(
      SkinValidationError,
    );
    expect(() => sanitizeSkinCss('.card { position: fixed; }')).toThrow(SkinValidationError);
    expect(() => sanitizeSkinCss('.card { color: red !important; }')).toThrow(SkinValidationError);
  });

  it('mounts and removes custom skin style element cleanly', () => {
    projectSkinToDocument(
      {
        ...FLINT_OBSIDIAN_SKIN,
        css: '.demo-box { border-radius: 8px; }',
      },
      'dark',
      document,
    );
    const styleEl = document.head.querySelector('style[data-flint-skin-css]');
    expect(styleEl?.textContent).toContain(':root .demo-box{border-radius:8px}');

    projectSkinToDocument(FLINT_PAPER_SKIN, 'light', document);
    expect(document.head.querySelector('style[data-flint-skin-css]')).toBeNull();
  });
});
