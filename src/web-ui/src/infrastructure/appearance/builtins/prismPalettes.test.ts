// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FLINT_PRISM_ALABASTER_ID,
  FLINT_PRISM_CRYSTAL_ID,
  FLINT_PRISM_OBSIDIAN_ID,
  FLINT_PRISM_WARM_ID,
  PRISM_APPEARANCE_IDS,
  isPrismAppearanceId,
  prismAppearancePalettes,
} from './prismPalettes';
import { parseColor, relativeLuminance } from '../srgb';
import {
  builtinAppearanceCatalog,
  getBuiltinAppearance,
  getBuiltinAppearanceSwatch,
} from './catalog';
import { AppearanceRuntime } from '../runtime/AppearanceRuntime';
import { createDefaultAppearanceRegistry } from '../registry/defaultAppearanceRegistry';
import {
  DEFAULT_PRISM_PREFERENCES,
  PRISM_ACCENT_TONES,
  PRISM_ACCENT_TONE_SWATCHES,
  applyPrismPreferencesToRoot,
  getPrismPreferences,
  resetPrismPreferences,
  setPrismAccentTone,
  setPrismAmbientAura,
  setPrismReducedBlur,
  subscribePrismPreferences,
} from '../flint/prismPreferences';

const prismOpticsCss = readFileSync(
  resolve(process.cwd(), 'src/infrastructure/appearance/flint/prismOptics.css'),
  'utf8',
);
const flintGeometryCss = readFileSync(
  resolve(process.cwd(), 'src/infrastructure/appearance/flint/flintGeometry.css'),
  'utf8',
);
const flintCraftCss = readFileSync(
  resolve(process.cwd(), 'src/infrastructure/appearance/flint/flintCraft.css'),
  'utf8',
);

