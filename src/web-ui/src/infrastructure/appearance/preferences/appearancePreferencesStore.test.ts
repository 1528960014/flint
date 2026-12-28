import { describe, expect, it } from 'vitest';
import {
  APPEARANCE_PREFERENCES_STORAGE_KEY,
  DEFAULT_APPEARANCE_PREFERENCES,
  LEGACY_PRISM_PREFERENCES_STORAGE_KEY,
  createAppearancePreferencesStore,
} from './appearancePreferencesStore';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    dump: () => Object.fromEntries(data.entries()),
  };
}

describe('appearancePreferencesStore', () => {
  it('initializes with safe defaults and persists updates under the unified key', () => {
    const storage = memoryStorage();
    const store = createAppearancePreferencesStore(storage);

    expect(store.getState()).toMatchObject(DEFAULT_APPEARANCE_PREFERENCES);

    store.getState().setAmbientAura(true);
    store.getState().setAccentTone('iris');
    store.getState().setReducedBlur(false);
    store.getState().setPreferredTemperature('cool');

    expect(store.getState()).toMatchObject({
      ambientAura: true,
      accentTone: 'iris',
      reducedBlur: false,
      preferredTemperature: 'cool',
    });

    const saved = JSON.parse(storage.dump()[APPEARANCE_PREFERENCES_STORAGE_KEY]);
    expect(saved).toEqual({
      ambientAura: true,
      accentTone: 'iris',
      reducedBlur: false,
      preferredTemperature: 'cool',
    });
  });

  it('smoothly reads legacy prism preferences when the unified key is missing', () => {
    const storage = memoryStorage({
      [LEGACY_PRISM_PREFERENCES_STORAGE_KEY]: JSON.stringify({
        ambientAura: true,
        accentTone: 'amber',
        reducedBlur: false,
      }),
    });
    const store = createAppearancePreferencesStore(storage);

    expect(store.getState()).toMatchObject({
      ambientAura: true,
      accentTone: 'amber',
      reducedBlur: false,
      preferredTemperature: 'warm',
    });
  });

  it('persists legacy shared preferences into the unified key before legacy trimming even when unchanged', () => {
    const storage = memoryStorage({
      [LEGACY_PRISM_PREFERENCES_STORAGE_KEY]: JSON.stringify({
        ambientAura: true,
        accentTone: 'iris',
        reducedBlur: false,
        preferredTemperature: 'cool',
        mascot: false,
      }),
    });
    const store = createAppearancePreferencesStore(storage);
    store.getState().updatePreferences({
      ambientAura: true,
      accentTone: 'iris',
      reducedBlur: false,
      preferredTemperature: 'cool',
    });

    expect(JSON.parse(storage.dump()[APPEARANCE_PREFERENCES_STORAGE_KEY])).toEqual({
      ambientAura: true,
      accentTone: 'iris',
      reducedBlur: false,
      preferredTemperature: 'cool',
    });

    storage.setItem(LEGACY_PRISM_PREFERENCES_STORAGE_KEY, JSON.stringify({ mascot: true }));
    const rebuilt = createAppearancePreferencesStore(storage);
    expect(rebuilt.getState()).toMatchObject({
      ambientAura: true,
      accentTone: 'iris',
      reducedBlur: false,
      preferredTemperature: 'cool',
    });
  });

  it('falls back safely on corrupted payloads and rejects invalid enum values', () => {
    const storage = memoryStorage({
      [APPEARANCE_PREFERENCES_STORAGE_KEY]: '{broken',
    });
    const store = createAppearancePreferencesStore(storage);

    expect(store.getState()).toMatchObject(DEFAULT_APPEARANCE_PREFERENCES);

    store.getState().updatePreferences({
      accentTone: 'invalid' as never,
      preferredTemperature: 'hot' as never,
    });
    expect(store.getState()).toMatchObject(DEFAULT_APPEARANCE_PREFERENCES);
  });
});
