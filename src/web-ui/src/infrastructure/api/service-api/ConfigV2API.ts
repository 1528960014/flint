import { api } from './ApiClient';

export type ConfigPatchKind = 'set' | 'unset';

export interface ConfigPatchOp {
  path: string;
  op: ConfigPatchKind;
  value?: unknown;
}

export interface ConfigPatchRequest {
  expected_revision?: number;
  ops: ConfigPatchOp[];
}

export interface ConfigPatchErrorItem {
  path: string;
  code: string;
  message: string;
}

export interface ConfigPatchResponse {
  revision: number;
  effective_values: Record<string, unknown>;
}

export interface ConfigDescriptorV2 {
  path: string;
  rowId: string;
  label: string;
  group: string;
  valueType: 'boolean' | 'integer' | 'string' | 'secret';
  nullable: boolean;
  defaultValue: unknown;
  effectiveValue: unknown;
  valueSource: 'user' | 'default';
  min?: number;
  max?: number;
  allowedValues?: string[];
  applyPolicy: 'immediate' | 'next_session' | 'restart_required';
  aiPermission: 'read' | 'change' | 'confirm' | 'open_only';
  secretKey?: string;
  aliases?: string[];
}

export interface ConfigHealthReportV2 {
  revision: number;
  disk_file: {
    path: string;
    exists: boolean;
    readable: boolean;
    parse_ok: boolean;
    error?: string;
    line?: number;
    column?: number;
  };
  runtime_schema: {
    ok: boolean;
    errors: Array<{ severity: string; path?: string; message: string }>;
    warnings: Array<{ severity: string; path?: string; message: string }>;
  };
}

export type SecretStateV2 = 'configured' | 'not_configured' | 'unavailable';
export type SecretStorageV2 = 'os_keychain' | 'protected_file';

export interface SecretStatusV2 {
  key: string;
  state: SecretStateV2;
  storage: SecretStorageV2;
}

/** True when a host rejects a Wave 3 RPC purely because the daemon build is older. */
export function isUnsupportedRpcError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return /method not found|-32601|unknown command|not implemented/i.test(raw);
}

export async function patchConfigV2(request: ConfigPatchRequest): Promise<ConfigPatchResponse> {
  return await api.invoke<ConfigPatchResponse>('patch_config', { request }, { retries: 0 });
}

export async function describeConfigV2(): Promise<{ revision: number; descriptors: ConfigDescriptorV2[] }> {
  return await api.invoke('describe_config', { request: {} });
}

export async function getConfigHealthV2(): Promise<ConfigHealthReportV2> {
  return await api.invoke<ConfigHealthReportV2>('get_config_health', { request: {} });
}

export async function secretStatusV2(key: string): Promise<SecretStatusV2> {
  return await api.invoke<SecretStatusV2>('secret_status', { request: { key } });
}

export async function secretSetV2(key: string, value: string): Promise<SecretStatusV2> {
  return await api.invoke<SecretStatusV2>('secret_set', { request: { key, value } }, { retries: 0 });
}

export async function secretClearV2(key: string): Promise<SecretStatusV2> {
  return await api.invoke<SecretStatusV2>('secret_clear', { request: { key } }, { retries: 0 });
}
