import { daemonSdk } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import {
  BUILTIN_SKINS,
  FLINT_OBSIDIAN_SKIN,
  resolveSkinMode,
  parseSkin,
  type AppearanceMode,
  type FlintSkin,
} from '@/tokens';

export type AppearancePreference = 'system' | AppearanceMode;
export type FontPresetId = 'harmony' | 'system' | 'editorial';
export type FontSizeScale = 'compact' | 'default' | 'comfortable';
export type SupportedLocale = 'zh-CN' | 'en-US' | 'zh-TW';
export type ReducedMotionPreference = 'system' | 'reduce' | 'no-preference';

const CUSTOM_SKINS_STORAGE_KEY = 'flint.ui-next.customSkins';
const FONT_SCALE_PX: Readonly<Record<FontSizeScale, string>> = {
  compact: '13px',
  default: '14px',
  comfortable: '15px',
};
const FONT_STACK_BY_PRESET: Readonly<Record<FontPresetId, string>> = {
  harmony:
    '"OpenBitFun HarmonyOS Sans SC", "Flint Platform Chinese", "Noto Sans SC", system-ui, "Microsoft YaHei UI", sans-serif',
  system:
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Flint Platform Chinese", "Segoe UI", system-ui, sans-serif',
  editorial:
    '"Inter", "Flint Platform Chinese", "Noto Sans SC", "Segoe UI", system-ui, sans-serif',
};

export const detectSystemMode = (): AppearanceMode =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-color-scheme: light)').matches
    ? 'light'
    : 'dark';

export function readLocalCustomSkins(): Record<string, FlintSkin> {
  try {
    const raw =
      typeof window !== 'undefined' ? window.localStorage?.getItem(CUSTOM_SKINS_STORAGE_KEY) : null;
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const skins: Record<string, FlintSkin> = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [id, candidate] of Object.entries(parsed)) {
        if (!id.startsWith('custom-')) continue;
        try { skins[id] = parseSkin(JSON.stringify(candidate)).skin; }
        catch { /* Keep the original storage record; never render an invalid palette. */ }
      }
    }
    return skins;
  } catch {
    return {};
  }
}

export function writeLocalCustomSkins(skins: Record<string, FlintSkin>): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem(CUSTOM_SKINS_STORAGE_KEY, JSON.stringify(skins));
    }
  } catch {
    // Ignore storage errors.
  }
}

export function normalizeLocale(raw: string | undefined): SupportedLocale {
  if (raw === 'en-US' || raw === 'zh-TW' || raw === 'zh-CN') return raw;
  if (raw?.toLowerCase().startsWith('en')) return 'en-US';
  if (raw?.toLowerCase().includes('tw') || raw?.toLowerCase().includes('hk')) return 'zh-TW';
  return 'zh-CN';
}

export function applyTypographyToDocument(
  preset: FontPresetId,
  cjkWeightLock: boolean,
  scale: FontSizeScale,
): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  root.setAttribute('data-flint-font-preset', preset);
  root.setAttribute('data-flint-cjk-weight-lock', cjkWeightLock ? 'on' : 'off');
  root.setAttribute('data-flint-font-scale', scale);
  const stack = cjkWeightLock
    ? FONT_STACK_BY_PRESET[preset]
    : FONT_STACK_BY_PRESET[preset].replace('"Flint Platform Chinese", ', '');
  root.style.setProperty('--flint-font-sans', stack);
  root.style.setProperty('--flint-font-size-base', FONT_SCALE_PX[scale]);
}

export const slugifySkinId = (name: string): string =>
  `custom-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'skin'}`;

export const resolveSkinById = (skinId: string, custom: Record<string, FlintSkin>): FlintSkin =>
  BUILTIN_SKINS[skinId] ?? custom[skinId] ?? FLINT_OBSIDIAN_SKIN;

export const computeTargetMode = (skin: FlintSkin, pref: AppearancePreference): AppearanceMode =>
  resolveSkinMode(skin, pref === 'system' ? detectSystemMode() : pref);

export const persistConfigSafe = (path: string, value: unknown): Promise<void> =>
  daemonSdk.config.set({ path, value }).catch(() => {
    domainEventBus.emit('toast:push', {
      tone: 'warning', title: '此设置仅在本次运行生效', description: '未能保存到flint-daemon。',
    });
  });
