import { ModelConfig, ProviderTemplate, ApiFormat } from '../../../shared/types';
import { configManager } from './ConfigManager';
import { getCapabilitiesByCategory, resolveModelCategory } from './modelCategory';
import { i18nService } from '@/infrastructure/i18n';
import { createLogger } from '@/shared/utils/logger';
import { extractProviderSegmentFromBaseUrl, matchProviderCatalogItemByBaseUrl } from './providerCatalog';
import { BUILTIN_PROVIDER_TEMPLATES } from './builtinProviderCatalog';

const log = createLogger('ModelConfigManager');
const t = (key: string, options?: Record<string, unknown>) => i18nService.t(key, options);

type ProviderConfigLike = {
  id?: string;
  name?: string;
  model_name?: string;
  base_url?: string;
  metadata?: Record<string, unknown> | null;
};

export const PROVIDER_INSTANCE_METADATA_KEY = 'provider_instance_id';

/**
 * The provider instance a model config belongs to: one configured endpoint plus
 * credential, which is what the user manages as a single "provider".
 */
export function getProviderInstanceId(
  config: ProviderConfigLike | null | undefined,
): string | undefined {
  const value = config?.metadata?.[PROVIDER_INSTANCE_METADATA_KEY];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Grouping key for presenting models by provider. Configs written before the
 * provider-instance migration, and drafts that have not been saved yet, fall
 * back to their own identity so they stay visible as their own group.
 */
export function getProviderGroupKey(config: ProviderConfigLike): string {
  return getProviderInstanceId(config)
    || config.id
    || `${config.name ?? ''}:${config.model_name ?? ''}`;
}

/** Count exact model-id references in persisted selector/config structures. */
export function countModelConfigReferences(
  value: unknown,
  modelIds: ReadonlySet<string>,
): number {
  if (typeof value === 'string') return modelIds.has(value) ? 1 : 0;
  if (Array.isArray(value)) {
    return value.reduce<number>(
      (count, entry) => count + countModelConfigReferences(entry, modelIds),
      0,
    );
  }
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).reduce<number>(
      (count, entry) => count + countModelConfigReferences(entry, modelIds),
      0,
    );
  }
  return 0;
}

/** Remove one configured provider instance and every model owned by it. */
export function removeProviderModelConfigs<T extends ProviderConfigLike>(
  configs: readonly T[],
  providerGroupKey: string,
): { remaining: T[]; removed: T[] } {
  const remaining: T[] = [];
  const removed: T[] = [];
  for (let index = 0; index < configs.length; index += 1) {
    const config = configs[index];
    if (getProviderGroupKey(config) === providerGroupKey) {
      removed.push(config);
    } else {
      remaining.push(config);
    }
  }
  return { remaining, removed };
}

export interface ProviderModelGroup<T extends ProviderConfigLike> {
  key: string;
  providerName: string;
  providerId?: string;
  models: T[];
}

/** Group models in first-seen order, resolving display metadata once per instance. */
export function groupModelConfigsByProvider<T extends ProviderConfigLike>(
  configs: readonly T[],
): Map<string, ProviderModelGroup<T>> {
  const grouped = new Map<string, ProviderModelGroup<T>>();
  for (let index = 0; index < configs.length; index += 1) {
    const config = configs[index];
    const groupKey = getProviderGroupKey(config);
    const existing = grouped.get(groupKey);
    if (existing) {
      existing.models.push(config);
      continue;
    }
    grouped.set(groupKey, {
      key: groupKey,
      providerName: getProviderDisplayName(config),
      providerId: getProviderTemplateId(config),
      models: [config],
    });
  }
  return grouped;
}

