// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  INLINE_VISUAL_CONTENT_SECURITY_POLICY,
  INLINE_VISUAL_HEIGHT_MESSAGE,
  INLINE_VISUAL_MAX_HEIGHT,
  INLINE_VISUAL_MIN_HEIGHT,
  buildInlineVisualDocument,
  clampInlineVisualHeight,
  readInlineVisualHeightMessage,
  renderTokenStyle,
  resolveInlineVisualTheme,
} from './inlineVisualDocument';

const TOKENS = {
  '--background': '#ffffff',
  '--foreground': 'rgb(16, 26, 39)',
  '--openbitfun-color-surface-scene': '#ffffff',
};

describe('inline visual document', () => {
  it('wraps fragments in a sandboxed document with a strict CSP', () => {
    const html = buildInlineVisualDocument({
      html: '<div class="chart">42%</div>',
      tokens: TOKENS,
      nonce: 'nonce-1',
      colorScheme: 'dark',
    });

    expect(html).toContain('<!doctype html>');
    expect(html).toContain(INLINE_VISUAL_CONTENT_SECURITY_POLICY);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain('<meta name="color-scheme" content="dark">');
    expect(html).toContain('color-scheme: dark');
    expect(html).toContain('--background: #ffffff');
    expect(html).toContain('--openbitfun-color-surface-scene: #ffffff');
    expect(html).toContain('<div class="chart">42%</div>');
    expect(html).toContain('nonce-1');
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<div class="chart">'));
  });

  it('injects the same contract into a full HTML document', () => {
    const html = buildInlineVisualDocument({
      html: '<!doctype html><html><head><title>v</title></head><body><p>x</p></body></html>',
      tokens: TOKENS,
      nonce: 'nonce-2',
      colorScheme: 'light',
    });

    expect(html.match(/Content-Security-Policy/g)).toHaveLength(1);
    expect(html).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(html).toContain('<p>x</p>');
    expect(html.indexOf('<script')).toBeGreaterThan(html.indexOf('<p>x</p>'));
    expect(html.indexOf('<script')).toBeLessThan(html.indexOf('</body>'));
  });

  it('drops the bridge for a standalone export but keeps the theme', () => {
    const html = buildInlineVisualDocument({ html: '<p>export</p>', tokens: TOKENS, nonce: '', standalone: true });
    expect(html).not.toContain('<script');
    expect(html).toContain('<style id="flint-visual-theme">');
    expect(html).toContain('<p>export</p>');
  });

  it('rejects token values that could escape the declaration block', () => {
    const css = renderTokenStyle({ '--background': '#fff', '--bad': 'red;}</style><script>', '--empty': '' });
    expect(css).toBe(':root{--background: #fff}');
  });

  it('uses mounted light paint and repairs unreadable legacy foregrounds even for a dark appearance', () => {
    const canvas = document.createElement('div');
    canvas.style.backgroundColor = '#fafafa';
    canvas.style.setProperty('--openbitfun-color-surface-scene', '#121212');
    canvas.style.setProperty('--openbitfun-color-surface-raised', '#191919');
    canvas.style.setProperty('--openbitfun-color-content-primary', '#ffffff');
    canvas.style.setProperty('--openbitfun-color-content-secondary', '#eeeeee');
    document.body.append(canvas);
    try {
      expect(resolveInlineVisualTheme(canvas, 'dark')).toMatchObject({
        colorScheme: 'light',
        tokens: {
          '--background': 'rgb(250, 250, 250)',
          '--bg-primary': 'rgb(250, 250, 250)',
          '--foreground': 'CanvasText',
          '--color-text-primary': 'CanvasText',
          '--muted-foreground': 'CanvasText',
          '--card-foreground': '#ffffff',
        },
      });
    } finally {
      canvas.remove();
    }
  });

  it('clamps measured heights to the supported range', () => {
    expect(clampInlineVisualHeight(4)).toBe(INLINE_VISUAL_MIN_HEIGHT);
    expect(clampInlineVisualHeight(320.4)).toBe(321);
    expect(clampInlineVisualHeight(999_999)).toBe(INLINE_VISUAL_MAX_HEIGHT);
  });

  it('accepts only well-formed height messages', () => {
    expect(readInlineVisualHeightMessage({ type: INLINE_VISUAL_HEIGHT_MESSAGE, nonce: 'n', height: 120 }))
      .toEqual({ type: INLINE_VISUAL_HEIGHT_MESSAGE, nonce: 'n', height: 120 });
    expect(readInlineVisualHeightMessage({ type: 'other', nonce: 'n', height: 120 })).toBeNull();
    expect(readInlineVisualHeightMessage({ type: INLINE_VISUAL_HEIGHT_MESSAGE, nonce: 'n', height: '120' })).toBeNull();
    expect(readInlineVisualHeightMessage({ type: INLINE_VISUAL_HEIGHT_MESSAGE, nonce: 'n', height: Number.NaN })).toBeNull();
    expect(readInlineVisualHeightMessage(null)).toBeNull();
  });
});
