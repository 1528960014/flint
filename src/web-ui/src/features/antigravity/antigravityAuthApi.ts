import { api } from '@/infrastructure/api/service-api/ApiClient';
import { getActiveSurfaceId, type DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import {
  invalidateAntigravityUsageCache,
  normalizeAntigravityUsageSnapshot,
} from './antigravityUsageApi';
import type {
  AntigravityAccountList,
  AntigravityAccountRecord,
  AntigravityAuthKind,
  AntigravityAuthSnapshot,
  AntigravityAuthStatus,
  AntigravityListAccountsRequest,
  AntigravityRemoveAccountRequest,
  AntigravitySetApiKeyRequest,
  AntigravitySignInFlow,
  AntigravitySignInPhase,
  AntigravitySignInRequest,
  AntigravitySignInResult,
  AntigravityStatusRequest,
  AntigravitySwitchAccountRequest,
} from './types';

const log = createLogger('AntigravityAuth');

export const ANTIGRAVITY_AUTH_COMMANDS = {
  status: 'flint_agy_auth_status',
  listAccounts: 'flint_agy_auth_list_accounts',
  signIn: 'flint_agy_auth_sign_in',
  switchAccount: 'flint_agy_auth_switch_account',
  removeAccount: 'flint_agy_auth_remove_account',
  setApiKey: 'flint_agy_auth_set_api_key',
} as const;

const STATUS_TIMEOUT_MS = 30_000;
const ACCOUNT_ACTION_TIMEOUT_MS = 90_000;

const unavailableBackends = new Set<DeviceSurfaceId>();
const loggedFailures = new Set<string>();

export class AntigravityAuthIpcError extends Error {
  readonly code: string | null;
  readonly backendUnavailable: boolean;

  constructor(message: string, options: { code?: string | null; backendUnavailable?: boolean } = {}) {
    super(message);
    this.name = 'AntigravityAuthIpcError';
    this.code = options.code ?? extractErrorCode(message);
    this.backendUnavailable = options.backendUnavailable ?? false;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function firstBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function normalizeStatus(value: unknown): AntigravityAuthStatus | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'signed_in':
    case 'signedin':
    case 'ok':
      return 'signed_in';
    case 'signed_out':
    case 'signedout':
      return 'signed_out';
    case 'expired':
      return 'expired';
    case 'checking':
      return 'checking';
    case 'cli_missing':
    case 'climissing':
    case 'missing_cli':
      return 'cli_missing';
    case 'unavailable':
      return 'unavailable';
    default:
      return null;
  }
}

function normalizeAuthKind(value: unknown): AntigravityAuthKind {
  if (typeof value !== 'string') return 'google_oauth';
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'api_key':
    case 'apikey':
    case 'gemini_api_key':
    case 'gemini_api_key_key':
      return 'api_key';
    case 'vertex':
    case 'agent_platform':
    case 'gcloud':
    case 'adc':
      return 'vertex';
    default:
      return 'google_oauth';
  }
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value.trim() : new Date(parsed).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const milliseconds = value > 1_000_000_000_000 ? value : value * 1000;
    return new Date(milliseconds).toISOString();
  }
  return null;
}

function normalizePhase(value: unknown): AntigravitySignInPhase | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'starting':
    case 'waiting':
    case 'verifying':
    case 'failed':
    case 'cancelled':
    case 'expired':
      return normalized;
    case 'signed_in':
    case 'signedin':
      return 'signed_in';
    default:
      return null;
  }
}