function inferProviderTemplate(config: ProviderConfigLike): ProviderTemplate | undefined {
  if (config.metadata?.model_source === 'magpie') return BUILTIN_PROVIDER_TEMPLATES.magpie;
  const matchedCatalogItem = matchProviderCatalogItemByBaseUrl(config.base_url);
  // A loopback address alone cannot identify Magpie. Keep the earlier named
  // preset readable; new connections carry explicit source metadata.
  if (matchedCatalogItem?.id === 'magpie' && !/^Magpie(?:$| - |\/)/.test(config.name ?? '')) return undefined;
  // Safe module-level forward reference: PROVIDER_TEMPLATES is initialized before this runs.
  // eslint-disable-next-line @typescript-eslint/no-use-before-define
  return matchedCatalogItem ? PROVIDER_TEMPLATES[matchedCatalogItem.id] : undefined;
}

export function getProviderTemplateId(config: ProviderConfigLike): string | undefined {
  if (config.metadata?.model_source === 'magpie') return 'magpie';
  return inferProviderTemplate(config)?.id;
}

export function getProviderDisplayName(config: ProviderConfigLike): string {
  const rawName = config.name?.trim() || '';
  const rawModelName = config.model_name?.trim() || '';
  if (rawName && rawModelName) {
    const dashedSuffix = ` - ${rawModelName}`;
    const slashSuffix = `/${rawModelName}`;

    if (rawName.endsWith(dashedSuffix)) {
      return rawName.slice(0, -dashedSuffix.length).trim();
    }
    if (rawName.endsWith(slashSuffix)) {
      return rawName.slice(0, -slashSuffix.length).trim();
    }
  }

  if (rawName) {
    return rawName;
  }

  const inferredTemplate = inferProviderTemplate(config);
  if (inferredTemplate) {
    return t(`settings/models:providers.${inferredTemplate.id}.name`);
  }

  return extractProviderSegmentFromBaseUrl(config.base_url) || t('settings/models:providerSelection.customTitle');
}

export function getModelDisplayName(config: ProviderConfigLike): string {
  const providerName = getProviderDisplayName(config);
  const modelName = config.model_name?.trim() || '';

  if (!providerName) return modelName;
  if (!modelName) return providerName;

  return `${providerName}/${modelName}`;
}

// Keep the retired `auto` selector reserved so legacy session data can never
// become ambiguous with a newly allocated concrete model config ID.
const RESERVED_MODEL_CONFIG_IDS = new Set(['primary', 'fast', 'auto', 'default']);

/** Allocate a readable config ID for a newly created model. */
export function allocateModelConfigId(modelName: string, existingIds: Iterable<string>): string {
  const base = modelName.trim();
  if (!base) {
    throw new Error('Model name is required to allocate a model config ID.');
  }

  const occupiedIds = new Set(
    Array.from(existingIds, (id) => id.trim()).filter(Boolean),
  );
  const isAvailable = (candidate: string) => (
    !occupiedIds.has(candidate)
    && !RESERVED_MODEL_CONFIG_IDS.has(candidate.toLowerCase())
  );

  if (isAvailable(base)) {
    return base;
  }

  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (isAvailable(candidate)) {
      return candidate;
    }
  }
}

export const PROVIDER_TEMPLATES: Record<string, ProviderTemplate> = BUILTIN_PROVIDER_TEMPLATES;

type ConfigChangeListener = (configs: ModelConfig[]) => void;

class ModelConfigManager {
  private configs: ModelConfig[] = [];
  private listeners: Set<ConfigChangeListener> = new Set();
  private loadPromise: Promise<void> | null = null;
  private hasRequestedLoad = false;

  // Listener management
  addListener(listener: ConfigChangeListener): () => void {
    this.listeners.add(listener);
    this.loadConfigs();
    return () => {
      this.listeners.delete(listener);
    };
  }

  // Notify listeners
  private notifyListeners(): void {
    const configsCopy = [...this.configs];
    
    this.listeners.forEach(listener => {
      try {
        listener(configsCopy);
      } catch (error) {
        log.error('Error in config change listener', error);
      }
    });
  }

