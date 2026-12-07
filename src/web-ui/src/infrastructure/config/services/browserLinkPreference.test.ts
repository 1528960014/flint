import { describe, expect, it } from 'vitest';
import {
  BROWSER_LINK_TARGET_STORAGE_KEY,
  createBrowserLinkPreferenceStore,
} from './browserLinkPreference';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

describe('createBrowserLinkPreferenceStore', () => {
  it('defaults to builtin when no preference is stored', () => {
    const store = createBrowserLinkPreferenceStore(memoryStorage());
    expect(store.getState().target).toBe('builtin');
  });

  it('restores external target from storage and persists toggles', () => {
    const storage = memoryStorage({ [BROWSER_LINK_TARGET_STORAGE_KEY]: 'external' });
    const store = createBrowserLinkPreferenceStore(storage);
    expect(store.getState().target).toBe('external');

    store.getState().setTarget('builtin');
    expect(store.getState().target).toBe('builtin');
    expect(storage.getItem(BROWSER_LINK_TARGET_STORAGE_KEY)).toBe('builtin');

    store.getState().setTarget('external');
    expect(store.getState().target).toBe('external');
    expect(storage.getItem(BROWSER_LINK_TARGET_STORAGE_KEY)).toBe('external');
  });
});
