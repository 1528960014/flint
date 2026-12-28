import { useSyncExternalStore } from 'react';
import { createLogger } from '@/shared/utils/logger';
import type { PrismTemperature } from '../builtins/prismPalettes';
import {
  APPEARANCE_PREFERENCES_STORAGE_KEY,
  DEFAULT_APPEARANCE_PREFERENCES,
  LEGACY_PRISM_PREFERENCES_STORAGE_KEY,
  PRISM_ACCENT_TONES,
  appearancePreferencesStore,
  isPrismAccentTone,
  isPrismTemperature,
  type PrismAccentTone,
} from '../preferences/appearancePreferencesStore';

const log = createLogger('PrismPreferences');

export { PRISM_ACCENT_TONES, type PrismAccentTone, type PrismTemperature };

export const PRISM_PERIODIC_PICKER_MODES = Object.freeze([
  '2d',
  '3d',
  'off',
] as const);

export type PrismPeriodicPickerMode = typeof PRISM_PERIODIC_PICKER_MODES[number];

export const PRISM_HABITAT_MODES = Object.freeze([
  'auto',
  'lamp',
  'lantern',
  'candle',
  'campfire',
  'crystal',
  'starjar',
  'cactus',
  'hourglass',
  'coffee',
  'books',
  'vinyl',
] as const);

export type PrismHabitatMode = typeof PRISM_HABITAT_MODES[number];

const PRISM_HABITAT_LABELS: Readonly<Record<PrismHabitatMode, string>> = Object.freeze({
  auto: '自动轮换', lamp: '台灯', lantern: '提灯', candle: '蜡烛',
  campfire: '篝火', crystal: '水晶', starjar: '星星瓶', cactus: '仙人掌',
  hourglass: '沙漏', coffee: '咖啡', books: '书堆', vinyl: '黑胶唱片',
});
export { PRISM_HABITAT_LABELS };

export const PRISM_ACCENT_TONE_SWATCHES: Readonly<Record<PrismAccentTone, string>> = Object.freeze({
  follow: 'conic-gradient(from 210deg, #5e92f3, #a884f8, #e08e45, #ab4616, #5e92f3)',
  cobalt: '#5e92f3',
  iris: '#a884f8',
  amber: '#e08e45',
  mono: 'linear-gradient(135deg, #dfe3ea 0%, #607089 100%)',
});

export interface PrismPreferences {
  ambientAura: boolean;
  accentTone: PrismAccentTone;
  /** 关闭实时毛玻璃模糊并降低装饰画布帧率，保障高刷屏流畅渲染 */
  reducedBlur: boolean;
  /** 跟随系统时的同色温配对偏好 */
  preferredTemperature: PrismTemperature;
  /** Ch13: 512K physical context liquid vial & dual-window quota popover */
  contextVial: boolean;
  /** Ch14: Starfield / cut-crystal reasoning effort slider */
  effortCrystal: boolean;
  /** Ch8: Periodic model picker ('2d' default | '3d' keyboard | 'off') */
  periodicPicker: PrismPeriodicPickerMode;
  /** Ch10: Dual pixel mascot rig & day/night props above composer */
  mascot: boolean;
  /** Ch10: Corner habitat prop mode ('auto' by time-of-day, or a pinned prop) */
  habitatMode: PrismHabitatMode;
  /** Ch7: Custom static / video wallpaper (Beta, default off) */
  wallpaperEnabled: boolean;
  wallpaperOpacity: number;
  wallpaperBlur: number;
  wallpaperScrim: number;
  /** Ch12: Studio home dashboard & subtle glyph ripple matrix */
  homeStudio: boolean;
  /** Ch15: Long code fold, sticky header, prompt outline & Alt+Up/Down jump */
  workbenchEnhancer: boolean;
}

const STORAGE_KEY = LEGACY_PRISM_PREFERENCES_STORAGE_KEY;
const AURA_ATTR = 'data-flint-prism-aura';
const ACCENT_ATTR = 'data-flint-prism-accent';
const WALLPAPER_ATTR = 'data-flint-prism-wallpaper';
const REDUCED_BLUR_ATTR = 'data-flint-prism-reduced-blur';

export const DEFAULT_PRISM_PREFERENCES: Readonly<PrismPreferences> = Object.freeze({
  ambientAura: DEFAULT_APPEARANCE_PREFERENCES.ambientAura,
  accentTone: DEFAULT_APPEARANCE_PREFERENCES.accentTone,
  reducedBlur: DEFAULT_APPEARANCE_PREFERENCES.reducedBlur,
  preferredTemperature: DEFAULT_APPEARANCE_PREFERENCES.preferredTemperature,
  contextVial: false,
  effortCrystal: false,
  periodicPicker: 'off',
  mascot: false,
  habitatMode: 'auto',
  wallpaperEnabled: false,
  wallpaperOpacity: 0.42,
  wallpaperBlur: 2,
  wallpaperScrim: 0.46,
  homeStudio: false,
  workbenchEnhancer: false,
});