  // New architecture: load via the unified config manager.
  private loadConfigs(): void {
    if (this.loadPromise || this.hasRequestedLoad) {
      return;
    }
    this.hasRequestedLoad = true;
    // Start with an empty set, then sync async.
    this.configs = [];

    // Async load the real config.
    this.loadPromise = this.syncFromConfigManager()
      .catch(error => {
        log.error('Failed to load configs', error);
        this.configs = [];
        this.notifyListeners();
      })
      .finally(() => {
        this.loadPromise = null;
      });
  }

  // New architecture: sync from the unified config manager.
  private async syncFromConfigManager(): Promise<void> {
    try {
      // Fetch AI model configuration from the unified config manager.
      const aiModels = await configManager.getConfig<any[]>('ai.models');
      
      if (Array.isArray(aiModels) && aiModels.length > 0) {
        // Convert backend shape -> frontend shape.
        this.configs = aiModels.map(model => ({
          id: model.id,
          name: model.name,
          baseUrl: model.base_url,
          apiKey: model.api_key,
          modelName: model.model_name,
          format: model.provider as ApiFormat,
          description: model.description || t('settings/models:messages.defaultDescription', { name: model.name }),
          isBuiltIn: false,
          contextWindow: model.context_window,
          maxTokens: model.max_tokens,
          maxImagesPerRequest: model.max_images_per_request,
          category: resolveModelCategory(
            model.model_name || '',
            model.category,
            model.provider
          ),
          capabilities: Array.isArray(model.capabilities) && model.capabilities.length > 0
            ? model.capabilities
            : getCapabilitiesByCategory(
                resolveModelCategory(
                  model.model_name || '',
                  model.category,
                  model.provider
                )
              ),
        }));
      } else if (Array.isArray(aiModels)) {
        // Backend explicitly returned an empty list.
        this.configs = [];
      }
      
      this.notifyListeners();
    } catch (error) {
      // Keep the last known configs on read failure so transient errors never wipe the list.
      log.error('Failed to load configs from backend', error);
      this.notifyListeners();
    }
  }

  private toBackendModelPatch(config: ModelConfig, existing?: Record<string, unknown>): Record<string, unknown> {
    const category = resolveModelCategory(
      config.modelName,
      config.category,
      config.format
    );
    const capabilities = config.capabilities && config.capabilities.length > 0
      ? config.capabilities
      : getCapabilitiesByCategory(category);
    const preservedApiKey = config.apiKey === '[REDACTED]' && existing && typeof existing.api_key === 'string'
      ? existing.api_key
      : (config.apiKey !== undefined ? config.apiKey : (existing?.api_key ?? ''));
    return {
      ...(existing ?? {}),
      id: config.id,
      name: config.name,
      model_name: config.modelName,
      provider: config.format,
      base_url: config.baseUrl,
      api_key: preservedApiKey,
      enabled: existing && typeof existing.enabled === 'boolean' ? existing.enabled : true,
      description: config.description,
      context_window: config.contextWindow,
      max_tokens: config.maxTokens,
      max_images_per_request: config.maxImagesPerRequest,
      category,
      capabilities,
    };
  }

  // Persist incrementally via configManager.updateConfig so concurrent writes
  // use expectedModels locking and backend-only fields (enabled, auth,
  // custom_headers, custom_request_body, request_url, skip_ssl_verify,
  // reasoning, channel_routing, metadata, recommended_for, ...) stay intact.
  private async saveConfigs(mutation?: {
    upsert?: ModelConfig;
    deleteId?: string;
    clearAll?: boolean;
  }): Promise<void> {
    try {
      await configManager.updateConfig<Array<Record<string, unknown>>>('ai.models', (current) => {
        const list = Array.isArray(current) ? current : [];
        if (mutation?.clearAll) {
          return [];
        }
        if (mutation?.deleteId) {
          return list.filter(entry => entry.id !== mutation.deleteId);
        }
        if (mutation?.upsert) {
          const idx = list.findIndex(entry => entry.id === mutation.upsert!.id);
          if (idx >= 0) {
            const next = [...list];
            next[idx] = this.toBackendModelPatch(mutation.upsert, list[idx]);
            return next;
          }
          return [...list, this.toBackendModelPatch(mutation.upsert)];
        }
        const existingById = new Map<string, Record<string, unknown>>();
        for (const entry of list) {
          if (typeof entry?.id === 'string') existingById.set(entry.id, entry);
        }
        return this.configs.map(config =>
          this.toBackendModelPatch(config, existingById.get(config.id))
        );
      });

      this.notifyListeners();
    } catch (error) {
      log.error('Failed to save configs', error);
      throw error;
    }
  }

