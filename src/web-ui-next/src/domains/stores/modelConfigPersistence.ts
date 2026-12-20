import { daemonSdk } from '@/daemon-sdk';

type JsonObject = Record<string, unknown>;
const record = (v: unknown): v is JsonObject => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string => typeof v === 'string' ? v : '';
const providerId = (o: JsonObject) => text(o.id ?? o.name ?? o.provider).toLowerCase();

export interface ProviderConfigEntry {
  provider: string;
  baseUrl: string;
  /** Replacement only. Never pre-populate the password field with a saved credential. */
  apiKey: string;
}

export function readProviderSummaries(providers: unknown): Record<string, ProviderConfigEntry> {
  const entries = Array.isArray(providers)
    ? providers.filter(record).map(row => [providerId(row), row] as const)
    : Object.entries(record(providers) ? providers : {});
  const result: Record<string, ProviderConfigEntry> = Object.create(null);
  for (const [key, row] of entries) {
    if (!key || !record(row)) continue;
    result[key.toLowerCase()] = {
      provider: key, baseUrl: text(row.base_url ?? row.baseUrl ?? row.api_base ?? row.apiBase), apiKey: '',
    };
  }
  return result;
}

// set_config only supports object paths. Mutating ai.models.<id> converts the
// array into an object. Re-read immediately before each write, retaining all
// unknown fields and serializing this renderer’s edits of the same collection.
let tail: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const op = tail.then(fn);
  tail = op.catch(() => {});
  return op;
}

export async function writeModelSnapshot(expectedModels: unknown[], value: unknown[]): Promise<void> {
  try {
    await daemonSdk.config.set({ path: 'ai.models', value, expectedModels });
  } catch (error) {
    if (String(error).includes('SUBSCRIPTION_ACCOUNT_POOL_CONFLICT')) {
      throw new Error('模型配置已被其他窗口修改，请刷新后重试');
    }
    throw error;
  }
}

export function persistModelEnabled(id: string, enabled: boolean): Promise<void> {
  return serialize(async () => {
    const models = await daemonSdk.config.get<unknown>({ path: 'ai.models' });
    if (!Array.isArray(models) || !models.some(row => record(row) && row.id === id)) {
      throw new Error('Model not found in ai.models');
    }
    const value = models.map(row => record(row) && row.id === id ? { ...row, enabled } : row);
    await writeModelSnapshot(models, value);
  });
}

export function persistProvider(entry: ProviderConfigEntry): Promise<void> {
  return serialize(async () => {
    const ai = await daemonSdk.config.get<unknown>({ path: 'ai', skipRetryOnNotFound: true }).catch(error => {
      if (error instanceof Error && error.message === "Config path not found: 'ai'") return {};
      throw error;
    });
    if (!record(ai)) throw new Error('Invalid AI configuration');
    const providers = ai.providers;
    const id = entry.provider.toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(id)) throw new Error('Invalid provider ID');
    const merge = (row: JsonObject) => ({
      ...row, base_url: entry.baseUrl,
      ...(entry.apiKey ? { api_key: entry.apiKey } : {}),
    });
    if (Array.isArray(providers)) {
      if (!providers.every(record)) throw new Error('Invalid ai.providers configuration');
      const idx = providers.findIndex(row => providerId(row) === id);
      const next = providers.map((row, index) => index === idx ? merge(row) : row);
      if (idx < 0) next.push(merge({ id }));
      await daemonSdk.config.set({ path: 'ai.providers', value: next });
    } else {
      if (providers !== undefined && !record(providers)) throw new Error('Invalid ai.providers configuration');
      const key = Object.keys(providers ?? {}).find(key => key.toLowerCase() === id) ?? id;
      const old: unknown = providers?.[key];
      if (old !== undefined && !record(old)) throw new Error('Invalid provider configuration');
      await daemonSdk.config.set({ path: 'ai.providers.' + key, value: merge(old ?? {}) });
    }
  });
}
