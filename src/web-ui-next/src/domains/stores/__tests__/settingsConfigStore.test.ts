import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { FLINT_OBSIDIAN_ID, FLINT_PAPER_COLORS, FLINT_PAPER_ID } from '@/tokens';
import { selectAllSkins, useSettingsConfigStore } from '../settingsConfigStore';

describe('settingsConfigStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    domainEventBus.clear();
    document.documentElement.removeAttribute('data-flint-skin');
    document.documentElement.removeAttribute('data-color-scheme');
    useSettingsConfigStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('switches 21-Role skins and projects CSS variables onto documentElement', async () => {
    const setSpy = vi.spyOn(daemonSdk.config, 'set').mockResolvedValue();

    await useSettingsConfigStore.getState().setAppearancePreference('light');
    await useSettingsConfigStore.getState().selectSkin(FLINT_PAPER_ID);

    expect(useSettingsConfigStore.getState().skinId).toBe(FLINT_PAPER_ID);
    expect(useSettingsConfigStore.getState().resolvedMode).toBe('light');
    expect(document.documentElement.getAttribute('data-flint-skin')).toBe('Flint Paper');
    expect(document.documentElement.style.getPropertyValue('--flint-canvas')).toBe(
      FLINT_PAPER_COLORS.canvas,
    );
    expect(setSpy).toHaveBeenCalledWith({
      path: 'appearance.skinId',
      value: FLINT_PAPER_ID,
    });
  });

  it('imports flint / vscode skin JSON, activates it, and falls back on removal', async () => {
    vi.spyOn(daemonSdk.config, 'set').mockResolvedValue();

    const vscodeJson = JSON.stringify({
      name: 'Midnight Ink',
      type: 'dark',
      colors: {
        'editor.background': '#10141c',
        'sideBar.background': '#0c1017',
        'button.background': '#4d9eff',
      },
    });

    const imported = await useSettingsConfigStore.getState().importSkinJson(vscodeJson);
    expect(imported.format).toBe('vscode');
    expect(imported.skin.name).toBe('Midnight Ink');
    expect(useSettingsConfigStore.getState().skinId).toBe(imported.skinId);
    expect(document.documentElement.style.getPropertyValue('--flint-canvas')).toBe('#10141c');
    expect(selectAllSkins(useSettingsConfigStore.getState()).some(s => s.id === imported.skinId)).toBe(
      true,
    );

    await useSettingsConfigStore.getState().removeCustomSkin(imported.skinId);
    expect(useSettingsConfigStore.getState().skinId).toBe(FLINT_OBSIDIAN_ID);
  });

  it('records importError on invalid skin JSON and tracks dirty sections', async () => {
    await expect(useSettingsConfigStore.getState().importSkinJson('{bad json')).rejects.toThrow();
    expect(useSettingsConfigStore.getState().importError).toContain('皮肤校验失败');

    const dirtyEvents: Array<{ sectionId: string; dirty: boolean }> = [];
    domainEventBus.on('settings:dirtyChanged', e => dirtyEvents.push(e));

    useSettingsConfigStore.getState().setSectionDirty('models', true);
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(true);

    useSettingsConfigStore.getState().clearDirtySections();
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(false);
    expect(dirtyEvents).toEqual([
      { sectionId: 'models', dirty: true },
      { sectionId: 'models', dirty: false },
    ]);
  });

  it('applies CJK weight-lock font preferences and locale updates', async () => {
    vi.spyOn(daemonSdk.config, 'set').mockResolvedValue();
    const i18nSpy = vi.spyOn(daemonSdk.config, 'setI18nConfig').mockResolvedValue();

    await useSettingsConfigStore
      .getState()
      .setFontPreferences({ fontPreset: 'editorial', cjkWeightLock: false, fontSizeScale: 'default' });

    expect(document.documentElement.getAttribute('data-flint-cjk-weight-lock')).toBe('off');
    expect(document.documentElement.style.getPropertyValue('--flint-font-size-base')).toBe('16px');

    await useSettingsConfigStore.getState().setFontPreferences({ fontSizeScale: 'compact' });
    expect(document.documentElement.style.getPropertyValue('--flint-font-size-base')).toBe('15px');

    await useSettingsConfigStore.getState().setFontPreferences({ fontSizeScale: 'comfortable' });
    expect(document.documentElement.style.getPropertyValue('--flint-font-size-base')).toBe('18px');

    await useSettingsConfigStore.getState().setLocale('en-US');
    expect(document.documentElement.lang).toBe('en-US');
    expect(i18nSpy).toHaveBeenCalledWith('en-US');
  });
});