  // Reload configuration (public).
  async reload(): Promise<void> {
    this.hasRequestedLoad = true;
    await this.syncFromConfigManager();
  }

  // Read operations
  getAllConfigs(): ModelConfig[] {
    this.loadConfigs();
    return [...this.configs];
  }

  getConfigById(id: string): ModelConfig | undefined {
    return this.configs.find(config => config.id === id);
  }

  // Write operations
  addConfig(config: Omit<ModelConfig, 'id'>): ModelConfig {
    const newConfig: ModelConfig = {
      ...config,
      id: this.generateId(),
    };
    this.configs.push(newConfig);
    
    // Persist async.
    this.saveConfigs({ upsert: newConfig }).catch(error => {
      log.error('Failed to save new config', error);
    });
    
    return newConfig;
  }

  updateConfig(id: string, updates: Partial<ModelConfig>): boolean {
    const index = this.configs.findIndex(config => config.id === id);
    if (index === -1) return false;

    const updated = { ...this.configs[index], ...updates };
    this.configs[index] = updated;
    
    // Persist async.
    this.saveConfigs({ upsert: updated }).catch(error => {
      log.error('Failed to update config', { configId: id, error });
    });
    
    return true;
  }

  deleteConfig(id: string): boolean {
    const index = this.configs.findIndex(config => config.id === id);
    if (index === -1) return false;

    this.configs.splice(index, 1);
    
    this.saveConfigs({ deleteId: id }).catch(error => {
      log.error('Failed to delete config', { configId: id, error });
    });
    
    return true;
  }

  cloneConfig(id: string): ModelConfig | null {
    const config = this.getConfigById(id);
    if (!config) return null;

    const cloned = this.addConfig({
      ...config,
      name: t('settings/models:messages.cloneName', { name: config.name }),
      isBuiltIn: false
    });
    return cloned;
  }

  private generateId(): string {
    return `config_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  createFromTemplate(providerId: string, modelName: string): ModelConfig | null {
    const template = PROVIDER_TEMPLATES[providerId];
    if (!template) return null;

    const category = resolveModelCategory(modelName, undefined, template.format);

    return this.addConfig({
      name: template.name,
      baseUrl: template.baseUrl,
      modelName,
      format: template.format,
      description: t('settings/models:messages.templateDescription', { description: template.description, modelName }),
      isBuiltIn: false,
      category,
      capabilities: getCapabilitiesByCategory(category),
    });
  }

  resetToDefault(): void {
    this.configs = [];
    this.saveConfigs({ clearAll: true }).catch(error => {
      log.error('Failed to reset configs', error);
    });
  }
}

export const getAllTemplates = (): ProviderTemplate[] => {
  return Object.values(PROVIDER_TEMPLATES);
};

export const getFormatDisplayName = (format: ApiFormat): string => {
  switch (format) {
    case 'openai':
      return t('settings/models:formats.openaiCompatible');
    case 'responses':
      return t('settings/models:formats.responsesApi');
    case 'anthropic':
      return t('settings/models:formats.claudeApi');
    case 'gemini':
      return t('settings/models:formats.geminiApi');
    default:
      return format;
  }
};

export const modelConfigManager = new ModelConfigManager();

if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development') {
  (window as any).modelConfigManager = modelConfigManager;
}
