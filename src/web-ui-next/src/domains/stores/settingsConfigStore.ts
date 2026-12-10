import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { daemonSdk, type AcpAuthStatus, type ModelConfigSummary } from '@/daemon-sdk';
import { persistModelEnabled, persistProvider, readProviderSummaries, type ProviderConfigEntry } from './modelConfigPersistence';
import { domainEventBus } from '@/domains/events/domainEventBus';
import {
  BUILTIN_SKINS,
  FLINT_OBSIDIAN_ID,
  parseSkin,
  projectSkinToDocument,
  readBootstrapAppearanceSnapshot,
  SkinValidationError,
  type AppearanceMode,
  type FlintSkin,
  type SkinFormat,
} from '@/tokens';
import {
  applyTypographyToDocument,
  computeTargetMode,
  normalizeLocale,
  persistConfigSafe,
  readLocalCustomSkins,
  resolveSkinById,
  slugifySkinId,
  writeLocalCustomSkins,
  type AppearancePreference,
  type FontPresetId,
  type FontSizeScale,
  type ReducedMotionPreference,
  type SupportedLocale,
} from './settingsConfigHelpers';

export type {
  AppearancePreference,
  FontPresetId,
  FontSizeScale,
  ReducedMotionPreference,
  SupportedLocale,
};

export type { ProviderConfigEntry } from './modelConfigPersistence';

export interface ImportedSkinResult {
  skinId: string;
  skin: FlintSkin;
  format: SkinFormat;
}

export interface FontPreferencesPatch {
  fontPreset?: FontPresetId;
  cjkWeightLock?: boolean;
  fontSizeScale?: FontSizeScale;
}

export interface SettingsConfigStoreState {
  skinId: string;
  appearancePreference: AppearancePreference;
  resolvedMode: AppearanceMode;
  customSkinsById: Record<string, FlintSkin>;
  fontPreset: FontPresetId;
  cjkWeightLock: boolean;
  fontSizeScale: FontSizeScale;
  locale: SupportedLocale;
  reducedMotion: ReducedMotionPreference;
  sendOnEnter: boolean;
  defaultModelId: string | null;
  modelConfigs: ModelConfigSummary[];
  providersById: Record<string, ProviderConfigEntry>;
  acpAuthStatus: AcpAuthStatus | null;
  uiTrack: 'next' | 'legacy';
  dirtySections: Record<string, boolean>;
  loading: boolean;
  saving: boolean;
  error: string | null;
  importError: string | null;

  hydrate: (signal?: AbortSignal) => Promise<void>;
  selectSkin: (skinId: string, persist?: boolean) => Promise<void>;
  setAppearancePreference: (pref: AppearancePreference, persist?: boolean) => Promise<void>;
  importSkinJson: (jsonText: string, fallbackName?: string) => Promise<ImportedSkinResult>;
  removeCustomSkin: (skinId: string) => Promise<void>;
  clearImportError: () => void;
  setFontPreferences: (patch: FontPreferencesPatch, persist?: boolean) => Promise<void>;
  setLocale: (locale: SupportedLocale, persist?: boolean) => Promise<void>;
  setReducedMotion: (pref: ReducedMotionPreference, persist?: boolean) => Promise<void>;
  setSendOnEnter: (enabled: boolean, persist?: boolean) => Promise<void>;
  setDefaultModel: (modelId: string, persist?: boolean) => Promise<void>;
  toggleModelEnabled: (modelId: string, enabled: boolean) => Promise<void>;
  saveProviderConfig: (entry: ProviderConfigEntry) => Promise<void>;
  setSectionDirty: (sectionId: string, dirty: boolean) => void;
  hasDirtySections: () => boolean;
  clearDirtySections: () => void;
  reset: () => void;
}

