import { daemonSdk } from '@/daemon-sdk';
import { validateUrl } from './catalogMutations';
import { optionalConfig } from './preferences';

type Row = Record<string, unknown>;
async function rawProxy(signal?: AbortSignal) {
  const value = await optionalConfig<unknown>('ai.proxy', {}, signal);
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('代理配置格式未知');
  return value as Row;
}
function summary(raw: Row) {
  const address = raw.url ?? raw.proxyUrl ?? raw.proxy_url ?? '';
  if (typeof address !== 'string' || (raw.enabled != null && typeof raw.enabled !== 'boolean')) throw new Error('代理配置格式未知');
  // Do not prepopulate a password or display credentials embedded in older URLs.
  let url = address;
  if (url) {
    try { const parsed = new URL(url); if (parsed.username || parsed.password) { parsed.username=''; parsed.password=''; url=parsed.href; } }
    catch { throw new Error('现有代理地址格式未知，未覆盖配置'); }
  }
  return { url, enabled: raw.enabled === true, username: typeof raw.username === 'string' ? raw.username : '' };
}
export async function readProxySettings(signal?: AbortSignal) { return summary(await rawProxy(signal)); }
export type ProxySummary = Awaited<ReturnType<typeof readProxySettings>>;
export async function saveProxySettings(base: ProxySummary, draft: ProxySummary, password: string) {
  const latest = await rawProxy();
  const current = summary(latest);
  if (current.url !== base.url || current.enabled !== base.enabled || current.username !== base.username) throw new Error('代理配置已变化，请重新读取');
  const url = draft.url.trim();
  validateUrl(url, true);
  if (draft.enabled && !url) throw new Error('启用代理前请填写地址');
  // Retain unedited credentials/unknown fields from the latest daemon record.
  const next = { ...latest, enabled:draft.enabled, ...(url !== base.url ? {url} : {}),
    ...(draft.username !== base.username ? { username: draft.username || null } : {}), ...(password ? {password} : {}) };
  await daemonSdk.config.set({path:'ai.proxy', value:next});
  return summary(next);
}
