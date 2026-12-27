import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { aiApi } from '@/infrastructure/api';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import {
  getProviderDisplayName,
  getProviderGroupKey,
  getProviderInstanceId,
  removeProviderModelConfigs,
} from '@/infrastructure/config/services/modelConfigs';
import type { AIModelConfig, DefaultModelsConfig, TaskModelsConfig } from '@/infrastructure/config/types';
import { pruneChannelReferences } from '@/infrastructure/config/components/modelRouting';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { modelNameLookupKey, uniqModelNames } from '../../pages/ai/modelSettingsDraftHelpers';
import { resolveRequestUrl } from '../../pages/ai/modelRequestUrl';
import {
  buildProviderSummaries,
  createModelConfigRecord,
  usesProviderOnlyName,
  type ProviderSummary,
} from './modelsState';

export interface TestStatus {
  success: boolean;
  message: string;
}

export interface AddModelsOptions {
  /** Optional discovered context window tokens keyed by model ID (or lowercase key). */
  contextWindows?: Record<string, number | undefined>;
}

export interface AddModelsResult {
  added: string[];
  skipped: string[];
}

class NoModelsAddedError extends Error {
  constructor() {
    super('No new models to add');
  }
}

const DEFAULT_TASK_MODELS: TaskModelsConfig = {
  session_title: { kind: 'fixed', model_id: 'fast' },
  git_commit: { kind: 'fixed', model_id: 'fast' },
};

function normalizeDefaults(value?: Partial<DefaultModelsConfig> | null): DefaultModelsConfig {
  return {
    primary: value?.primary ?? null,
    fast: value?.fast ?? null,
    economy: value?.economy ?? null,
    image_understanding: value?.image_understanding ?? null,
  };
}

function normalizeTaskModels(value?: Partial<TaskModelsConfig> | null): TaskModelsConfig {
  return {
    session_title: value?.session_title ?? DEFAULT_TASK_MODELS.session_title,
    git_commit: value?.git_commit ?? DEFAULT_TASK_MODELS.git_commit,
  };
}

