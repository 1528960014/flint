import { useEffect, useSyncExternalStore } from 'react';
import { isPrismAppearanceId } from '@/infrastructure/appearance/builtins/prismPalettes';
import {
  usePrismPreferences,
  type PrismPreferences,
} from '@/infrastructure/appearance/flint/prismPreferences';

const VENDOR_ROOT_ATTRS = [
  'data-ag-cs-palette',
  'data-ag-cs-light-preset',
  'data-ag-cs-accent',
  'data-ag-cs-theme',
  'data-ag-cs-ambient',
] as const;

function syncVendorRootAttrs(
  isPrismTheme: boolean,
  appearanceId: string,
  mode: 'dark' | 'light',
  prefs: Pick<PrismPreferences, 'accentTone' | 'ambientAura'>,
): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  if (!isPrismTheme) {
    for (const attr of VENDOR_ROOT_ATTRS) {
      if (root.hasAttribute(attr)) root.removeAttribute(attr);
    }
    return;
  }
  const palette = appearanceId === 'flint-prism-warm' || appearanceId === 'flint-prism-alabaster'
    ? 'warm'
    : 'obsidian';
  const lightPreset = appearanceId === 'flint-prism-alabaster' ? 'alabaster' : 'crystal';
  root.setAttribute('data-ag-cs-palette', palette);
  root.setAttribute('data-ag-cs-light-preset', lightPreset);
  root.setAttribute('data-ag-cs-accent', prefs.accentTone);
  root.setAttribute('data-ag-cs-theme', mode);
  root.setAttribute('data-ag-cs-ambient', prefs.ambientAura ? '1' : '0');
}

interface RootAppearanceSnapshot {
  id: string;
  mode: 'dark' | 'light';
}

const DEFAULT_SNAPSHOT: RootAppearanceSnapshot = Object.freeze({
  id: '',
  mode: 'dark',
});

let cachedSnapshot: RootAppearanceSnapshot = DEFAULT_SNAPSHOT;
const rootListeners = new Set<() => void>();
let rootObserver: MutationObserver | null = null;

function readRootAppearance(): RootAppearanceSnapshot {
  if (typeof document === 'undefined' || !document.documentElement) {
    return DEFAULT_SNAPSHOT;
  }
  const id = document.documentElement.getAttribute('data-openbitfun-appearance') ?? '';
  const rawMode = document.documentElement.getAttribute('data-openbitfun-appearance-mode');
  const mode: 'dark' | 'light' = rawMode === 'light' ? 'light' : 'dark';
  if (cachedSnapshot.id === id && cachedSnapshot.mode === mode) {
    return cachedSnapshot;
  }
  cachedSnapshot = Object.freeze({ id, mode });
  return cachedSnapshot;
}

function subscribeRootAppearance(listener: () => void): () => void {
  rootListeners.add(listener);
  if (typeof document !== 'undefined' && document.documentElement && !rootObserver && typeof MutationObserver !== 'undefined') {
    rootObserver = new MutationObserver(() => {
      const prev = cachedSnapshot;
      const next = readRootAppearance();
      if (next !== prev) {
        rootListeners.forEach(fn => fn());
      }
    });
    rootObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-openbitfun-appearance', 'data-openbitfun-appearance-mode'],
    });
  }
  return () => {
    rootListeners.delete(listener);
    if (rootListeners.size === 0 && rootObserver) {
      rootObserver.disconnect();
      rootObserver = null;
    }
  };
}

export interface PrismSuiteState {
  /** True ONLY when one of the four Flint Prism Optical themes is currently active. */
  isPrismTheme: boolean;
  /** Active Prism theme id when `isPrismTheme` is true. */
  appearanceId: string | undefined;
  /** True when the active theme is dark mode. */
  isDarkMode: boolean;
  /** User preferences for Prism widgets (only applied when `isPrismTheme` is true). */
  prefs: PrismPreferences;
  /** Convenience flags: already gated by `isPrismTheme`. */
  contextVialActive: boolean;
  effortCrystalActive: boolean;
  periodicPickerMode: '2d' | '3d' | 'off';
  mascotActive: boolean;
  wallpaperActive: boolean;
  homeStudioActive: boolean;
  workbenchEnhancerActive: boolean;
  updatePreferences: (patch: Partial<PrismPreferences>) => void;
}

export function usePrismSuite(): PrismSuiteState {
  const rootAppearance = useSyncExternalStore(
    subscribeRootAppearance,
    readRootAppearance,
    readRootAppearance,
  );
  const prefs = usePrismPreferences();
  const isPrismTheme = isPrismAppearanceId(rootAppearance.id);
  const isDarkMode = rootAppearance.mode === 'dark';

  useEffect(() => {
    syncVendorRootAttrs(isPrismTheme, rootAppearance.id, rootAppearance.mode, {
      accentTone: prefs.accentTone,
      ambientAura: prefs.ambientAura,
    });
  }, [isPrismTheme, rootAppearance.id, rootAppearance.mode, prefs.accentTone, prefs.ambientAura]);

  return {
    isPrismTheme,
    appearanceId: isPrismTheme ? rootAppearance.id : undefined,
    isDarkMode,
    prefs,
    contextVialActive: isPrismTheme && prefs.contextVial,
    effortCrystalActive: isPrismTheme && prefs.effortCrystal,
    periodicPickerMode: isPrismTheme ? prefs.periodicPicker : 'off',
    mascotActive: isPrismTheme && prefs.mascot,
    wallpaperActive: isPrismTheme && prefs.wallpaperEnabled,
    homeStudioActive: isPrismTheme && prefs.homeStudio,
    workbenchEnhancerActive: isPrismTheme && prefs.workbenchEnhancer,
    updatePreferences: prefs.updatePreferences,
  };
}