function buildDefaultState(fromBootstrap: boolean) {
  const snap = fromBootstrap
    ? readBootstrapAppearanceSnapshot()
    : { id: FLINT_OBSIDIAN_ID, mode: 'dark' as AppearanceMode, locale: 'zh-CN' };
  return {
    skinId: Object.hasOwn(BUILTIN_SKINS, snap.id) ? snap.id : (snap.mode === 'light' ? 'flint-paper' : FLINT_OBSIDIAN_ID),
    appearancePreference: snap.mode as AppearancePreference,
    resolvedMode: snap.mode,
    customSkinsById: fromBootstrap ? readLocalCustomSkins() : ({} as Record<string, FlintSkin>),
    fontPreset: 'harmony' as FontPresetId,
    cjkWeightLock: true,
    fontSizeScale: 'default' as FontSizeScale,
    locale: normalizeLocale(snap.locale),
    reducedMotion: 'system' as ReducedMotionPreference,
    sendOnEnter: true,
    defaultModelId: null as string | null,
    modelConfigs: [] as ModelConfigSummary[],
    providersById: {} as Record<string, ProviderConfigEntry>,
    acpAuthStatus: null as AcpAuthStatus | null,
    uiTrack: 'next' as const,
    dirtySections: {} as Record<string, boolean>,
    loading: false,
    saving: false,
    error: null as string | null,
    importError: null as string | null,
  };
}

