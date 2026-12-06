 

import { configManager } from './ConfigManager';
import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import { createLogger } from '@/shared/utils/logger';
import { getActiveSurfaceScope, isSurfaceChangedError, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import type { VoiceInputSettings } from '../types';

const log = createLogger('AIExperienceConfig');

/** A quick action item shown in the post-coding actions menu. */
export interface QuickAction {
  id: string;
  label: string;
  prompt: string;
  enabled: boolean;
}

export interface AIExperienceSettings {
  enable_session_title_generation: boolean;
  /** Flashgrep-backed accelerated workspace search for local workspaces. */
  enable_workspace_search: boolean;
  /** Local speech-to-text settings for the chat composer. */
  voice_input: VoiceInputSettings;
  /** User-defined quick actions shown in the post-coding actions menu. */
  quick_actions?: QuickAction[];
  /** Absent on older execution hosts; their commit co-author policy is not configurable. */
  enable_git_commit_coauthor?: boolean;
  /** Absent on older execution hosts, which never offer next-input suggestions. */
  enable_prompt_suggestion?: boolean;
  /** Absent on older execution hosts, which have no desktop cards. */
  enable_desktop_cards?: boolean;
  /** Default scene-graph character pack id for assistant avatars. */
  assistant_character_pack?: string;
  /** Default scene-graph character pack id for subagent cards and avatars. */
  subagent_character_pack?: string;
}

export type AIExperienceSettingsPatch = Partial<Omit<AIExperienceSettings, 'voice_input'>> & {
  voice_input?: Partial<VoiceInputSettings>;
};

const CONFIG_PATH = 'app.ai_experience';

type PersistedAIExperienceSettings = AIExperienceSettings & {
  /** Retired visual mode setting from older builds. */
  enable_visual_mode?: unknown;
};

export const DEFAULT_QUICK_ACTIONS: QuickAction[] = [
  {
    id: 'commit',
    label: 'Commit',
    prompt: 'Commit all current code changes',
    enabled: true,
  },
  {
    id: 'create_pr',
    label: 'Create PR',
    prompt: 'Create a Pull Request for the current branch',
    enabled: true,
  },
];

const defaultSettings: AIExperienceSettings = {
  enable_session_title_generation: true,
  enable_workspace_search: false,
  voice_input: {
    enabled: true,
    provider: 'local',
    model_id: 'sensevoice-small-int8',
    default_language: 'auto',
    max_recording_seconds: 60,
    microphone_device_id: '',
    download_source: 'auto',
    shortcut_code: 'ControlRight',
    cloud_base_url: 'https://api.siliconflow.cn/v1',
    cloud_api_key: '',
    cloud_model_id: 'FunAudioLLM/SenseVoiceSmall',
    correction_enabled: true,
    correction_model_id: '',
  },
  quick_actions: DEFAULT_QUICK_ACTIONS,
  assistant_character_pack: 'tufts',
  subagent_character_pack: 'heroes',
};

function normalizeSettings(settings: PersistedAIExperienceSettings | null | undefined): AIExperienceSettings {
  // Older builds persisted a retired visual mode field; discard it.
  const {
    enable_visual_mode: _legacyVisualMode,
    ...currentSettings
  } = settings ?? {} as PersistedAIExperienceSettings;
  const merged = {
    ...defaultSettings,
    ...currentSettings,
    voice_input: {
      ...defaultSettings.voice_input,
      ...currentSettings.voice_input,
    },
    quick_actions: currentSettings.quick_actions ?? DEFAULT_QUICK_ACTIONS,
    // Older hosts omit the field; keep it absent so the UI can gate unsupported writes.
    enable_git_commit_coauthor: typeof currentSettings.enable_git_commit_coauthor === 'boolean'
      ? currentSettings.enable_git_commit_coauthor
      : undefined,
    enable_prompt_suggestion: typeof currentSettings.enable_prompt_suggestion === 'boolean'
      ? currentSettings.enable_prompt_suggestion
      : undefined,
    enable_desktop_cards: typeof currentSettings.enable_desktop_cards === 'boolean'
      ? currentSettings.enable_desktop_cards
      : undefined,
    assistant_character_pack: typeof currentSettings.assistant_character_pack === 'string' && currentSettings.assistant_character_pack.trim()
      ? currentSettings.assistant_character_pack.trim()
      : defaultSettings.assistant_character_pack,
    subagent_character_pack: typeof currentSettings.subagent_character_pack === 'string' && currentSettings.subagent_character_pack.trim()
      ? currentSettings.subagent_character_pack.trim()
      : defaultSettings.subagent_character_pack,
  };
  return merged;
}

 
export class AIExperienceConfigService {
  private static instance: AIExperienceConfigService;
  private cachedSettings: AIExperienceSettings | null = null;
  private hasTrustedSettings = false;
  private trustedEpoch = getActiveSurfaceScope().epoch;
  private listeners: Set<(settings: AIExperienceSettings) => void> = new Set();
  private unwatchConfig: (() => void) | null = null;

  private constructor() {
    onSurfaceActivated(() => {
      this.cachedSettings = null;
      this.hasTrustedSettings = false;
    });
  }

  getCachedSettings(): AIExperienceSettings | null {
    if (configManager.hasCachedConfig(CONFIG_PATH)) {
      return normalizeSettings(configManager.getCachedConfig<PersistedAIExperienceSettings>(CONFIG_PATH));
    }
    return this.hasTrustedSettings && this.trustedEpoch === getActiveSurfaceScope().epoch ? this.cachedSettings : null;
  }

  private ensureConfigWatcher(): void {
    if (this.unwatchConfig) {
      return;
    }
    this.unwatchConfig = configManager.watch(CONFIG_PATH, () => {
      void this.reload().catch(error => {
        if (!isSurfaceChangedError(error)) log.warn('Failed to refresh AI experience settings', error);
      });
    });
  }

   
  static getInstance(): AIExperienceConfigService {
    if (!AIExperienceConfigService.instance) {
      AIExperienceConfigService.instance = new AIExperienceConfigService();
    }
    return AIExperienceConfigService.instance;
  }

   
  private async loadSettings(): Promise<void> {
    const scope = getActiveSurfaceScope();
    this.ensureConfigWatcher();
    try {
      const settings = await configManager.getConfig<PersistedAIExperienceSettings>(CONFIG_PATH);
      scope.assertCurrent('load AI experience settings');
      const merged = normalizeSettings(settings);
      this.cachedSettings = merged;
      this.hasTrustedSettings = true;
      this.trustedEpoch = scope.epoch;
    } catch (error) {
      if (isSurfaceChangedError(error)) throw error;
      log.warn('Failed to reload AI experience settings', error);
      // A failed refresh must not replace a trusted setting with a default.
      if (!this.hasTrustedSettings) this.cachedSettings = { ...defaultSettings };
    }
  }

   
  getSettings(): AIExperienceSettings {
    if (this.cachedSettings) {
      return { ...this.cachedSettings };
    }
    
    return { ...defaultSettings };
  }

   
  async getSettingsAsync(options?: { forceRefresh?: boolean; requireLoaded?: boolean }): Promise<AIExperienceSettings> {
    const scope = getActiveSurfaceScope();
    this.ensureConfigWatcher();
    try {
      const settings = options?.forceRefresh
        ? await configAPI.getConfig(CONFIG_PATH) as PersistedAIExperienceSettings
        : await configManager.getConfig<PersistedAIExperienceSettings>(CONFIG_PATH);
      scope.assertCurrent('read AI experience settings');
      this.cachedSettings = normalizeSettings(settings);
      this.hasTrustedSettings = true;
      this.trustedEpoch = scope.epoch;
      return this.cachedSettings;
    } catch (error) {
      if (isSurfaceChangedError(error)) throw error;
      log.error('Failed to get config', error);
      if (options?.requireLoaded) throw error;
      return this.getSettings(); 
    }
  }

   
  /** Save only the fields the caller edited, never a cached settings snapshot. */
  async saveSettings(settings: AIExperienceSettingsPatch): Promise<void> {
    this.ensureConfigWatcher();
    try {
      for (const [key, value] of Object.entries(settings)) {
        if (value === undefined) continue;
        if (key === 'voice_input' && value && typeof value === 'object') {
          for (const [voiceKey, voiceValue] of Object.entries(value)) {
            if (voiceValue !== undefined) {
              await configManager.setConfig(`${CONFIG_PATH}.voice_input.${voiceKey}`, voiceValue);
            }
          }
        } else {
          await configManager.setConfig(`${CONFIG_PATH}.${key}`, value);
        }
      }
      await this.loadSettings();
      this.notifyListeners();
    } catch (error) {
      log.error('Failed to save config', error);
      throw error;
    }
  }

   
  isSessionTitleGenerationEnabled(): boolean {
    return this.getSettings().enable_session_title_generation;
  }

  addChangeListener(listener: (settings: AIExperienceSettings) => void): () => void {
    this.ensureConfigWatcher();
    this.listeners.add(listener);
    
    
    return () => {
      this.listeners.delete(listener);
    };
  }

   
  private notifyListeners(): void {
    this.listeners.forEach(listener => {
      try {
        listener(this.getSettings());
      } catch (error) {
        log.error('Listener execution failed', error);
      }
    });
  }

   
  async reload(): Promise<void> {
    await this.loadSettings();
    this.notifyListeners();
  }

   
  dispose(): void {
    if (this.unwatchConfig) {
      this.unwatchConfig();
      this.unwatchConfig = null;
    }
    this.listeners.clear();
  }
}

 
export const aiExperienceConfigService = AIExperienceConfigService.getInstance();