describe('Prism optical appearance suite', () => {
  it('registers all four dark and light Prism optical themes in the builtin catalog', () => {
    const expectedModes = new Map<string, 'dark' | 'light'>([
      [FLINT_PRISM_OBSIDIAN_ID, 'dark'],
      [FLINT_PRISM_WARM_ID, 'dark'],
      [FLINT_PRISM_CRYSTAL_ID, 'light'],
      [FLINT_PRISM_ALABASTER_ID, 'light'],
    ]);

    for (const id of PRISM_APPEARANCE_IDS) {
      expect(isPrismAppearanceId(id)).toBe(true);
      const entry = builtinAppearanceCatalog.find(item => item.id === id);
      expect(entry, `${id} should appear in catalog`).toBeDefined();
      expect(entry?.mode).toBe(expectedModes.get(id));

      const pkg = getBuiltinAppearance(id);
      expect(pkg?.renderers?.['theme-tokens']?.settings.tokens).toBeDefined();
      expect(pkg?.renderers?.monaco?.settings.colors).toBeDefined();

      const swatch = getBuiltinAppearanceSwatch(id);
      expect(swatch).toMatchObject({
        mode: expectedModes.get(id),
      });
      expect(swatch?.sidebar).toMatch(/^#[0-9a-f]{6}$/i);
      expect(swatch?.canvas).toMatch(/^#[0-9a-f]{6}$/i);
      expect(swatch?.accent).toMatch(/^#[0-9a-f]{6}$/i);
    }

    expect(isPrismAppearanceId('flint-paper')).toBe(false);
    expect(isPrismAppearanceId('flint-obsidian')).toBe(false);
  });

  it('passes AppearanceRuntime preflight and applyPackage for all four Prism themes', async () => {
    const runtime = new AppearanceRuntime(createDefaultAppearanceRegistry());
    for (const id of PRISM_APPEARANCE_IDS) {
      const pkg = getBuiltinAppearance(id)!;
      expect(() => runtime.preflight(pkg, {})).not.toThrow();
      const applied = await runtime.applyPackage(pkg, {});
      expect(applied.id).toBe(id);
    }
    await runtime.dispose();
  });

  it('keeps prism optical CSS strictly scoped to flint-prism-* themes with accessibility guards', () => {
    expect(prismOpticsCss).toContain(":root[data-openbitfun-appearance^='flint-prism-']");
    expect(prismOpticsCss).toContain(":root[data-openbitfun-appearance='flint-prism-warm']");
    expect(prismOpticsCss).toContain(":root[data-openbitfun-appearance='flint-prism-crystal']");
    expect(prismOpticsCss).toContain(":root[data-openbitfun-appearance='flint-prism-alabaster']");
    expect(prismOpticsCss).toContain('@media (prefers-reduced-motion: reduce)');
    expect(prismOpticsCss).toContain('@media (prefers-reduced-transparency: reduce), (prefers-contrast: more)');
    expect(prismOpticsCss).toContain("[data-flint-prism-aura='on']");
    expect(prismOpticsCss).toContain("[data-flint-prism-aura='off']");
    expect(prismOpticsCss).toContain("[data-flint-prism-reduced-blur='on']");
    expect(prismOpticsCss).toMatch(
      /\[data-flint-prism-reduced-blur='on'\]\s*\{[\s\S]*?--flint-glass-floating:\s*var\(--openbitfun-color-surface-raised\);/,
    );
    expect(prismOpticsCss).toContain('--openbitfun-color-link-default: var(--prism-tone-text);');
    expect(prismOpticsCss).toContain('--openbitfun-color-link-hover: var(--prism-tone-text-hover);');
    expect(prismOpticsCss).toContain('--openbitfun-color-action-secondary-content: var(--prism-tone-secondary-content);');
    for (const tone of ['cobalt', 'iris', 'amber', 'mono'] as const) {
      expect(prismOpticsCss).toContain(`[data-openbitfun-appearance-mode='dark'][data-flint-prism-accent='${tone}']`);
      expect(prismOpticsCss).toContain(`[data-openbitfun-appearance-mode='light'][data-flint-prism-accent='${tone}']`);
    }
  });

  it('uses attached document tabs for all flint-prism-* themes without underline overrides', () => {
    expect(flintGeometryCss).toContain(
      ":root[data-openbitfun-appearance^='flint-']:not([data-openbitfun-appearance^='flint-prism-'])",
    );
    expect(flintCraftCss).not.toMatch(
      /\[data-openbitfun-appearance\^='flint-'\]\s+\.openbitfun-scene-bar\s+\[data-openbitfun-component='tab-group'\]/,
    );
    expect(flintCraftCss).toContain(
      "[data-openbitfun-appearance^='flint-']:not([data-openbitfun-appearance^='flint-prism-']) .openbitfun-scene-bar [data-openbitfun-component='tab-group'] [role='tab']",
    );
    expect(prismOpticsCss).not.toContain("[role='tab'][aria-selected='true']::after");
    expect(prismOpticsCss).not.toContain("[role='tab']:active:not(:disabled) {");
    expect(prismOpticsCss).toContain("[role='tab'][aria-selected='false']:hover:not(:active)::before");
    expect(prismOpticsCss).toContain("[role='tab'][aria-selected='false']:active:not(:disabled)::before");
    expect(prismOpticsCss).toContain('--openbitfun-control-tab-group-item-radius: 9px 9px 0 0;');
    expect(prismOpticsCss).toContain('--openbitfun-control-tab-group-item-height-sm: 34px;');
    expect(prismOpticsCss).toContain('border-bottom: 0;');
  });

  it('maintains distinct five-tier surface elevations, separated code/bubble wells, and WCAG AA contrast across all four Prism themes', () => {
    const contrast = (fgHex: string, bgHex: string): number => {
      const fg = relativeLuminance(parseColor(fgHex, false)!);
      const bg = relativeLuminance(parseColor(bgHex, false)!);
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    };

    for (const palette of prismAppearancePalettes) {
      const skin = palette.flint!;
      const { background, accent, purple } = palette.colors;
      // Distinct surface hierarchy: sidebar, canvas, surface, tertiary, elevated
      expect(skin.sidebar, `${palette.id} sidebar vs canvas`).not.toBe(skin.canvas);
      expect(skin.canvas, `${palette.id} canvas vs surface`).not.toBe(skin.surface);
      expect(skin.surface, `${palette.id} surface vs surfaceElevated`).not.toBe(skin.surfaceElevated);
      expect(background.tertiary, `${palette.id} tertiary vs secondary`).not.toBe(background.secondary);
      expect(background.tertiary, `${palette.id} tertiary vs elevated`).not.toBe(background.elevated);
      // Code and user-message wells remain visually distinct from sidebar and each other
      expect(skin.codeBackground, `${palette.id} code vs sidebar`).not.toBe(skin.sidebar);
      expect(skin.codeBackground, `${palette.id} code vs userMessageSurface`).not.toBe(skin.userMessageSurface);
      expect(skin.terminalBackground, `${palette.id} terminal vs code`).not.toBe(skin.codeBackground);
      // Dedicated chromatic hover/pressed progression + harmonized purple
      expect(accent[600], `${palette.id} accent 600 vs 500`).not.toBe(accent[500]);
      expect(accent[700], `${palette.id} accent 700 vs 600`).not.toBe(accent[600]);
      expect(purple?.[500]).toMatch(/^#[0-9a-f]{6}$/i);
      // Core WCAG AA checks on primary/muted ink and primary action button progression
      expect(contrast(skin.text, skin.canvas), `${palette.id} text on canvas`).toBeGreaterThanOrEqual(12);
      expect(contrast(skin.textMuted, skin.canvas), `${palette.id} textMuted on canvas`).toBeGreaterThanOrEqual(5.5);
      expect(contrast(skin.accentForeground, accent[500]), `${palette.id} primary button default`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(skin.accentForeground, accent[600]), `${palette.id} primary button hover`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(skin.accentForeground, accent[700]), `${palette.id} primary button active`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(skin.borderStrong, skin.canvas), `${palette.id} borderStrong on canvas`).toBeGreaterThanOrEqual(3.15);
    }

    // Obsidian retains cool blue-grey borderStrong (B > G > R) and Warm retains warm basalt (R > G > B)
    const obsidian = prismAppearancePalettes.find(item => item.id === FLINT_PRISM_OBSIDIAN_ID)!;
    const obsidianBorderRgb = parseColor(obsidian.flint!.borderStrong, false)!;
    expect(obsidianBorderRgb.blue, 'obsidian borderStrong B > G').toBeGreaterThan(obsidianBorderRgb.green);
    expect(obsidianBorderRgb.green, 'obsidian borderStrong G > R').toBeGreaterThan(obsidianBorderRgb.red);

    const warm = prismAppearancePalettes.find(item => item.id === FLINT_PRISM_WARM_ID)!;
    for (const role of ['sidebar', 'canvas', 'surface', 'surfaceElevated', 'borderStrong'] as const) {
      const rgb = parseColor(warm.flint![role], false)!;
      expect(rgb.red, `warm ${role} R > G`).toBeGreaterThan(rgb.green);
      expect(rgb.green, `warm ${role} G > B`).toBeGreaterThan(rgb.blue);
    }

    // Crystal maintains clear >= 6 RGB channel separation between surface and pure-white surfaceElevated
    const crystal = prismAppearancePalettes.find(item => item.id === FLINT_PRISM_CRYSTAL_ID)!;
    const crystalSurfaceRgb = parseColor(crystal.flint!.surface, false)!;
    const crystalElevatedRgb = parseColor(crystal.flint!.surfaceElevated, false)!;
    const crystalSurfaceDelta = Math.max(
      Math.abs(crystalElevatedRgb.red - crystalSurfaceRgb.red),
      Math.abs(crystalElevatedRgb.green - crystalSurfaceRgb.green),
      Math.abs(crystalElevatedRgb.blue - crystalSurfaceRgb.blue),
    );
    expect(crystalSurfaceDelta, 'crystal surface vs surfaceElevated delta RGB').toBeGreaterThanOrEqual(6);
  });
});

describe('Prism ambient aura and accent tone preferences', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute('data-flint-prism-aura');
    document.documentElement.removeAttribute('data-flint-prism-accent');
    document.documentElement.removeAttribute('data-flint-prism-reduced-blur');
    resetPrismPreferences();
  });

  it('defines swatches for all five accent tones and applies root attributes', () => {
    expect(PRISM_ACCENT_TONES).toEqual(['follow', 'cobalt', 'iris', 'amber', 'mono']);
    for (const tone of PRISM_ACCENT_TONES) {
      expect(PRISM_ACCENT_TONE_SWATCHES[tone]).toBeTruthy();
    }

    applyPrismPreferencesToRoot();
    expect(getPrismPreferences()).toEqual(DEFAULT_PRISM_PREFERENCES);
    expect(document.documentElement.getAttribute('data-flint-prism-aura')).toBe('off');
    expect(document.documentElement.getAttribute('data-flint-prism-accent')).toBe('follow');
    expect(document.documentElement.getAttribute('data-flint-prism-reduced-blur')).toBe('on');
  });

  it('persists ambient aura, accent tone, and reduced blur changes and notifies subscribers', () => {
    let calls = 0;
    const unsubscribe = subscribePrismPreferences(() => {
      calls += 1;
    });

    setPrismAmbientAura(true);
    setPrismAccentTone('iris');
    setPrismReducedBlur(false);

    expect(calls).toBe(3);
    expect(getPrismPreferences()).toMatchObject({ ambientAura: true, accentTone: 'iris', reducedBlur: false });
    expect(document.documentElement.getAttribute('data-flint-prism-aura')).toBe('on');
    expect(document.documentElement.getAttribute('data-flint-prism-accent')).toBe('iris');
    expect(document.documentElement.getAttribute('data-flint-prism-reduced-blur')).toBe('off');

    const stored = JSON.parse(window.localStorage.getItem('openbitfun:appearance:preferences') ?? '{}');
    expect(stored).toMatchObject({ ambientAura: true, accentTone: 'iris', reducedBlur: false });

    const legacyStored = JSON.parse(window.localStorage.getItem('flint.appearance.prism.prefs.v2') ?? '{}');
    expect(legacyStored).not.toHaveProperty('ambientAura');
    expect(legacyStored).not.toHaveProperty('accentTone');
    expect(legacyStored).not.toHaveProperty('reducedBlur');
    expect(legacyStored).not.toHaveProperty('preferredTemperature');

    unsubscribe();
  });

  it('ignores shared preference fields when a legacy storage event fires', () => {
    setPrismAmbientAura(true);
    setPrismAccentTone('cobalt');
    const legacyPayload = JSON.stringify({
      ambientAura: false,
      accentTone: 'amber',
      reducedBlur: false,
      preferredTemperature: 'cool',
      mascot: true,
    });
    window.localStorage.setItem('flint.appearance.prism.prefs.v2', legacyPayload);
    window.dispatchEvent(new StorageEvent('storage', { key: 'flint.appearance.prism.prefs.v2' }));

    expect(getPrismPreferences()).toMatchObject({
      ambientAura: true,
      accentTone: 'cobalt',
      reducedBlur: true,
      preferredTemperature: 'warm',
      mascot: true,
    });
    const unified = JSON.parse(window.localStorage.getItem('openbitfun:appearance:preferences') ?? '{}');
    expect(unified).toMatchObject({
      ambientAura: true,
      accentTone: 'cobalt',
      reducedBlur: true,
      preferredTemperature: 'warm',
    });
  });

  it('keeps shared preferences intact when only a widget preference changes during first migration', async () => {
    vi.resetModules();
    window.localStorage.clear();
    window.localStorage.setItem('flint.appearance.prism.prefs.v2', JSON.stringify({
      ambientAura: true,
      accentTone: 'iris',
      reducedBlur: false,
      preferredTemperature: 'cool',
      mascot: false,
    }));

    const { updatePrismPreferences: freshUpdate } = await import('../flint/prismPreferences');
    const {
      APPEARANCE_PREFERENCES_STORAGE_KEY: unifiedKey,
      LEGACY_PRISM_PREFERENCES_STORAGE_KEY: legacyKey,
      createAppearancePreferencesStore: createFreshStore,
    } = await import('../preferences/appearancePreferencesStore');

    freshUpdate({ mascot: true });

    const unified = JSON.parse(window.localStorage.getItem(unifiedKey) ?? '{}');
    expect(unified).toEqual({
      ambientAura: true,
      accentTone: 'iris',
      reducedBlur: false,
      preferredTemperature: 'cool',
    });
    const legacy = JSON.parse(window.localStorage.getItem(legacyKey) ?? '{}');
    expect(legacy).toMatchObject({ mascot: true });
    expect(legacy).not.toHaveProperty('accentTone');

    const rebuilt = createFreshStore(window.localStorage);
    expect(rebuilt.getState().accentTone).toBe('iris');
    expect(rebuilt.getState().preferredTemperature).toBe('cool');
  });

  it('preserves legacy shared fields and still emits when unified key is corrupt and write fails', async () => {
    vi.resetModules();
    window.localStorage.clear();
    const corrupt = '{corrupt-json';
    const legacySnapshot = JSON.stringify({
      ambientAura: true,
      accentTone: 'iris',
      reducedBlur: false,
      preferredTemperature: 'cool',
      mascot: false,
    });
    window.localStorage.setItem('openbitfun:appearance:preferences', corrupt);
    window.localStorage.setItem('flint.appearance.prism.prefs.v2', legacySnapshot);

    const originalSetItem = Storage.prototype.setItem;
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === 'openbitfun:appearance:preferences') {
        throw new Error('QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });

    try {
      const {
        updatePrismPreferences: freshUpdate,
        subscribePrismPreferences: freshSubscribe,
        getPrismPreferences: freshGet,
      } = await import('../flint/prismPreferences');

      let notified = 0;
      const unsub = freshSubscribe(() => { notified += 1; });
      freshUpdate({ mascot: true });
      unsub();

      expect(notified).toBe(1);
      expect(freshGet().mascot).toBe(true);
      expect(setItemSpy).not.toHaveBeenCalledWith('flint.appearance.prism.prefs.v2', expect.anything());
      expect(window.localStorage.getItem('openbitfun:appearance:preferences')).toBe(corrupt);
      expect(window.localStorage.getItem('flint.appearance.prism.prefs.v2')).toBe(legacySnapshot);
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