export const useSettingsConfigStore = create<SettingsConfigStoreState>()(
  subscribeWithSelector((set, get) => ({
    ...buildDefaultState(true),

    async hydrate(signal?: AbortSignal) {
      set({ loading: true, error: null });
      try {
        const [allConfig, lang, models, acpStatus] = await Promise.all([
          daemonSdk.config.getAll(signal),
          daemonSdk.config.getCurrentLanguage(signal).catch(() => get().locale),
          daemonSdk.chat.getModelConfigs(signal).catch(() => [] as ModelConfigSummary[]),
          daemonSdk.acp.getAuthStatus(signal).catch(() => null as AcpAuthStatus | null),
        ]);
        if (signal?.aborted) return;

        const cur = get();
        const appearance = (allConfig.appearance ?? {}) as Record<string, unknown>;
        const typography = (appearance.typography ?? {}) as Record<string, unknown>;
        const chatCfg = (allConfig.chat ?? {}) as Record<string, unknown>;
        const ai = (allConfig.ai ?? {}) as Record<string, unknown>;
        const defaultModels = (ai.default_models ?? {}) as Record<string, unknown>;
        const locale = normalizeLocale(typeof lang === 'string' ? lang : cur.locale);
        const rawSkinChoice =
          typeof appearance.skinId === 'string' && appearance.skinId.trim()
            ? appearance.skinId.trim()
            : typeof appearance.selection === 'string' && appearance.selection.trim()
              ? appearance.selection.trim()
              : cur.skinId;
        const skinId =
          Object.hasOwn(BUILTIN_SKINS, rawSkinChoice) || Object.hasOwn(cur.customSkinsById, rawSkinChoice)
            ? rawSkinChoice
            : cur.skinId;
        const appearancePreference: AppearancePreference =
          appearance.mode === 'light' || appearance.mode === 'dark' || appearance.mode === 'system'
            ? appearance.mode
            : appearance.selection === 'system' ? 'system' : cur.appearancePreference;
        const rawPreset = typography.fontPreset ?? appearance.fontPreset;
        const fontPreset: FontPresetId =
          rawPreset === 'harmony' || rawPreset === 'system' || rawPreset === 'editorial'
            ? rawPreset
            : cur.fontPreset;
        const rawLock = typography.cjkWeightLock ?? appearance.cjkWeightLock;
        const cjkWeightLock = typeof rawLock === 'boolean' ? rawLock : cur.cjkWeightLock;
        const rawScale = typography.fontSizeScale ?? appearance.fontSizeScale;
        const fontSizeScale: FontSizeScale =
          rawScale === 'compact' || rawScale === 'default' || rawScale === 'comfortable'
            ? rawScale
            : cur.fontSizeScale;
        const reducedMotion: ReducedMotionPreference =
          appearance.reducedMotion === 'system' ||
          appearance.reducedMotion === 'reduce' ||
          appearance.reducedMotion === 'no-preference'
            ? appearance.reducedMotion
            : cur.reducedMotion;
        const sendOnEnter =
          typeof chatCfg.sendOnEnter === 'boolean' ? chatCfg.sendOnEnter : cur.sendOnEnter;
        const defaultModelId =
          typeof defaultModels.primary === 'string'
            ? defaultModels.primary
            : typeof ai.defaultModelId === 'string'
              ? ai.defaultModelId
              : (models.find(m => m.enabled !== false)?.id ?? cur.defaultModelId);

        const activeSkin = resolveSkinById(skinId, cur.customSkinsById);
        const resolvedMode = computeTargetMode(activeSkin, appearancePreference);
        projectSkinToDocument(activeSkin, resolvedMode);
        applyTypographyToDocument(fontPreset, cjkWeightLock, fontSizeScale);
        if (typeof document !== 'undefined' && document.documentElement) {
          document.documentElement.lang = locale;
          document.documentElement.setAttribute('data-flint-reduced-motion', reducedMotion);
        }

        set({
          providersById: readProviderSummaries(ai.providers),
          skinId,
          appearancePreference,
          resolvedMode,
          fontPreset,
          cjkWeightLock,
          fontSizeScale,
          reducedMotion,
          sendOnEnter,
          locale,
          defaultModelId,
          modelConfigs: models,
          acpAuthStatus: acpStatus,
          loading: false,
          error: null,
        });
      } catch (error) {
        if (signal?.aborted) return;
        set({ loading: false, error: error instanceof Error ? error.message : String(error) });
      }
    },

    async selectSkin(skinId: string, persist = true) {
      const state = get();
      const skin = resolveSkinById(skinId, state.customSkinsById);
      // Picking a swatch should actually show its advertised colors, even if the
      // previously selected skin was in the opposite mode.
      const resolvedMode = skin.appearance;
      projectSkinToDocument(skin, resolvedMode);
      set({ skinId, appearancePreference: resolvedMode, resolvedMode, importError: null });
      if (persist) {
        await persistConfigSafe('appearance.skinId', skinId);
        await persistConfigSafe('appearance.mode', resolvedMode);
        await persistConfigSafe('appearance.selection', resolvedMode === 'light' ? 'flint-paper' : FLINT_OBSIDIAN_ID);
      }
    },

    async setAppearancePreference(pref: AppearancePreference, persist = true) {
      const state = get();
      const skin = resolveSkinById(state.skinId, state.customSkinsById);
      const resolvedMode = computeTargetMode(skin, pref);
      projectSkinToDocument(skin, resolvedMode);
      set({ appearancePreference: pref, resolvedMode });
      if (persist) {
        await persistConfigSafe('appearance.mode', pref);
        await persistConfigSafe('appearance.selection', pref === 'system' ? 'system' : resolvedMode === 'light' ? 'flint-paper' : FLINT_OBSIDIAN_ID);
      }
    },

    async importSkinJson(jsonText: string, fallbackName = 'Imported Skin') {
      try {
        const parsed = parseSkin(jsonText, fallbackName);
        const skinId = slugifySkinId(parsed.skin.name);
        const customSkinsById = { ...get().customSkinsById, [skinId]: parsed.skin };
        writeLocalCustomSkins(customSkinsById);
        const resolvedMode = computeTargetMode(parsed.skin, get().appearancePreference);
        projectSkinToDocument(parsed.skin, resolvedMode);
        set({ customSkinsById, skinId, resolvedMode, importError: null });
        await persistConfigSafe('appearance.skinId', skinId);
        return { skinId, skin: parsed.skin, format: parsed.format };
      } catch (error) {
        const importError =
          error instanceof SkinValidationError
            ? `皮肤校验失败 (${error.code}${error.path ? `: ${error.path}` : ''})`
            : error instanceof Error
              ? error.message
              : String(error);
        set({ importError });
        throw error;
      }
    },

    async removeCustomSkin(skinId: string) {
      const state = get();
      if (!state.customSkinsById[skinId]) return;
      const customSkinsById = { ...state.customSkinsById };
      delete customSkinsById[skinId];
      writeLocalCustomSkins(customSkinsById);
      const fallbackNeeded = state.skinId === skinId;
      const nextSkinId = fallbackNeeded ? FLINT_OBSIDIAN_ID : state.skinId;
      const nextSkin = resolveSkinById(nextSkinId, customSkinsById);
      const resolvedMode = computeTargetMode(nextSkin, state.appearancePreference);
      if (fallbackNeeded) projectSkinToDocument(nextSkin, resolvedMode);
      set({ customSkinsById, skinId: nextSkinId, resolvedMode });
      if (fallbackNeeded) await persistConfigSafe('appearance.skinId', nextSkinId);
    },

    clearImportError: () => set({ importError: null }),

    async setFontPreferences(patch: FontPreferencesPatch, persist = true) {
      const state = get();
      const fontPreset = patch.fontPreset ?? state.fontPreset;
      const cjkWeightLock = patch.cjkWeightLock ?? state.cjkWeightLock;
      const fontSizeScale = patch.fontSizeScale ?? state.fontSizeScale;
      applyTypographyToDocument(fontPreset, cjkWeightLock, fontSizeScale);
      set({ fontPreset, cjkWeightLock, fontSizeScale });
      if (persist) {
        await persistConfigSafe('appearance.typography', { fontPreset, cjkWeightLock, fontSizeScale });
      }
    },

    async setLocale(locale: SupportedLocale, persist = true) {
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.lang = locale;
      }
      set({ locale });
      if (persist) await daemonSdk.config.setI18nConfig(locale).catch(error => {
        set({ error: error instanceof Error ? error.message : String(error) });
        domainEventBus.emit('toast:push', { tone: 'warning', title: '未能保存语言设置' });
      });
    },

    async setReducedMotion(pref: ReducedMotionPreference, persist = true) {
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute('data-flint-reduced-motion', pref);
      }
      set({ reducedMotion: pref });
      if (persist) await persistConfigSafe('appearance.reducedMotion', pref);
    },

    async setSendOnEnter(enabled: boolean, persist = true) {
      set({ sendOnEnter: enabled });
      if (persist) await persistConfigSafe('chat.sendOnEnter', enabled);
    },

    async setDefaultModel(modelId: string, persist = true) {
      try {
        if (persist) await daemonSdk.config.set({ path: 'ai.default_models.primary', value: modelId });
        set({ defaultModelId: modelId, error: null });
      } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) });
      }
    },

    async toggleModelEnabled(modelId: string, enabled: boolean) {
      try {
        await persistModelEnabled(modelId, enabled);
        set(state => ({
          modelConfigs: state.modelConfigs.map(m => (m.id === modelId ? { ...m, enabled } : m)),
          error: null,
        }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) });
      }
    },

    async saveProviderConfig(entry: ProviderConfigEntry) {
      set({ saving: true, error: null });
      try {
        await persistProvider(entry);
        set(state => ({
          providersById: { ...state.providersById, [entry.provider]: { ...entry, apiKey: '' } },
          saving: false,
        }));
        get().setSectionDirty('models', false);
      } catch (error) {
        set({ saving: false, error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    },

    setSectionDirty(sectionId: string, dirty: boolean) {
      set(state => {
        const next = { ...state.dirtySections };
        if (dirty) next[sectionId] = true;
        else delete next[sectionId];
        return { dirtySections: next };
      });
      domainEventBus.emit('settings:dirtyChanged', { sectionId, dirty });
    },

    hasDirtySections: () => Object.values(get().dirtySections).some(Boolean),

    clearDirtySections() {
      const prev = Object.keys(get().dirtySections);
      set({ dirtySections: {} });
      for (const sectionId of prev) {
        domainEventBus.emit('settings:dirtyChanged', { sectionId, dirty: false });
      }
    },

    reset: () => set(buildDefaultState(false)),
  })),
);

export const selectActiveSkin = (state: SettingsConfigStoreState): FlintSkin =>
  resolveSkinById(state.skinId, state.customSkinsById);

export function selectAllSkins(
  state: SettingsConfigStoreState,
): Array<{ id: string; skin: FlintSkin; builtin: boolean }> {
  return [
    ...Object.entries(BUILTIN_SKINS).map(([id, skin]) => ({ id, skin, builtin: true })),
    ...Object.entries(state.customSkinsById).map(([id, skin]) => ({ id, skin, builtin: false })),
  ];
}
