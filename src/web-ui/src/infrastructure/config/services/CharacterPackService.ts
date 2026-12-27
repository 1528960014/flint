import { useEffect, useState } from 'react';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import {
  BUILTIN_CHARACTER_PACKS,
  DEFAULT_ASSISTANT_PACK_ID,
  DEFAULT_SUBAGENT_PACK_ID,
  listRegisteredPackDescriptors,
  registerUserCharacterPacks,
  releaseUserPackResources,
  type CharacterPackDescriptor,
} from '@/shared/character-engine';

const log = createLogger('CharacterPackService');

async function getAIExperienceConfigService() {
  const mod = await import('./AIExperienceConfigService');
  return mod.AIExperienceConfigService.getInstance();
}

const ASSISTANT_PACK_CACHE_KEY = 'flint.assistant-character-pack.v1';
const SUBAGENT_PACK_CACHE_KEY = 'flint.subagent-character-pack.v1';

export interface CharacterPackState {
  packs: CharacterPackDescriptor[];
  assistantPackId: string;
  subagentPackId: string;
  loaded: boolean;
}

function readCachedPackId(storageKey: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey)?.trim();
    return raw || fallback;
  } catch {
    return fallback;
  }
}

function writeCachedPackId(storageKey: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, value);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

class CharacterPackServiceImpl {
  private loaded = false;
  private loadingPromise: Promise<void> | null = null;
  private assistantPackId: string = readCachedPackId(ASSISTANT_PACK_CACHE_KEY, DEFAULT_ASSISTANT_PACK_ID);
  private subagentPackId: string = readCachedPackId(SUBAGENT_PACK_CACHE_KEY, DEFAULT_SUBAGENT_PACK_ID);
  private cachedPacks: CharacterPackDescriptor[] = listRegisteredPackDescriptors();
  private listeners = new Set<() => void>();
  private configUnsubscribe: (() => void) | null = null;
  private assistantEpoch = 0;
  private subagentEpoch = 0;
  private refreshEpoch = 0;

  private async ensureConfigSubscribed(): Promise<void> {
    if (this.configUnsubscribe) return;
    try {
      const configService = await getAIExperienceConfigService();
      this.configUnsubscribe = configService.addChangeListener((settings) => {
        let changed = false;
        const nextAssistant = settings.assistant_character_pack?.trim();
        const nextSubagent = settings.subagent_character_pack?.trim();
        if (nextAssistant && nextAssistant !== this.assistantPackId) {
          this.assistantPackId = nextAssistant;
          writeCachedPackId(ASSISTANT_PACK_CACHE_KEY, nextAssistant);
          changed = true;
        }
        if (nextSubagent && nextSubagent !== this.subagentPackId) {
          this.subagentPackId = nextSubagent;
          writeCachedPackId(SUBAGENT_PACK_CACHE_KEY, nextSubagent);
          changed = true;
        }
        if (changed) this.notify();
      });
    } catch (error) {
      log.warn('Skipped AIExperienceConfig subscription', error);
    }
  }

  private syncCachedPacks(): void {
    const next = listRegisteredPackDescriptors();
    const prev = this.cachedPacks;
    const same =
      prev.length === next.length
      && prev.every((item, idx) => (
        item.id === next[idx].id
        && item.packagePath === next[idx].packagePath
        && item.characterCount === next[idx].characterCount
      ));
    if (!same) {
      this.cachedPacks = next;
    }
  }

  getSnapshot(): CharacterPackState {
    const packs = this.cachedPacks;
    const validIds = new Set(packs.map((pack) => pack.id));
    const assistantPackId = validIds.has(this.assistantPackId)
      ? this.assistantPackId
      : DEFAULT_ASSISTANT_PACK_ID;
    const subagentPackId = validIds.has(this.subagentPackId)
      ? this.subagentPackId
      : DEFAULT_SUBAGENT_PACK_ID;
    return {
      packs,
      assistantPackId,
      subagentPackId,
      loaded: this.loaded,
    };
  }

  getAssistantPackId(): string {
    return this.getSnapshot().assistantPackId;
  }

