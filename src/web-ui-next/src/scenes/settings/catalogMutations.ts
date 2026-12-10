import { daemonSdk, type ChatModelCatalog } from '@/daemon-sdk';
import { readProviderSummaries } from '@/domains/stores/modelConfigPersistence';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { optionalConfig } from './preferences';

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown) => typeof v === 'string' ? v : '';
const ownId = (r: Row) => string(r.id ?? r.name ?? r.provider).toLowerCase();
function ensureId(id: string) {
  if (!/^[a-z0-9_-]+$/i.test(id) || ['__proto__','constructor','prototype'].includes(id)) throw new Error('ID 仅支持字母、数字、下划线和连字符');
}
export function validateUrl(value: string, proxy = false) {
  if (!value) return;
  const url = new URL(value);
  if (!(proxy ? ['http:', 'https:', 'socks5:', 'socks5h:'] : ['http:', 'https:']).includes(url.protocol) ||
      !url.hostname || url.username || url.password || url.hash || url.search) throw new Error('请输入不含凭据、查询参数或片段的服务地址');
}
async function readAI(signal?: AbortSignal) {
  const ai = await optionalConfig<unknown>('ai', {}, signal);
  if (!row(ai)) throw new Error('ai 配置格式未知');
  return ai;
}
function modelRows(ai: Row): Row[] {
  if (ai.models === undefined) return [];
  if (!Array.isArray(ai.models) || !ai.models.every(row)) throw new Error('ai.models 格式未知，未修改');
  return ai.models;
}
function providers(ai: Row): Row[] | Row {
  if (ai.providers === undefined) return {};
  if (Array.isArray(ai.providers) && ai.providers.every(row)) return ai.providers;
  if (row(ai.providers)) return ai.providers;
  throw new Error('ai.providers 格式未知，未修改');
}
export interface ModelDraft {
  id: string; name: string; provider: string; deployment: string; effort?: string; tier?: string;
}
type Mode = 'add' | 'edit' | 'remove';
function requestBody(raw: unknown): Row | null {
  if (raw == null || raw === '') return {};
  try {
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : null;
    return row(parsed) ? parsed : null;
  } catch { return null; }
}
const supportsTier = (protocol: string) => ['openai', 'openai-chat', 'response', 'responses', 'openai-responses', 'openai_chat', 'openai_responses'].includes(protocol.toLowerCase());

export async function loadModelSettings(signal?: AbortSignal) {
  const [ai, catalog, summaries] = await Promise.all([readAI(signal), daemonSdk.chat.getModelCatalog(signal), daemonSdk.chat.getModelConfigs(signal)]);
  const configured = modelRows(ai);
  const providerMap = providers(ai);
  if (!Array.isArray(catalog?.models) || !row(catalog.default_models)) throw new Error('模型目录无效');
  const models = catalog.models.map(model => {
    const raw = configured.find(r => r.id === model.id);
    const reasoning = model.reasoning;
    const presets = Array.isArray(reasoning?.presets) ? reasoning.presets.filter(row)
      .filter(p => typeof p.id === 'string' && p.disabled !== true).map(p => [String(p.id), string(p.label) || String(p.id)] as const) : [];
    const p = Array.isArray(providerMap) ? providerMap.find(r => ownId(r) === model.provider.toLowerCase()) : providerMap[model.provider];
    const protocol = row(p) ? string(p.provider ?? p.protocol ?? p.wire ?? p.kind) || model.provider : model.provider;
    const body = requestBody(raw?.custom_request_body);
    return { id: model.id, name: model.name, provider: model.provider, deployment: model.model_name, presets,
      effort: string(reasoning?.default_preset), tier: supportsTier(protocol) && body ? string(body.service_tier) : undefined };
  });
  if (!signal?.aborted) useSettingsConfigStore.setState({ modelConfigs: summaries,
    providersById: readProviderSummaries(ai.providers), defaultModelId: catalog.default_models.primary ?? null });
  return { models, fast: catalog.default_models.fast ?? '' };
}
export type ModelSettings = Awaited<ReturnType<typeof loadModelSettings>>;