function normalizeAccount(
  value: unknown,
  activeAccountId: string | null,
): AntigravityAccountRecord | null {
  const record = asRecord(value);
  const id = firstString(record.id, record.accountId, record.account_id);
  if (!id) return null;
  const email = firstString(record.email);
  const displayName = firstString(record.displayName, record.display_name, record.name) ?? email;
  const active = firstBoolean(record.active, record.isActive, record.is_active);
  const rawUsage = record.usage;
  const usage = rawUsage && typeof rawUsage === 'object'
    ? normalizeAntigravityUsageSnapshot(rawUsage)
    : undefined;
  return {
    id,
    email,
    displayName,
    authKind: normalizeAuthKind(
      record.authKind ?? record.authMethod ?? record.auth_method ?? record.method,
    ),
    geminiDir: firstString(record.geminiDir, record.gemini_dir, record.homePath, record.home_path),
    active: active ?? id === activeAccountId,
    lastVerifiedAt: normalizeTimestamp(
      record.lastVerifiedAt ?? record.last_verified_at ?? record.updatedAt ?? record.updated_at,
    ),
    ...(usage ? { usage } : {}),
  };
}

function normalizeFlow(value: unknown): AntigravitySignInFlow | null {
  const record = asRecord(value);
  const flowId = firstString(record.flowId, record.flow_id);
  const phase = normalizePhase(record.phase);
  // A flow another client owns has no id; it is status, not an actionable flow here.
  if (!flowId || !phase) return null;
  const verificationUrl = firstString(record.verificationUrl, record.verification_url, record.url);
  const error = firstString(record.error);
  return {
    flowId,
    phase,
    ...(verificationUrl ? { verificationUrl } : {}),
    ...(error ? { error } : {}),
  };
}

function deriveStatus(
  record: Record<string, unknown>,
  accounts: AntigravityAccountRecord[],
  activeAccountId: string | null,
  flow: AntigravitySignInFlow | null,
): AntigravityAuthStatus {
  const explicit = normalizeStatus(record.status ?? record.auth);
  if (explicit) return explicit;
  if (
    firstBoolean(record.cliInstalled, record.cli_installed, record.agyInstalled, record.agy_installed) === false
  ) {
    return 'cli_missing';
  }
  if (flow?.phase === 'signed_in') return 'signed_in';
  if (activeAccountId || accounts.some(account => account.active)) return 'signed_in';
  return 'signed_out';
}

function normalizeAccounts(
  value: unknown,
  activeAccountId: string | null,
): AntigravityAccountRecord[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(account => normalizeAccount(account, activeAccountId))
    .filter((account): account is AntigravityAccountRecord => account !== null);
}

function emptyUnavailableSnapshot(error = 'antigravity.backend_unavailable'): AntigravityAuthSnapshot {
  return {
    status: 'unavailable',
    accounts: [],
    activeAccountId: null,
    backendAvailable: false,
    checkedAt: new Date().toISOString(),
    error,
  };
}

export function normalizeAntigravitySnapshot(value: unknown): AntigravityAuthSnapshot {
  const record = asRecord(value);
  const flow = normalizeFlow(record.flow);
  const agyPath = firstString(record.agyPath, record.agy_path, record.cliPath, record.cli_path);
  const cliVersion = firstString(record.cliVersion, record.cli_version, record.agyVersion, record.agy_version);
  const defaultGeminiDir = firstString(
    record.defaultGeminiDir, record.default_gemini_dir, record.geminiDir, record.gemini_dir,
  );

  return {
    ...normalizeAntigravityAccountList(value, flow),
    ...(agyPath ? { agyPath } : {}),
    ...(cliVersion ? { cliVersion } : {}),
    ...(defaultGeminiDir ? { defaultGeminiDir } : {}),
    ...(flow ? { flow } : {}),
  };
}

export function normalizeAntigravityAccountList(value: unknown, flow = normalizeFlow(asRecord(value).flow)): AntigravityAccountList {
  const record = asRecord(value);
  const activeAccountId = firstString(
    record.activeAccountId,
    record.active_account_id,
    record.selectedAccountId,
    record.selected_account_id,
  );
  const accounts = normalizeAccounts(record.accounts, activeAccountId);
  const authKind = record.authKind !== undefined ? record.authKind : record.auth_kind;
  const adcAvailable = firstBoolean(record.adcAvailable, record.adc_available);
  const error = firstString(record.error);
  return {
    accounts,
    activeAccountId,
    ...(authKind !== undefined ? { authKind: authKind === null ? null : normalizeAuthKind(authKind) } : {}),
    ...(adcAvailable != null ? { adcAvailable } : {}),
    status: deriveStatus(record, accounts, activeAccountId, flow),
    backendAvailable: firstBoolean(record.backendAvailable, record.backend_available) !== false,
    checkedAt:
      normalizeTimestamp(record.checkedAt ?? record.checked_at ?? record.detectedAt ?? record.detected_at)
      ?? new Date().toISOString(),
    ...(error ? { error } : {}),
  };
}