  getSubagentPackId(): string {
    return this.getSnapshot().subagentPackId;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch (error) {
        log.warn('CharacterPackService listener error', error);
      }
    });
  }

  async ensureLoaded(forceRefresh = false): Promise<CharacterPackState> {
    if (this.loaded && !forceRefresh) {
      return this.getSnapshot();
    }
    if (!this.loadingPromise || forceRefresh) {
      this.loadingPromise = this.refreshInternal().finally(() => {
        this.loadingPromise = null;
      });
    }
    await this.loadingPromise;
    return this.getSnapshot();
  }

  private async refreshInternal(): Promise<void> {
    const scope = getActiveSurfaceScope();
    const epoch = ++this.refreshEpoch;
    const assistantEpochAtStart = this.assistantEpoch;
    const subagentEpochAtStart = this.subagentEpoch;
    await this.ensureConfigSubscribed();
    const [packsResult, settingsResult] = await Promise.allSettled([
      isDesktopRuntime()
        ? api.invoke<CharacterPackDescriptor[]>('list_character_packs')
        : Promise.resolve<CharacterPackDescriptor[]>([]),
      getAIExperienceConfigService().then((service) => service.getSettingsAsync()),
    ]);
    if (!scope.isCurrent() || epoch !== this.refreshEpoch) return;

    if (packsResult.status === 'fulfilled' && Array.isArray(packsResult.value)) {
      registerUserCharacterPacks(packsResult.value);
      this.syncCachedPacks();
    } else if (packsResult.status === 'rejected') {
      log.warn('Failed to list user character packs', packsResult.reason);
    }

    if (settingsResult.status === 'fulfilled') {
      const nextAssistant = settingsResult.value.assistant_character_pack?.trim();
      const nextSubagent = settingsResult.value.subagent_character_pack?.trim();
      if (nextAssistant && assistantEpochAtStart === this.assistantEpoch) {
        this.assistantPackId = nextAssistant;
        writeCachedPackId(ASSISTANT_PACK_CACHE_KEY, nextAssistant);
      }
      if (nextSubagent && subagentEpochAtStart === this.subagentEpoch) {
        this.subagentPackId = nextSubagent;
        writeCachedPackId(SUBAGENT_PACK_CACHE_KEY, nextSubagent);
      }
    }

    this.loaded = true;
    this.notify();
  }

  async setAssistantPackId(packId: string): Promise<void> {
    const trimmed = packId.trim();
    if (!trimmed) return;
    const scope = getActiveSurfaceScope();
    const previous = this.assistantPackId;
    const epoch = ++this.assistantEpoch;
    this.assistantPackId = trimmed;
    writeCachedPackId(ASSISTANT_PACK_CACHE_KEY, trimmed);
    this.notify();
    try {
      const configService = await getAIExperienceConfigService();
      await configService.saveSettings({
        assistant_character_pack: trimmed,
      });
    } catch (error) {
      log.warn('Failed to persist assistant_character_pack', error);
      if (scope.isCurrent() && epoch === this.assistantEpoch) {
        this.assistantPackId = previous;
        writeCachedPackId(ASSISTANT_PACK_CACHE_KEY, previous);
        this.notify();
      }
      throw error;
    }
  }

  async setSubagentPackId(packId: string): Promise<void> {
    const trimmed = packId.trim();
    if (!trimmed) return;
    const scope = getActiveSurfaceScope();
    const previous = this.subagentPackId;
    const epoch = ++this.subagentEpoch;
    this.subagentPackId = trimmed;
    writeCachedPackId(SUBAGENT_PACK_CACHE_KEY, trimmed);
    this.notify();
    try {
      const configService = await getAIExperienceConfigService();
      await configService.saveSettings({
        subagent_character_pack: trimmed,
      });
    } catch (error) {
      log.warn('Failed to persist subagent_character_pack', error);
      if (scope.isCurrent() && epoch === this.subagentEpoch) {
        this.subagentPackId = previous;
        writeCachedPackId(SUBAGENT_PACK_CACHE_KEY, previous);
        this.notify();
      }
      throw error;
    }
  }

  async importPackFromPath(path: string): Promise<CharacterPackDescriptor> {
    if (!isDesktopRuntime()) {
      throw new Error('Character pack import is only available in the desktop app.');
    }
    const imported = await api.invoke<CharacterPackDescriptor>('import_character_pack', {
      request: { path },
    });
    await this.ensureLoaded(true);
    return imported;
  }

  async pickAndImportPack(): Promise<CharacterPackDescriptor | null> {
    if (!isDesktopRuntime()) {
      throw new Error('Character pack import is only available in the desktop app.');
    }
    const { openDesktopDialog } = await import('@/infrastructure/desktop-host');
    const selected = await openDesktopDialog({
      multiple: false,
      directory: false,
      filters: [{ name: 'Character Pack', extensions: ['zip'] }],
    });
    if (!selected || typeof selected !== 'string') {
      return null;
    }
    return this.importPackFromPath(selected);
  }

  async deleteUserPack(pack: CharacterPackDescriptor): Promise<void> {
    if (pack.source !== 'user') return;
    if (!isDesktopRuntime()) {
      throw new Error('Character pack removal is only available in the desktop app.');
    }
    await api.invoke('delete_character_pack', {
      request: { packagePath: pack.packagePath },
    });
    releaseUserPackResources(pack.id);
    if (this.assistantPackId === pack.id) {
      await this.setAssistantPackId(BUILTIN_CHARACTER_PACKS[0].id);
    }
    if (this.subagentPackId === pack.id) {
      await this.setSubagentPackId(BUILTIN_CHARACTER_PACKS[1]?.id ?? BUILTIN_CHARACTER_PACKS[0].id);
    }
    await this.ensureLoaded(true);
  }

  dispose(): void {
    this.configUnsubscribe?.();
    this.configUnsubscribe = null;
    this.listeners.clear();
  }
}

export const characterPackService = new CharacterPackServiceImpl();

export function useCharacterPacks(): CharacterPackState {
  const [state, setState] = useState<CharacterPackState>(() => characterPackService.getSnapshot());

  useEffect(() => {
    const unsubscribe = characterPackService.subscribe(() => {
      setState(characterPackService.getSnapshot());
    });
    void characterPackService.ensureLoaded();
    return unsubscribe;
  }, []);

  return state;
}
