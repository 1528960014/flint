import { createStore } from 'zustand/vanilla';

export const DEFAULT_EFFORT_VISUALS_ENABLED = true;
export const EFFORT_VISUALS_STORAGE_KEY = 'openbitfun:appearance:effortVisuals';

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;

function localStorage(): PreferenceStorage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; }
  catch { return undefined; }
}

/**
 * Controller-local appearance preference controlling the fluid capsule effort slider
 * and live reactive composer lighting.
 */
export function createEffortVisualsStore(storage = localStorage()) {
  let enabled = DEFAULT_EFFORT_VISUALS_ENABLED;
  try {
    const value = storage?.getItem(EFFORT_VISUALS_STORAGE_KEY);
    if (value === 'false' || value === '0') enabled = false;
    else if (value === 'true' || value === '1') enabled = true;
  } catch { /* Appearance remains usable when storage is unavailable. */ }

  return createStore<{
    enabled: boolean;
    setEnabled: (enabled: boolean) => void;
  }>((set, get) => ({
    enabled,
    setEnabled: next => {
      const normalized = Boolean(next);
      if (get().enabled === normalized) return;
      try { storage?.setItem(EFFORT_VISUALS_STORAGE_KEY, String(normalized)); }
      catch { /* Keep the in-memory preference if persistence is unavailable. */ }
      set({ enabled: normalized });
    },
  }));
}

export const effortVisualsStore = createEffortVisualsStore();