function normalizeSignInResult(value: unknown): AntigravitySignInResult {
  const record = asRecord(value);
  const flowId = firstString(record.flowId, record.flow_id, record.id);
  const phase = normalizePhase(record.phase ?? record.status) ?? 'failed';
  if (!flowId) {
    throw new AntigravityAuthIpcError('Antigravity sign-in response did not include a flow id.', {
      code: 'antigravity.invalid_response',
    });
  }
  const verificationUrl = firstString(record.verificationUrl, record.verification_url, record.url);
  const error = firstString(record.error);
  return {
    flowId,
    phase,
    ...(verificationUrl ? { verificationUrl } : {}),
    ...(error ? { error } : {}),
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  const record = asRecord(error);
  return firstString(record.message, record.detail, record.error) ?? 'Unknown Antigravity auth error';
}

export function extractErrorCode(message: string): string | null {
  return /antigravity\.[a-z0-9_.-]+/i.exec(message)?.[0]?.toLowerCase() ?? null;
}

function isMissingCommandError(message: string): boolean {
  const normalized = message.toLowerCase();
  if (normalized.includes('unknown command') || normalized.includes('not registered')) {
    return true;
  }
  if (normalized.includes('not supported') || normalized.includes('unsupported command')) {
    return true;
  }
  return normalized.includes('not found')
    && (normalized.includes('command') || normalized.includes('flint_agy_auth_'));
}

function logFailureOnce(key: string, message: string): void {
  if (loggedFailures.has(key)) return;
  loggedFailures.add(key);
  log.warn('Antigravity auth host command failed', { key, message });
}

async function invoke<
  T,
  R extends
    | AntigravityStatusRequest
    | AntigravityListAccountsRequest
    | AntigravitySignInRequest
    | AntigravitySwitchAccountRequest
    | AntigravityRemoveAccountRequest
    | AntigravitySetApiKeyRequest,
>(command: string, request: R, timeout: number): Promise<T> {
  const surfaceId = getActiveSurfaceId();
  if (!isDesktopRuntime()) {
    throw new AntigravityAuthIpcError('Antigravity auth is only available in the desktop app.', {
      code: 'antigravity.desktop_only',
      backendUnavailable: true,
    });
  }
  if (unavailableBackends.has(surfaceId)) {
    throw new AntigravityAuthIpcError('Antigravity auth host commands are unavailable.', {
      code: 'antigravity.backend_unavailable',
      backendUnavailable: true,
    });
  }

  try {
    const response = await api.invoke<T>(command, { request }, { timeout });
    return response;
  } catch (error) {
    const message = errorMessage(error);
    const code = extractErrorCode(message);
    if (isMissingCommandError(message)) {
      unavailableBackends.add(surfaceId);
      logFailureOnce(command, message);
      throw new AntigravityAuthIpcError(message, {
        code: code ?? 'antigravity.backend_unavailable',
        backendUnavailable: true,
      });
    }
    logFailureOnce(`${command}:${code ?? message.slice(0, 120)}`, message);
    throw new AntigravityAuthIpcError(message, { code });
  }
}

export async function fetchAntigravityAuthStatus(
  request: AntigravityStatusRequest = {},
): Promise<AntigravityAuthSnapshot> {
  if (!isDesktopRuntime() || unavailableBackends.has(getActiveSurfaceId())) {
    return emptyUnavailableSnapshot();
  }
  try {
    const response = await invoke<unknown, AntigravityStatusRequest>(
      ANTIGRAVITY_AUTH_COMMANDS.status,
      request,
      STATUS_TIMEOUT_MS,
    );
    return normalizeAntigravitySnapshot(response);
  } catch (error) {
    if (error instanceof AntigravityAuthIpcError && error.backendUnavailable) {
      return emptyUnavailableSnapshot(error.code ?? 'antigravity.backend_unavailable');
    }
    throw error;
  }
}

export async function fetchAntigravityAccounts(
  request: AntigravityListAccountsRequest = {},
): Promise<AntigravityAccountList> {
  if (!isDesktopRuntime() || unavailableBackends.has(getActiveSurfaceId())) {
    return emptyUnavailableSnapshot();
  }
  try {
    const response = await invoke<unknown, AntigravityListAccountsRequest>(
      ANTIGRAVITY_AUTH_COMMANDS.listAccounts,
      request,
      STATUS_TIMEOUT_MS,
    );
    return normalizeAntigravityAccountList(response);
  } catch (error) {
    if (error instanceof AntigravityAuthIpcError && error.backendUnavailable) {
      return emptyUnavailableSnapshot(error.code ?? 'antigravity.backend_unavailable');
    }
    throw error;
  }
}

export async function startAntigravitySignIn(
  request: Omit<Extract<AntigravitySignInRequest, { action: 'start' }>, 'action'> = {
    intent: 'sign_in',
  },
): Promise<AntigravitySignInResult> {
  const response = await invoke<unknown, AntigravitySignInRequest>(
    ANTIGRAVITY_AUTH_COMMANDS.signIn,
    { action: 'start', ...request },
    STATUS_TIMEOUT_MS,
  );
  return normalizeSignInResult(response);
}

export async function completeAntigravitySignIn(
  flowId: string,
  code: string,
): Promise<AntigravitySignInResult> {
  const response = await invoke<unknown, AntigravitySignInRequest>(
    ANTIGRAVITY_AUTH_COMMANDS.signIn,
    { action: 'complete', flowId, code },
    STATUS_TIMEOUT_MS,
  );
  return normalizeSignInResult(response);
}

export async function cancelAntigravitySignIn(
  flowId: string,
): Promise<AntigravitySignInResult> {
  const response = await invoke<unknown, AntigravitySignInRequest>(
    ANTIGRAVITY_AUTH_COMMANDS.signIn,
    { action: 'cancel', flowId },
    STATUS_TIMEOUT_MS,
  );
  return normalizeSignInResult(response);
}

export async function switchAntigravityAccount(
  accountId: string,
): Promise<AntigravityAccountList> {
  const response = await invoke<unknown, AntigravitySwitchAccountRequest>(
    ANTIGRAVITY_AUTH_COMMANDS.switchAccount,
    { accountId },
    ACCOUNT_ACTION_TIMEOUT_MS,
  );
  return normalizeAntigravityAccountList(response);
}

export async function removeAntigravityAccount(
  accountId: string,
): Promise<AntigravityAccountList> {
  const response = await invoke<unknown, AntigravityRemoveAccountRequest>(
    ANTIGRAVITY_AUTH_COMMANDS.removeAccount,
    { accountId },
    ACCOUNT_ACTION_TIMEOUT_MS,
  );
  invalidateAntigravityUsageCache(accountId);
  return normalizeAntigravityAccountList(response);
}

export async function setAntigravityApiKey(
  apiKey: string,
  geminiDir?: string,
): Promise<AntigravityAccountList> {
  const response = await invoke<unknown, AntigravitySetApiKeyRequest>(
    ANTIGRAVITY_AUTH_COMMANDS.setApiKey,
    { apiKey, ...(geminiDir ? { geminiDir } : {}) },
    ACCOUNT_ACTION_TIMEOUT_MS,
  );
  return normalizeAntigravityAccountList(response);
}

export function isAntigravityBackendUnavailable(error: unknown): boolean {
  return error instanceof AntigravityAuthIpcError && error.backendUnavailable;
}

export function resetAntigravityAuthBackendAvailability(): void {
  unavailableBackends.delete(getActiveSurfaceId());
}

export function resetAntigravityAuthApiForTests(): void {
  unavailableBackends.clear();
  loggedFailures.clear();
}
