import { BUILTIN_PROVIDER_TEMPLATES } from '@/infrastructure/config/services/builtinProviderCatalog';
import {
  PROVIDER_INSTANCE_METADATA_KEY,
  allocateModelConfigId,
  countModelConfigReferences,
  getProviderDisplayName,
  groupModelConfigsByProvider,
} from '@/infrastructure/config/services/modelConfigs';
import { getCapabilitiesByCategory, resolveModelCategory } from '@/infrastructure/config/services/modelCategory';
import type { AIModelConfig, DefaultModelsConfig, TaskModelsConfig } from '@/infrastructure/config/types';
import { DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS } from '@/shared/constants/modelContext';
import type { ApiFormat, ProviderTemplate } from '@/shared/types';
import {
  generateProviderInstanceId,
  hasHttpUrlScheme,
  modelNameLookupKey,
  uniqModelNames,
} from '../../pages/ai/modelSettingsDraftHelpers';
import { resolveRequestUrl } from '../../pages/ai/modelRequestUrl';

export const PROVIDER_SUBPAGE_PREFIX = 'provider:';
export const POOL_SUBPAGE = 'pool';
export const SUBSCRIPTIONS_SUBPAGE = 'subscriptions';

export const API_FORMATS: readonly { value: ApiFormat; label: string }[] = [
  { value: 'openai', label: 'OpenAI Chat' },
  { value: 'responses', label: 'OpenAI Responses' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'gemini', label: 'Google Gemini' },
];

export interface ProviderSummary {
  key: string;
  name: string;
  providerId?: string;
  baseUrl: string;
  host: string;
  format: string;
  hasKey: boolean;
  isSubscription: boolean;
  enabledCount: number;
  totalCount: number;
  models: AIModelConfig[];
}

export function extractEndpointHost(url?: string): string {
  if (!url?.trim()) return '';
  try {
    return new URL(url.trim()).host;
  } catch {
    return url.trim();
  }
}

export function buildProviderSummaries(models: readonly AIModelConfig[]): ProviderSummary[] {
  const groups = groupModelConfigsByProvider(models);
  return Array.from(groups.values()).map(group => {
    const first = group.models[0];
    const baseUrl = first?.base_url ?? '';
    const isSubscription = Boolean(first?.auth && first.auth.type !== 'api_key');
    const hasKey = group.models.some(model => Boolean(model.api_key?.trim()));
    const enabledCount = group.models.filter(model => model.enabled).length;
    return {
      key: group.key,
      name: group.providerName || getProviderDisplayName(first),
      providerId: group.providerId,
      baseUrl,
      host: extractEndpointHost(baseUrl),
      format: first?.provider || 'openai',
      hasKey,
      isSubscription,
      enabledCount,
      totalCount: group.models.length,
      models: group.models,
    };
  });
}

export function providerSubPageId(groupKey: string): string {
  return `${PROVIDER_SUBPAGE_PREFIX}${groupKey}`;
}

export function parseProviderGroupKey(subPage?: string): string | undefined {
  if (!subPage?.startsWith(PROVIDER_SUBPAGE_PREFIX)) return undefined;
  return subPage.slice(PROVIDER_SUBPAGE_PREFIX.length) || undefined;
}

export function sortedPresetTemplates(): ProviderTemplate[] {
  return Object.values(BUILTIN_PROVIDER_TEMPLATES)
    .filter(template => template.id !== 'magpie')
    .sort((a, b) => (a.displayOrder ?? 999) - (b.displayOrder ?? 999));
}

export function countModelRefs(
  modelIds: readonly string[],
  defaultModels: DefaultModelsConfig | null,
  taskModels: TaskModelsConfig | null,
): number {
  const ids = new Set(modelIds.filter(Boolean));
  if (!ids.size) return 0;
  return countModelConfigReferences({ defaultModels, taskModels }, ids);
}

export function parseModelNameList(raw: string): string[] {
  return uniqModelNames(raw.split(/[,\n，]+/));
}

export function usesProviderOnlyName(model: Pick<AIModelConfig, 'name' | 'model_name'>): boolean {
  const rawName = model.name?.trim() || '';
  const rawModelName = model.model_name?.trim() || '';
  if (!rawName || !rawModelName) return false;
  return !rawName.endsWith(` - ${rawModelName}`) && !rawName.endsWith(`/${rawModelName}`);
}

function cloneAuthConfig(auth: AIModelConfig['auth']): AIModelConfig['auth'] | undefined {
  if (!auth) return undefined;
  if (auth.type === 'subscription_pool') {
    return { ...auth, accounts: [...auth.accounts] };
  }
  return { ...auth };
}