function isPrismPeriodicPickerMode(value: unknown): value is PrismPeriodicPickerMode {
  return typeof value === 'string' && (PRISM_PERIODIC_PICKER_MODES as readonly string[]).includes(value);
}

function isPrismHabitatMode(value: unknown): value is PrismHabitatMode {
  return typeof value === 'string' && (PRISM_HABITAT_MODES as readonly string[]).includes(value);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function readStoredWidgetPreferences(): PrismPreferences {
  const unified = appearancePreferencesStore.getState();
  const base: PrismPreferences = {
    ...DEFAULT_PRISM_PREFERENCES,
    ambientAura: unified.ambientAura,
    accentTone: unified.accentTone,
    reducedBlur: unified.reducedBlur,
    preferredTemperature: unified.preferredTemperature,
  };
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') {
    return base;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<PrismPreferences> | null;
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      ...base,
      contextVial: typeof parsed.contextVial === 'boolean' ? parsed.contextVial : base.contextVial,
      effortCrystal: typeof parsed.effortCrystal === 'boolean' ? parsed.effortCrystal : base.effortCrystal,
      periodicPicker: isPrismPeriodicPickerMode(parsed.periodicPicker) ? parsed.periodicPicker : base.periodicPicker,
      mascot: typeof parsed.mascot === 'boolean' ? parsed.mascot : base.mascot,
      habitatMode: isPrismHabitatMode(parsed.habitatMode) ? parsed.habitatMode : base.habitatMode,
      wallpaperEnabled: typeof parsed.wallpaperEnabled === 'boolean' ? parsed.wallpaperEnabled : base.wallpaperEnabled,
      wallpaperOpacity: clampNumber(parsed.wallpaperOpacity, 0.1, 1, base.wallpaperOpacity),
      wallpaperBlur: clampNumber(parsed.wallpaperBlur, 0, 24, base.wallpaperBlur),
      wallpaperScrim: clampNumber(parsed.wallpaperScrim, 0, 0.9, base.wallpaperScrim),
      homeStudio: typeof parsed.homeStudio === 'boolean' ? parsed.homeStudio : base.homeStudio,
      workbenchEnhancer: typeof parsed.workbenchEnhancer === 'boolean' ? parsed.workbenchEnhancer : base.workbenchEnhancer,
    };
  } catch {
    return base;
  }
}

let currentPreferences: PrismPreferences = Object.freeze(readStoredWidgetPreferences());
const listeners = new Set<() => void>();
let listenersBound = false;

/**
 * 将统一外观微调属性应用到根节点，对所有官方内置主题自然生效。
 */
export function applyPrismPreferencesToRoot(prefs: PrismPreferences = currentPreferences): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  root.setAttribute(AURA_ATTR, prefs.ambientAura ? 'on' : 'off');
  root.setAttribute(ACCENT_ATTR, prefs.accentTone);
  root.setAttribute(WALLPAPER_ATTR, prefs.wallpaperEnabled ? 'on' : 'off');
  root.setAttribute(REDUCED_BLUR_ATTR, prefs.reducedBlur ? 'on' : 'off');
  root.style.setProperty('--prism-wallpaper-scrim', String(prefs.wallpaperScrim));
}

function emit(): void {
  listeners.forEach(listener => listener());
}

function syncFromUnifiedStore(): void {
  const unified = appearancePreferencesStore.getState();
  const next: PrismPreferences = {
    ...currentPreferences,
    ambientAura: unified.ambientAura,
    accentTone: unified.accentTone,
    reducedBlur: unified.reducedBlur,
    preferredTemperature: unified.preferredTemperature,
  };
  const changed = next.ambientAura !== currentPreferences.ambientAura
    || next.accentTone !== currentPreferences.accentTone
    || next.reducedBlur !== currentPreferences.reducedBlur
    || next.preferredTemperature !== currentPreferences.preferredTemperature;
  if (!changed) return;
  currentPreferences = Object.freeze(next);
  applyPrismPreferencesToRoot(currentPreferences);
  emit();
}

function extractWidgetPreferences(prefs: PrismPreferences) {
  return {
    contextVial: prefs.contextVial,
    effortCrystal: prefs.effortCrystal,
    periodicPicker: prefs.periodicPicker,
    mascot: prefs.mascot,
    habitatMode: prefs.habitatMode,
    wallpaperEnabled: prefs.wallpaperEnabled,
    wallpaperOpacity: prefs.wallpaperOpacity,
    wallpaperBlur: prefs.wallpaperBlur,
    wallpaperScrim: prefs.wallpaperScrim,
    homeStudio: prefs.homeStudio,
    workbenchEnhancer: prefs.workbenchEnhancer,
  };
}