function ensureUnused(id: string, ai: Row) {
  if (ai.defaultModelId === id || (row(ai.default_models) && Object.values(ai.default_models).includes(id))) throw new Error('请先更换引用该模型的默认档位');
  if (modelRows(ai).some(r => row(r.channel_routing) && (r.channel_routing.manual_channel === id ||
      (Array.isArray(r.channel_routing.fallback_model_ids) && r.channel_routing.fallback_model_ids.includes(id))))) {
    throw new Error('其他通道仍引用此模型，不能删除');
  }
}
export async function mutateModel(mode: Mode, draft: ModelDraft, original?: ModelDraft) {
  const ai = await readAI();
  const rows = modelRows(ai);
  const old = rows.find(r => r.id === draft.id);
  if (mode === 'add') {
    ensureId(draft.id);
    if (old) throw new Error('模型 ID 已存在');
  } else if (!old || rows.filter(r => r.id === draft.id).length !== 1) throw new Error('模型目录已变化，请刷新');
  if (old && original && (string(old.model_name ?? old.modelName ?? old.id) !== original.deployment ||
      string(old.name ?? old.model_name ?? old.modelName ?? old.id) !== original.name || string(old.provider ?? 'openai') !== original.provider)) {
    throw new Error('此模型已被其他编辑修改，请刷新');
  }
  let next: Row[];
  if (mode === 'remove') {
    ensureUnused(draft.id, ai);
    const projects = await optionalConfig<unknown>('app.project_defaults', {});
    if (!row(projects) || Object.values(projects).some(p => row(p) && (p.primary_model === draft.id || p.fast_model === draft.id))) {
      throw new Error('请先检查项目默认模型配置');
    }
    next = rows.filter(r => r !== old);
  } else {
    if (!draft.name.trim() || !draft.deployment.trim() || !draft.provider) throw new Error('名称、供应商和部署模型均必填');
    const edited: Row = { ...(old ?? { enabled: true }), id: draft.id, name: draft.name.trim(), provider: draft.provider, model_name: draft.deployment.trim() };
    if (draft.effort !== undefined && draft.effort !== original?.effort) {
      if (old?.reasoning != null && !row(old.reasoning)) throw new Error('推理配置格式未知');
      edited.reasoning = { ...(old?.reasoning as Row | undefined), default_preset: draft.effort };
    }
    if (draft.tier !== undefined && draft.tier !== original?.tier) {
      const body = requestBody(old?.custom_request_body);
      if (!body) throw new Error('自定义请求体不是 JSON 对象，未覆盖');
      if (draft.tier) body.service_tier = draft.tier; else delete body.service_tier;
      edited.custom_request_body = JSON.stringify(body);
    }
    next = old ? rows.map(r => r === old ? edited : r) : [...rows, edited];
  }
  await daemonSdk.config.set({ path: 'ai.models', value: next });
}

export async function changeProvider(mode: 'add' | 'remove', id: string, protocol?: string) {
  const ai = await readAI();
  const all = providers(ai);
  const keys = Array.isArray(all) ? all.map(ownId) : Object.keys(all);
  const matches = keys.filter(k => k.toLowerCase() === id.toLowerCase());
  if (mode === 'add') {
    ensureId(id);
    if (matches.length || !protocol) throw new Error('供应商 ID 重复或缺少协议');
  } else {
    if (matches.length !== 1) throw new Error('供应商目录已变化，请刷新');
    const directDefault = row(ai.default_models) && Object.values(ai.default_models).some(v =>
      typeof v === 'string' && v.toLowerCase().startsWith(id.toLowerCase() + '/'));
    if (directDefault || modelRows(ai).some(r => string(r.provider).toLowerCase() === id.toLowerCase())) {
      throw new Error('请先迁移或移除引用此供应商的模型');
    }
  }
  let value: Row[] | Row;
  if (Array.isArray(all)) value = mode === 'add' ? [...all, { id, provider: protocol }] : all.filter(r => ownId(r) !== id.toLowerCase());
  else {
    value = { ...all };
    if (mode === 'add') value[id] = { provider: protocol }; else if (matches[0] !== undefined) delete value[matches[0]];
  }
  await daemonSdk.config.set({ path: 'ai.providers', value });
}

export async function saveFastModel(id: string) {
  const catalog: ChatModelCatalog = await daemonSdk.chat.getModelCatalog();
  if (id && !catalog.models.some(m => m.id === id && m.enabled !== false)) throw new Error('该模型已不可用');
  await daemonSdk.config.set({ path: 'ai.default_models.fast', value: id || null });
}