export function createModelConfigRecord(options: {
  existingModels: readonly AIModelConfig[];
  instanceId: string;
  providerName: string;
  format: string;
  baseUrl: string;
  apiKey?: string;
  modelName: string;
  templateId?: string;
  nameStyle?: 'provider' | 'dashed';
  contextWindow?: number;
  auth?: AIModelConfig['auth'];
  customHeaders?: AIModelConfig['custom_headers'];
  customHeadersMode?: AIModelConfig['custom_headers_mode'];
  skipSslVerify?: boolean;
  customRequestBody?: AIModelConfig['custom_request_body'];
  customRequestBodyMode?: AIModelConfig['custom_request_body_mode'];
  responsesDefaults?: AIModelConfig['responses_defaults'];
  inlineThinkInText?: boolean;
}): AIModelConfig {
  const cleanName = options.modelName.trim();
  const cleanProviderName = options.providerName.trim();
  const cleanBase = options.baseUrl.trim().replace(/\/+$/, '');
  const category = resolveModelCategory(cleanName, undefined, options.format);
  const existingIds = options.existingModels.map(model => model.id).filter((id): id is string => Boolean(id));
  const id = allocateModelConfigId(cleanName, existingIds);
  const metadata: Record<string, unknown> = {
    [PROVIDER_INSTANCE_METADATA_KEY]: options.instanceId,
  };
  if (options.templateId) metadata.provider_template_id = options.templateId;
  const resolvedContextWindow =
    typeof options.contextWindow === 'number'
    && Number.isInteger(options.contextWindow)
    && options.contextWindow > 0
      ? options.contextWindow
      : DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS;
  const clonedAuth = cloneAuthConfig(options.auth);
  const record: AIModelConfig = {
    id,
    name: options.nameStyle === 'provider' ? cleanProviderName : `${cleanProviderName} - ${cleanName}`,
    provider: options.format,
    model_name: cleanName,
    base_url: cleanBase,
    request_url: resolveRequestUrl(cleanBase, options.format, cleanName),
    api_key: options.apiKey?.trim() ?? '',
    enabled: true,
    category,
    capabilities: getCapabilitiesByCategory(category),
    context_window: resolvedContextWindow,
    recommended_for: [],
    metadata,
  };
  if (clonedAuth) record.auth = clonedAuth;
  if (options.customHeaders && typeof options.customHeaders === 'object') {
    record.custom_headers = { ...options.customHeaders };
  }
  if (options.customHeadersMode != null) record.custom_headers_mode = options.customHeadersMode;
  if (typeof options.skipSslVerify === 'boolean') record.skip_ssl_verify = options.skipSslVerify;
  if (options.customRequestBody !== undefined && options.customRequestBody !== null) {
    record.custom_request_body = options.customRequestBody;
  }
  if (options.customRequestBodyMode != null) record.custom_request_body_mode = options.customRequestBodyMode;
  if (options.responsesDefaults && typeof options.responsesDefaults === 'object') {
    record.responses_defaults = { ...options.responsesDefaults };
  }
  if (typeof options.inlineThinkInText === 'boolean') {
    record.inline_think_in_text = options.inlineThinkInText;
  }
  return record;
}

export function buildNewProviderModels(options: {
  existingModels: readonly AIModelConfig[];
  providerName: string;
  format: string;
  baseUrl: string;
  apiKey: string;
  modelNames: string[];
  templateId?: string;
}): AIModelConfig[] {
  const instanceId = generateProviderInstanceId();
  const added: AIModelConfig[] = [];
  const seen = new Set<string>();
  for (const raw of options.modelNames) {
    const key = modelNameLookupKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    added.push(createModelConfigRecord({
      existingModels: [...options.existingModels, ...added],
      instanceId,
      providerName: options.providerName,
      format: options.format,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      modelName: raw,
      templateId: options.templateId,
    }));
  }
  return added;
}

export function isValidProviderBaseUrl(url: string): boolean {
  if (!hasHttpUrlScheme(url)) return false;
  try {
    const parsed = new URL(url.trim());
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function aggregateProviderTestState(
  summary: ProviderSummary,
  testing: Record<string, boolean>,
  results: Record<string, { success: boolean; message: string } | null>,
): 'testing' | 'ok' | 'error' | 'idle' {
  if (summary.models.some(model => model.id && testing[model.id])) return 'testing';
  const list = summary.models
    .map(model => (model.id ? results[model.id] : null))
    .filter((entry): entry is { success: boolean; message: string } => Boolean(entry));
  if (!list.length) return 'idle';
  if (list.some(entry => !entry.success)) return 'error';
  return 'ok';
}
