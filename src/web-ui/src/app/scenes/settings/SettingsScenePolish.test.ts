import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compile } from 'sass';
import { describe, expect, it } from 'vitest';
import { SETTINGS_PAGE_MANIFESTS } from './settingsRegistry';

const navScssPath = resolve(__dirname, 'SettingsNav.scss');
const sceneScssPath = resolve(__dirname, 'SettingsScene.scss');
const modalScssPath = resolve(__dirname, 'SettingsModalOverlay.scss');
const harmonyFontProfilePath = resolve(__dirname, '../../../font-profiles/harmony-bundled.css');
const appleFontProfilePath = resolve(__dirname, '../../../font-profiles/apple-system.css');

function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

function readNestedKey(record: Record<string, unknown>, dottedKey: string): unknown {
  return dottedKey.split('.').reduce<unknown>((current, segment) => {
    if (current && typeof current === 'object' && segment in current) {
      return (current as Record<string, unknown>)[segment];
    }
    return undefined;
  }, record);
}

describe('Settings visual hierarchy, tokens, and micro-motion contract', () => {
  it('compiles SettingsNav.scss and SettingsScene.scss cleanly without raw color literals', () => {
    const navSource = readText(navScssPath);
    const sceneSource = readText(sceneScssPath);

    expect(compile(navScssPath).css.length).toBeGreaterThan(0);
    expect(compile(sceneScssPath).css.length).toBeGreaterThan(0);

    for (const source of [navSource, sceneSource]) {
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toMatch(/\brgba?\(/i);
      expect(source).toContain('@media (prefers-reduced-motion: reduce)');
      expect(source).toContain('@media (forced-colors: active)');
    }
  });

  it('provides compact left-sidebar rhythm, hairline group dividers, and left active indicator bar', () => {
    const navSource = readText(navScssPath);

    expect(navSource).toContain('--openbitfun-layout-navigation-panel-item-height: 28px;');
    expect(navSource).toContain("[data-openbitfun-part='section'] + [data-openbitfun-part='section']");
    expect(navSource).toContain('border-block-start: 1px solid');
    expect(navSource).toContain('@keyframes openbitfun-settings-nav-indicator');
    expect(navSource).toContain('transform: scale(0.982);');
  });

  it('provides right-pane flat hairline cards, compact row density, inset dividers, and full control micro-motion', () => {
    const sceneSource = readText(sceneScssPath);

    expect(sceneSource).toContain('@keyframes openbitfun-settings-page-enter');
    expect(sceneSource).toContain('--config-page-section-gap: 20px;');
    expect(sceneSource).toContain('.openbitfun-config-page-section__body:not(.openbitfun-config-page-section__body--flush)');
    expect(sceneSource).toContain('box-shadow: none;');
    expect(sceneSource).toContain('min-height: 42px;');
    expect(sceneSource).toContain('padding: 9px 16px;');
    expect(sceneSource).toContain('.openbitfun-config-page-row + .openbitfun-config-page-row');
    expect(sceneSource).toContain('inset-inline: 16px;');
    // Switch spring slide & pill stretch
    expect(sceneSource).toContain("inline-size: calc(var(--openbitfun-control-switch-thumb-size) + 4px);");
    // Button tactile keycap press
    expect(sceneSource).toContain('transform: translateY(0) scale(0.96);');
    expect(sceneSource).toContain('@keyframes openbitfun-settings-loading-pulse');
    // Select popover & chevron animation scoped to active Settings
    expect(sceneSource).toContain("body:has(.openbitfun-settings-scene[data-settings-active='true']) [data-openbitfun-component='select-popup']");
    expect(sceneSource).toContain('@keyframes openbitfun-settings-chevron-flip');
    // SegmentedControl spring transition & sliding thumb calibration
    expect(sceneSource).toContain('@keyframes openbitfun-settings-segment-pop');
    expect(sceneSource).toContain("[data-openbitfun-part='thumb']");
    // Retina 0.5px hairline, compositor scroll fade, and deep-link flash highlight
    expect(sceneSource).toContain('--settings-hairline: 0.5px;');
    expect(sceneSource).toContain('@keyframes openbitfun-settings-section-flash');
    expect(sceneSource).toContain('animation-timeline: --settings-scroll-y;');
  });

  it('has non-empty localized page subtitles across all three languages for every settings page', () => {
    for (const locale of ['zh-CN', 'en-US', 'zh-TW'] as const) {
      const jsonPath = resolve(__dirname, `../../../locales/${locale}/settings.json`);
      const messages = JSON.parse(readText(jsonPath)) as Record<string, unknown>;
      for (const page of SETTINGS_PAGE_MANIFESTS) {
        const value = readNestedKey(messages, page.descriptionKey);
        expect(typeof value, `${locale}:${page.descriptionKey}`).toBe('string');
        expect((value as string).trim().length, `${locale}:${page.descriptionKey}`).toBeGreaterThan(0);
      }
    }
  });

  it('compiles SettingsModalOverlay.scss cleanly with Kettu modal geometry, hairline, motion, and zero raw colors', () => {
    const modalSource = readText(modalScssPath);

    expect(compile(modalScssPath).css.length).toBeGreaterThan(0);
    expect(modalSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(modalSource).not.toMatch(/\brgba?\(/i);
    expect(modalSource).toContain('width: min(1120px, calc(100% - 48px));');
    expect(modalSource).toContain('height: calc(100% - 72px);');
    expect(modalSource).toContain('border-radius: 16px;');
    expect(modalSource).toContain('flex: 0 0 216px;');
    expect(modalSource).toContain('--settings-modal-hairline: 0.5px;');
    expect(modalSource).toContain('260ms var(--flint-ease-arc)');
    expect(modalSource).toContain('transform: translate3d(0, -6px, 0) scale(0.98);');
    expect(modalSource).toContain('@media (prefers-reduced-motion: reduce)');
    expect(modalSource).toContain('@media (forced-colors: active)');
  });

  it('defines weight-locked Flint Platform Chinese @font-face bands across both font profiles', () => {
    for (const profilePath of [harmonyFontProfilePath, appleFontProfilePath]) {
      const css = readText(profilePath);
      expect(css).toContain('font-family: "Flint Platform Chinese";');
      expect(css).toContain('font-weight: 100 399;');
      expect(css).toContain('font-weight: 400 549;');
      expect(css).toContain('font-weight: 550 900;');
      expect(css).toContain('unicode-range:');
      expect(css).toMatch(/--openbitfun-font-family-sans:[^;]*"Flint Platform Chinese"/);
    }
  });
});
