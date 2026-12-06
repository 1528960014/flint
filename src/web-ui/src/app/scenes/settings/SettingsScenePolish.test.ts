import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compile } from 'sass';
import { describe, expect, it } from 'vitest';
import { SETTINGS_PAGE_MANIFESTS } from './settingsRegistry';

const navScssPath = resolve(__dirname, 'SettingsNav.scss');
const sceneScssPath = resolve(__dirname, 'SettingsScene.scss');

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

    expect(navSource).toContain('--openbitfun-layout-navigation-panel-item-height: 26px;');
    expect(navSource).toContain("[data-openbitfun-part='section'] + [data-openbitfun-part='section']");
    expect(navSource).toContain('border-block-start: 1px solid');
    expect(navSource).toContain('@keyframes openbitfun-settings-nav-indicator');
    expect(navSource).toContain('transform: scale(0.982);');
  });

  it('provides right-pane card elevation, inset row dividers, and full control micro-motion', () => {
    const sceneSource = readText(sceneScssPath);

    expect(sceneSource).toContain('@keyframes openbitfun-settings-page-enter');
    expect(sceneSource).toContain('.openbitfun-config-page-section__body:not(.openbitfun-config-page-section__body--flush)');
    expect(sceneSource).toContain('.openbitfun-config-page-row + .openbitfun-config-page-row');
    expect(sceneSource).toContain('inset-inline: var(--openbitfun-space-5);');
    // Switch spring slide & pill stretch
    expect(sceneSource).toContain("inline-size: calc(var(--openbitfun-control-switch-thumb-size) + 4px);");
    // Button tactile keycap press
    expect(sceneSource).toContain('transform: translateY(0) scale(0.96);');
    expect(sceneSource).toContain('@keyframes openbitfun-settings-loading-pulse');
    // Select popover & chevron animation scoped to active Settings
    expect(sceneSource).toContain("body:has(.openbitfun-settings-scene[data-settings-active='true']) [data-openbitfun-component='select-popup']");
    expect(sceneSource).toContain('@keyframes openbitfun-settings-chevron-flip');
    // SegmentedControl spring transition
    expect(sceneSource).toContain('@keyframes openbitfun-settings-segment-pop');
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
});
