import { daemonSdk } from '@/daemon-sdk';

type Fields = Record<string, unknown>;
interface PermissionPolicy extends Fields {
  policy: Fields & { preset: 'ask' | 'full_access'; rules: unknown[] };
  interaction: Fields & { auto_approve_ask: boolean };
  approval?: Fields & { strategy?: string; chat_model_id?: string };
}
export type PermissionMode = 'ask' | 'auto' | 'full_access' | 'legacy-auto';
function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function parse(raw: unknown): PermissionPolicy {
  if (!object(raw) || !object(raw.policy) || !object(raw.interaction) ||
      (raw.policy.preset !== 'ask' && raw.policy.preset !== 'full_access') ||
      !Array.isArray(raw.policy.rules) || typeof raw.interaction.auto_approve_ask !== 'boolean' ||
      (raw.approval != null && (!object(raw.approval) ||
        !['immediate_allow','interactive','model'].includes(String(raw.approval.strategy)) ||
        (raw.approval.chat_model_id != null && typeof raw.approval.chat_model_id !== 'string'))))
    throw Error('权限配置格式不受支持，未更改任何字段');
  return raw as PermissionPolicy;
}
export function permissionMode(c: PermissionPolicy): PermissionMode {
  if (c.policy.preset === 'full_access') return 'full_access';
  if (c.approval?.strategy === 'model') return 'auto';
  return c.approval?.strategy === 'immediate_allow' || c.interaction.auto_approve_ask ? 'legacy-auto' : 'ask';
}
export async function readPermissions() {
  return parse(await daemonSdk.config.get({ path: 'tool_permissions' }));
}
function canonical(value: unknown): unknown {
  return Array.isArray(value) ? value.map(canonical) : object(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
}
const equal = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

export async function savePermissions(base: PermissionPolicy, mode: PermissionMode) {
  if (permissionMode(base) === mode || mode === 'legacy-auto') throw Error('没有可应用的权限更改');
  // Detect a changed base before writing. The daemon has no atomic config CAS.
  if (!equal(await readPermissions(), base)) throw Error('权限配置已更改，请重新读取后确认');
  const next = { ...base, policy: { ...base.policy, preset: mode === 'full_access' ? 'full_access' : 'ask' },
    interaction: { ...base.interaction, auto_approve_ask: mode === 'auto' },
    approval: { model_kind: 'chat', timeout_ms: 30000, on_error: 'ask', on_ask: 'user', ...base.approval,
      chat_model_id: mode === 'auto' ? base.approval?.chat_model_id?.trim() || 'fast' : base.approval?.chat_model_id ?? '',
      strategy: mode === 'auto' ? 'model' : 'interactive' } };
  await daemonSdk.config.set({ path: 'tool_permissions', value: next });
  const saved = await readPermissions();
  if (!equal(saved, next)) throw Error('权限配置回读不一致，请检查当前规则');
  return saved;
}