export function useModelsData() {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const seed = useConfigSeed(['ai.models', 'ai.default_models', 'ai.task_models']);
  const [models, setModels] = useState<AIModelConfig[]>(() => (
    seed.loaded ? (seed.get<AIModelConfig[] | null>('ai.models', null) ?? []) : []
  ));
  const [defaults, setDefaults] = useState<DefaultModelsConfig>(() => (
    normalizeDefaults(seed.loaded ? seed.get<Partial<DefaultModelsConfig> | null>('ai.default_models', null) : null)
  ));
  const [taskModels, setTaskModels] = useState<TaskModelsConfig>(() => (
    normalizeTaskModels(seed.loaded ? seed.get<Partial<TaskModelsConfig> | null>('ai.task_models', null) : null)
  ));
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(seed.loaded ? 'ready' : 'loading');
  const [testing, setTesting] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, TestStatus | null>>({});
  const version = useRef(0);
  const connectionTestSupported = isDesktopRuntime() || scope.surfaceId !== 'local';

  const load = useCallback(async (silent = false) => {
    const request = ++version.current;
    if (!silent) setStatus('loading');
    try {
      const [nextModels, nextDefaults, nextTask] = await Promise.all([
        configManager.getConfig<AIModelConfig[]>('ai.models'),
        configManager.getOptionalConfig<Partial<DefaultModelsConfig>>('ai.default_models'),
        configManager.getOptionalConfig<Partial<TaskModelsConfig>>('ai.task_models'),
      ]);
      if (!scope.isCurrent() || request !== version.current) return;
      setModels(Array.isArray(nextModels) ? nextModels : []);
      setDefaults(normalizeDefaults(nextDefaults));
      setTaskModels(normalizeTaskModels(nextTask));
      setStatus('ready');
    } catch {
      if (!scope.isCurrent() || request !== version.current) return;
      if (!silent) setStatus('error');
    }
  }, [scope]);

  useEffect(() => {
    setTesting({});
    setTestResults({});
    if (!seed.loaded) void load(false);
    const stopModels = configManager.watch('ai.models', () => void load(true));
    const stopDefaults = configManager.watch('ai.default_models', () => void load(true));
    const stopTasks = configManager.watch('ai.task_models', () => void load(true));
    return () => {
      version.current += 1;
      stopModels();
      stopDefaults();
      stopTasks();
    };
  }, [load, seed.loaded, scope.epoch]);

  const providers = useMemo(() => buildProviderSummaries(models), [models]);

  const testModel = useCallback(async (model: AIModelConfig, okLabel: (ms: number) => string, failLabel: string) => {
    const id = model.id;
    if (!id || !scope.isCurrent()) return null;
    setTesting(prev => ({ ...prev, [id]: true }));
    try {
      const res = await aiApi.testAIConfigConnection(model);
      if (!scope.isCurrent()) return null;
      const entry: TestStatus = res.success
        ? { success: true, message: okLabel(res.response_time_ms) }
        : { success: false, message: res.error_details || res.model_response || failLabel };
      setTestResults(prev => ({ ...prev, [id]: entry }));
      return entry;
    } catch (error) {
      if (!scope.isCurrent()) return null;
      const entry: TestStatus = {
        success: false,
        message: error instanceof Error ? error.message : failLabel,
      };
      setTestResults(prev => ({ ...prev, [id]: entry }));
      return entry;
    } finally {
      if (scope.isCurrent()) setTesting(prev => ({ ...prev, [id]: false }));
    }
  }, [scope]);

  const toggleModelEnabled = useCallback(async (modelId: string, enabled: boolean) => {
    const next = await configManager.updateConfig<AIModelConfig[]>('ai.models', current => (
      (current ?? []).map(item => (item.id === modelId ? { ...item, enabled } : item))
    ));
    if (scope.isCurrent()) setModels(next);
  }, [scope]);

  const deleteModel = useCallback(async (modelId: string) => {
    const next = await configManager.updateConfig<AIModelConfig[]>('ai.models', current => {
      const remaining = (current ?? []).filter(item => item.id !== modelId);
      return pruneChannelReferences(remaining, new Set([modelId]));
    });
    if (scope.isCurrent()) {
      setModels(next);
      setTestResults(prev => {
        const copy = { ...prev };
        delete copy[modelId];
        return copy;
      });
    }
  }, [scope]);

  const deleteProvider = useCallback(async (groupKey: string) => {
    const next = await configManager.updateConfig<AIModelConfig[]>('ai.models', current => {
      const { remaining, removed } = removeProviderModelConfigs(current ?? [], groupKey);
      const removedIds = new Set(removed.map(item => item.id).filter((id): id is string => Boolean(id)));
      return pruneChannelReferences(remaining, removedIds);
    });
    if (scope.isCurrent()) setModels(next);
  }, [scope]);

  const appendModels = useCallback(async (records: AIModelConfig[]) => {
    if (!records.length) return;
    const next = await configManager.updateConfig<AIModelConfig[]>('ai.models', current => [
      ...(current ?? []),
      ...records,
    ]);
    if (scope.isCurrent()) setModels(next);
  }, [scope]);

  const addModelsToProvider = useCallback(async (
    summary: ProviderSummary,
    modelNames: readonly string[],
    options?: AddModelsOptions,
  ): Promise<AddModelsResult> => {
    const candidates: string[] = [];
    const seenInput = new Set<string>();
    for (const raw of uniqModelNames([...modelNames])) {
      const key = modelNameLookupKey(raw);
      if (!key || seenInput.has(key)) continue;
      seenInput.add(key);
      candidates.push(raw);
    }
    if (!candidates.length) return { added: [], skipped: [] };

    const added: string[] = [];
    const skipped: string[] = [];
    try {
      const next = await configManager.updateConfig<AIModelConfig[]>('ai.models', current => {
        const list = current ?? [];
        const members = list.filter(item => getProviderGroupKey(item) === summary.key);
        const representative = members[0];
        if (!representative) {
          throw new Error(`Provider "${summary.name}" is no longer available.`);
        }
        const existingKeys = new Set(members.map(item => modelNameLookupKey(item.model_name)));
        added.length = 0;
        skipped.length = 0;
        const created: AIModelConfig[] = [];
        const instanceId = getProviderInstanceId(representative) ?? summary.key;
        const providerName = getProviderDisplayName(representative) || summary.name;
        const nameStyle = usesProviderOnlyName(representative) ? 'provider' : 'dashed';
        const format = representative.provider || summary.format;
        const baseUrl = representative.base_url || summary.baseUrl;
        const apiKey = representative.api_key?.trim()
          ? representative.api_key
          : (members.find(item => item.api_key?.trim())?.api_key ?? '');
        const templateId = typeof representative.metadata?.provider_template_id === 'string'
          ? representative.metadata.provider_template_id
          : undefined;

        for (const modelName of candidates) {
          const lookupKey = modelNameLookupKey(modelName);
          if (existingKeys.has(lookupKey)) {
            skipped.push(modelName);
            continue;
          }
          existingKeys.add(lookupKey);
          const discoveredContext =
            options?.contextWindows?.[modelName] ?? options?.contextWindows?.[lookupKey];
          created.push(createModelConfigRecord({
            existingModels: [...list, ...created],
            instanceId,
            providerName,
            format,
            baseUrl,
            apiKey,
            modelName,
            templateId,
            nameStyle,
            contextWindow: discoveredContext,
            auth: representative.auth,
            customHeaders: representative.custom_headers,
            customHeadersMode: representative.custom_headers_mode,
            skipSslVerify: representative.skip_ssl_verify,
            customRequestBody: representative.custom_request_body,
            customRequestBodyMode: representative.custom_request_body_mode,
            responsesDefaults: representative.responses_defaults,
            inlineThinkInText: representative.inline_think_in_text,
          }));
          added.push(modelName);
        }

        if (!created.length) {
          throw new NoModelsAddedError();
        }
        return [...list, ...created];
      });
      if (scope.isCurrent()) setModels(next);
      return { added, skipped };
    } catch (error) {
      if (error instanceof NoModelsAddedError) {
        return { added: [], skipped };
      }
      throw error;
    }
  }, [scope]);

  const addModelToProvider = useCallback(async (summary: ProviderSummary, modelName: string) => {
    const result = await addModelsToProvider(summary, [modelName]);
    return result.added.length > 0;
  }, [addModelsToProvider]);

  const updateProviderConnection = useCallback(async (
    groupKey: string,
    patch: { name?: string; provider?: string; base_url?: string; api_key?: string; clearApiKey?: boolean },
  ) => {
    const shouldWriteKey = patch.api_key !== undefined
      && (patch.api_key.trim().length > 0 || patch.clearApiKey === true);
    const next = await configManager.updateConfig<AIModelConfig[]>('ai.models', current => (
      (current ?? []).map(item => {
        if (getProviderGroupKey(item) !== groupKey) return item;
        const format = patch.provider ?? item.provider;
        const baseUrl = (patch.base_url ?? item.base_url).trim().replace(/\/+$/, '');
        const nextName = patch.name !== undefined
          ? `${patch.name.trim()} - ${item.model_name}`
          : item.name;
        return {
          ...item,
          name: nextName,
          provider: format,
          base_url: baseUrl,
          request_url: resolveRequestUrl(baseUrl, format, item.model_name),
          ...(shouldWriteKey ? { api_key: patch.clearApiKey ? '' : patch.api_key!.trim() } : {}),
        };
      })
    ));
    if (scope.isCurrent()) setModels(next);
  }, [scope]);

  const updateModel = useCallback(async (id: string, patch: Partial<AIModelConfig>) => {
    const next = await configManager.updateConfig<AIModelConfig[]>('ai.models', current => (
      (current ?? []).map(item => (item.id === id ? { ...item, ...patch } : item))
    ));
    if (scope.isCurrent()) setModels(next);
  }, [scope]);

  return {
    scope,
    models,
    setModels,
    defaults,
    setDefaults,
    taskModels,
    setTaskModels,
    providers,
    status,
    reload: () => load(false),
    testing,
    testResults,
    connectionTestSupported,
    testModel,
    toggleModelEnabled,
    deleteModel,
    deleteProvider,
    appendModels,
    addModelsToProvider,
    addModelToProvider,
    updateProviderConnection,
    updateModel,
  };
}