function ensureListeners(): void {
  if (listenersBound) return;
  listenersBound = true;
  appearancePreferencesStore.subscribe(syncFromUnifiedStore);
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', event => {
      if (event.key === APPEARANCE_PREFERENCES_STORAGE_KEY) {
        appearancePreferencesStore.getState().syncFromStorage();
        currentPreferences = Object.freeze(readStoredWidgetPreferences());
        applyPrismPreferencesToRoot(currentPreferences);
        emit();
      } else if (event.key === STORAGE_KEY) {
        // 旧键仅托管小组件配置，禁止把旧快照里的 4 项共享偏好反向覆盖到统一键
        currentPreferences = Object.freeze(readStoredWidgetPreferences());
        applyPrismPreferencesToRoot(currentPreferences);
        emit();
      }
    });
  }
}

function persist(next: PrismPreferences): boolean {
  // 先更新本地快照，避免统一存储同步回调重复触发 emit
  currentPreferences = Object.freeze(next);
  const unifiedPersisted = appearancePreferencesStore.getState().updatePreferences({
    ambientAura: next.ambientAura,
    accentTone: next.accentTone,
    reducedBlur: next.reducedBlur,
    preferredTemperature: next.preferredTemperature,
  });
  applyPrismPreferencesToRoot(currentPreferences);
  let persisted = unifiedPersisted;
  if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
    if (unifiedPersisted) {
      try {
        // 仅在统一新键成功落盘且回读相符后才裁剪旧键，防止损坏统一键写入失败时误丢旧共享偏好
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(extractWidgetPreferences(currentPreferences)));
      } catch (error) {
        persisted = false;
        log.warn('Failed to persist prism preferences to localStorage', error);
      }
    }
  }
  emit();
  return persisted;
}

export function getPrismPreferences(): PrismPreferences {
  syncFromUnifiedStore();
  return currentPreferences;
}

export function updatePrismPreferences(patch: Partial<PrismPreferences>): void {
  ensureListeners();
  const base = getPrismPreferences();
  const next: PrismPreferences = {
    ...base,
    ...patch,
    accentTone: patch.accentTone !== undefined && isPrismAccentTone(patch.accentTone)
      ? patch.accentTone
      : base.accentTone,
    preferredTemperature: patch.preferredTemperature !== undefined && isPrismTemperature(patch.preferredTemperature)
      ? patch.preferredTemperature
      : base.preferredTemperature,
    periodicPicker: patch.periodicPicker !== undefined && isPrismPeriodicPickerMode(patch.periodicPicker)
      ? patch.periodicPicker
      : base.periodicPicker,
    habitatMode: patch.habitatMode !== undefined && isPrismHabitatMode(patch.habitatMode)
      ? patch.habitatMode
      : base.habitatMode,
    wallpaperOpacity: patch.wallpaperOpacity !== undefined
      ? clampNumber(patch.wallpaperOpacity, 0.1, 1, base.wallpaperOpacity)
      : base.wallpaperOpacity,
    wallpaperBlur: patch.wallpaperBlur !== undefined
      ? clampNumber(patch.wallpaperBlur, 0, 24, base.wallpaperBlur)
      : base.wallpaperBlur,
    wallpaperScrim: patch.wallpaperScrim !== undefined
      ? clampNumber(patch.wallpaperScrim, 0, 0.9, base.wallpaperScrim)
      : base.wallpaperScrim,
  };
  const changed = (Object.keys(next) as Array<keyof PrismPreferences>).some(
    key => next[key] !== base[key],
  );
  if (!changed) return;
  persist(next);
}

export function setPrismAmbientAura(enabled: boolean): void {
  updatePrismPreferences({ ambientAura: enabled });
}

export function setPrismAccentTone(tone: PrismAccentTone): void {
  updatePrismPreferences({ accentTone: tone });
}

export function setPrismReducedBlur(enabled: boolean): void {
  updatePrismPreferences({ reducedBlur: enabled });
}

export function setPrismPreferredTemperature(temperature: PrismTemperature): void {
  updatePrismPreferences({ preferredTemperature: temperature });
}

export function resetPrismPreferences(): void {
  ensureListeners();
  appearancePreferencesStore.getState().reset();
  persist({ ...DEFAULT_PRISM_PREFERENCES });
}

export function subscribePrismPreferences(listener: () => void): () => void {
  ensureListeners();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePrismPreferences(): PrismPreferences & {
  setAmbientAura: (enabled: boolean) => void;
  setAccentTone: (tone: PrismAccentTone) => void;
  setReducedBlur: (enabled: boolean) => void;
  setPreferredTemperature: (temperature: PrismTemperature) => void;
  updatePreferences: (patch: Partial<PrismPreferences>) => void;
} {
  const snapshot = useSyncExternalStore(
    subscribePrismPreferences,
    getPrismPreferences,
    getPrismPreferences,
  );
  return {
    ...snapshot,
    setAmbientAura: setPrismAmbientAura,
    setAccentTone: setPrismAccentTone,
    setReducedBlur: setPrismReducedBlur,
    setPreferredTemperature: setPrismPreferredTemperature,
    updatePreferences: updatePrismPreferences,
  };
}
