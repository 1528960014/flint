import { createStore } from 'zustand/vanilla';
import type { PrismTemperature } from '../builtins/prismPalettes';

export const APPEARANCE_PREFERENCES_STORAGE_KEY = 'openbitfun:appearance:preferences';
export const LEGACY_PRISM_PREFERENCES_STORAGE_KEY = 'flint.appearance.prism.prefs.v2';

export const PRISM_ACCENT_TONES = Object.freeze([
  'follow',
  'cobalt',
  'iris',
  'amber',
  'mono',
] as const);

export type PrismAccentTone = typeof PRISM_ACCENT_TONES[number];

export interface UnifiedAppearancePreferences {
  ambientAura: boolean;
  accentTone: PrismAccentTone;
  /** 关闭实时毛玻璃模糊并降低装饰画布帧率，保障高刷屏流畅渲染 */
  reducedBlur: boolean;
  /** 跟随系统时的色温配对偏好：warm = Alabaster ↔ Warm，cool = Crystal ↔ Obsidian */
  preferredTemperature: PrismTemperature;
}

export const DEFAULT_APPEARANCE_PREFERENCES: Readonly<UnifiedAppearancePreferences> = Object.freeze({
  ambientAura: false,
  accentTone: 'follow',
  reducedBlur: true,
  preferredTemperature: 'warm',
});

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;

function getLocalStorage(): PreferenceStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

export function isPrismAccentTone(value: unknown): value is PrismAccentTone {
  return typeof value === 'string' && (PRISM_ACCENT_TONES as readonly string[]).includes(value);
}

export function isPrismTemperature(value: unknown): value is PrismTemperature {
  return value === 'cool' || value === 'warm';
}

function normalizePreferences(
  parsed: Partial<UnifiedAppearancePreferences> | null | undefined,
  fallback: UnifiedAppearancePreferences = { ...DEFAULT_APPEARANCE_PREFERENCES },
): UnifiedAppearancePreferences {
  if (!parsed || typeof parsed !== 'object') return { ...fallback };
  return {
    ambientAura: typeof parsed.ambientAura === 'boolean' ? parsed.ambientAura : fallback.ambientAura,
    accentTone: isPrismAccentTone(parsed.accentTone) ? parsed.accentTone : fallback.accentTone,
    reducedBlur: typeof parsed.reducedBlur === 'boolean' ? parsed.reducedBlur : fallback.reducedBlur,
    preferredTemperature: isPrismTemperature(parsed.preferredTemperature)
      ? parsed.preferredTemperature
      : fallback.preferredTemperature,
  };
}

function readJson(storage: PreferenceStorage | undefined, key: string): Partial<UnifiedAppearancePreferences> | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Partial<UnifiedAppearancePreferences>) : null;
  } catch {
    return null;
  }
}

function readInitialPreferences(storage: PreferenceStorage | undefined): UnifiedAppearancePreferences {
  // 优先读取统一存储键；若不存在则无缝兼容读取旧版 Prism 偏好键
  const unified = readJson(storage, APPEARANCE_PREFERENCES_STORAGE_KEY);
  if (unified) return normalizePreferences(unified);
  const legacy = readJson(storage, LEGACY_PRISM_PREFERENCES_STORAGE_KEY);
  if (legacy) return normalizePreferences(legacy);
  return { ...DEFAULT_APPEARANCE_PREFERENCES };
}

function hasExactPersistedPreferences(
  storage: PreferenceStorage | undefined,
  expected: UnifiedAppearancePreferences,
): boolean {
  const stored = readJson(storage, APPEARANCE_PREFERENCES_STORAGE_KEY);
  if (!stored) return false;
  return stored.ambientAura === expected.ambientAura
    && stored.accentTone === expected.accentTone
    && stored.reducedBlur === expected.reducedBlur
    && stored.preferredTemperature === expected.preferredTemperature;
}

export interface AppearancePreferencesStoreState extends UnifiedAppearancePreferences {
  setAmbientAura: (enabled: boolean) => void;
  setAccentTone: (tone: PrismAccentTone) => void;
  setReducedBlur: (enabled: boolean) => void;
  setPreferredTemperature: (temperature: PrismTemperature) => void;
  updatePreferences: (patch: Partial<UnifiedAppearancePreferences>) => boolean;
  syncFromStorage: () => void;
  reset: () => void;
}

/**
 * 控制器本地统一外观偏好存储（遵循 flowChatWidthStore / effortVisualsStore 约定），
 * 覆盖所有官方内置主题并在 Peer Device Mode 下保持本地安装独立。
 */
export function createAppearancePreferencesStore(storage = getLocalStorage()) {
  const initial = readInitialPreferences(storage);

    const persist = (next: UnifiedAppearancePreferences): boolean => {
      try {
        if (!storage) return false;
        storage.setItem(APPEARANCE_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
        return true;
      } catch {
        /* 存储不可用时保留内存状态，不中断界面操作 */
        return false;
      }
    };

  return createStore<AppearancePreferencesStoreState>((set, get) => {
    const applyPatch = (patch: Partial<UnifiedAppearancePreferences>): boolean => {
      const current = get();
      const base: UnifiedAppearancePreferences = {
        ambientAura: current.ambientAura,
        accentTone: current.accentTone,
        reducedBlur: current.reducedBlur,
        preferredTemperature: current.preferredTemperature,
      };
      const next = normalizePreferences(patch, base);
      const changed = (Object.keys(next) as Array<keyof UnifiedAppearancePreferences>)
        .some(key => next[key] !== base[key]);
      if (!changed && hasExactPersistedPreferences(storage, next)) return true;
      const persisted = persist(next);
      if (changed) set(next);
      return persisted && hasExactPersistedPreferences(storage, next);
    };

    return {
      ...initial,
      setAmbientAura: ambientAura => { applyPatch({ ambientAura }); },
      setAccentTone: accentTone => { applyPatch({ accentTone }); },
      setReducedBlur: reducedBlur => { applyPatch({ reducedBlur }); },
      setPreferredTemperature: preferredTemperature => { applyPatch({ preferredTemperature }); },
      updatePreferences: applyPatch,
      syncFromStorage: () => {
        const next = readInitialPreferences(storage);
        const current = get();
        const changed = (Object.keys(next) as Array<keyof UnifiedAppearancePreferences>)
          .some(key => next[key] !== current[key]);
        if (changed) set(next);
      },
      reset: () => {
        const next = { ...DEFAULT_APPEARANCE_PREFERENCES };
        persist(next);
        set(next);
      },
    };
  });
}

export const appearancePreferencesStore = createAppearancePreferencesStore();
