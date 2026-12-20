import { api } from '@/infrastructure/api/service-api/ApiClient';
import { getActiveSurfaceId, getActiveSurfaceScope, type DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';

import {
  SYNC_TARGET_DEFINITIONS,
  redactSecrets,
  resolveTargetFilePath,
} from './channelSyncAdapters';
import type {
  ApplyPartialFailure,
  ApplyTargetResult,
  ChannelDraft,
  ChannelSyncResult,
  ConfigWarningCode,
  ConnectionTestResult,
  PreviewTargetResult,
  RemoteModelInfo,
  SyncPlan,
  SyncTargetId,
  SyncTargetStatus,
} from './types';

const log = createLogger('ChannelSync');

export const CHANNEL_SYNC_COMMANDS = {
  listTargets: 'flint_channel_sync_list_targets',
  fetchModels: 'flint_channel_sync_fetch_models',
  testConnection: 'flint_channel_sync_test_connection',
  preview: 'flint_channel_sync_preview',
  apply: 'flint_channel_sync_apply',
} as const;

const TEST_TIMEOUT_MS = 2_000;
const INVOKE_SLACK_MS = 2_000;
const FETCH_TIMEOUT_MS = 20_000;
const PREVIEW_TIMEOUT_MS = 30_000;
const APPLY_TIMEOUT_MS = 60_000;

const unavailableBackends = new Set<DeviceSurfaceId>();
const loggedFailures = new Set<string>();

interface RemoteTargetDescriptor {
  id?: string;
  filePath?: string | null;
  format?: string;
  available?: boolean;
  availability?: string;
  detail?: string;
}

interface ListTargetsResponse {
  targets?: RemoteTargetDescriptor[];
}

interface FetchModelsResponse {
  models?: Array<{
    id?: string;
    displayName?: string;
    ownedBy?: string;
    contextWindow?: number;
  }>;
}

interface RemotePreviewTarget {
  targetId?: string;
  filePath?: string | null;
  format?: string;
  changed?: boolean;
  backupPath?: string;
  redactedBefore?: string;
  redactedAfter?: string;
  warnings?: string[];
}

interface PreviewResponse {
  targets?: RemotePreviewTarget[];
}

interface RemoteAppliedTarget {
  targetId?: string;
  filePath?: string | null;
  backupPath?: string;
}

interface RemotePartialFailure {
  targetId?: string;
  errorCode?: string;
  message?: string;
}

interface ApplyResponse {
  applied?: RemoteAppliedTarget[];
  partialFailures?: RemotePartialFailure[];
}

export class ChannelSyncIpcError extends Error {
  readonly unavailable: boolean;
  readonly reason: 'backend_pending' | 'desktop_only' | null;

  constructor(
    message: string,
    options: { unavailable?: boolean; reason?: 'backend_pending' | 'desktop_only' | null } = {},
  ) {
    super(message);
    this.name = 'ChannelSyncIpcError';
    this.unavailable = options.unavailable ?? false;
    this.reason = options.reason ?? null;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Channel sync request failed';
}

function isMissingCommandError(message: string): boolean {
  const normalized = message.toLowerCase();
  if (
    normalized.includes('unknown command')
    || normalized.includes('not registered')
    || normalized.includes('unsupported command')
  ) {
    return true;
  }
  return normalized.includes('not found')
    && (normalized.includes('command') || normalized.includes('flint_channel_sync_'));
}

function logFailureOnce(key: string, message: string): void {
  if (loggedFailures.has(key)) return;
  loggedFailures.add(key);
  log.warn('Channel sync host command failed', { key, message });
}

function isSyncTargetId(value: string | undefined): value is SyncTargetId {
  return SYNC_TARGET_DEFINITIONS.some(definition => definition.id === value);
}

function normalizeWarnings(values: string[] | undefined): ConfigWarningCode[] {
  const warnings: ConfigWarningCode[] = [];
  for (const value of values ?? []) {
    if (
      value === 'protocol_needs_openai_bridge'
      || value === 'codex_env_key_required'
      || value === 'claude_profile_uses_config_dir'
    ) {
      warnings.push(value);
    }
  }
  return warnings;
}

function fallbackTargets(): SyncTargetStatus[] {
  return SYNC_TARGET_DEFINITIONS.map(definition => ({
    id: definition.id,
    filePath: definition.filePath,
    format: definition.format,
    available: false,
    availability: 'host-unavailable' as const,
  }));
}

function normalizeTargets(response: ListTargetsResponse, channel: ChannelDraft): SyncTargetStatus[] {
  const byId = new Map<string, RemoteTargetDescriptor>();
  for (const target of response.targets ?? []) {
    if (target.id) byId.set(target.id, target);
  }
  return SYNC_TARGET_DEFINITIONS.map(definition => {
    const remote = byId.get(definition.id);
    const availability = remote?.availability;
    return {
      id: definition.id,
      filePath: remote?.filePath ?? resolveTargetFilePath(definition.id, channel),
      format: definition.format,
      available: remote?.available ?? false,
      availability:
        availability === 'ready'
        || availability === 'missing-parent'
        || availability === 'unreadable'
        || availability === 'unsupported'
        || availability === 'host-unavailable'
          ? availability
          : remote?.available ? 'ready' : 'host-unavailable',
      detail: remote?.detail,
    };
  });
}

async function invoke<T>(
  command: string,
  request: Record<string, unknown>,
  timeout: number,
  secrets: string[],
): Promise<T> {
  if (!isDesktopRuntime()) {
    throw new ChannelSyncIpcError('Channel sync runs inside the desktop host.', {
      unavailable: true,
      reason: 'desktop_only',
    });
  }
  const surfaceId = getActiveSurfaceId();
  if (unavailableBackends.has(surfaceId)) {
    throw new ChannelSyncIpcError('Channel sync host commands are not available on this host.', {
      unavailable: true,
      reason: 'backend_pending',
    });
  }
  try {
    return await api.invoke<T>(command, { request }, { timeout });
  } catch (error) {
    const message = redactSecrets(errorMessage(error), secrets);
    if (isMissingCommandError(message)) {
      unavailableBackends.add(surfaceId);
      logFailureOnce(command, message);
      throw new ChannelSyncIpcError(message, {
        unavailable: true,
        reason: 'backend_pending',
      });
    }
    logFailureOnce(`${command}:${message.slice(0, 120)}`, message);
    throw new ChannelSyncIpcError(message);
  }
}

function unavailableResult<T>(error: ChannelSyncIpcError): ChannelSyncResult<T> {
  if (error.reason === 'desktop_only') {
    return { status: 'desktop_only', message: error.message };
  }
  if (error.reason === 'backend_pending') {
    return { status: 'backend_pending', message: error.message };
  }
  return { status: 'error', message: error.message };
}

export async function listChannelSyncTargets(
  channel: ChannelDraft,
): Promise<ChannelSyncResult<SyncTargetStatus[]>> {
  if (!isDesktopRuntime()) {
    return {
      status: 'desktop_only',
      message: 'Channel sync runs inside the desktop host.',
    };
  }
  try {
    const response = await invoke<ListTargetsResponse>(
      CHANNEL_SYNC_COMMANDS.listTargets,
      {},
      10_000,
      [],
    );
    return { status: 'ok', data: normalizeTargets(response ?? {}, channel) };
  } catch (error) {
    if (error instanceof ChannelSyncIpcError && error.unavailable) {
      const result = unavailableResult<SyncTargetStatus[]>(error);
      if (result.status === 'ok' || result.status === 'error') return result;
      return { ...result, fallback: fallbackTargets() };
    }
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Could not read sync targets',
    };
  }
}

export async function fetchChannelModels(
  channel: ChannelDraft,
): Promise<ChannelSyncResult<RemoteModelInfo[]>> {
  try {
    const response = await invoke<FetchModelsResponse>(
      CHANNEL_SYNC_COMMANDS.fetchModels,
      {
        protocol: channel.protocol,
        baseUrl: channel.baseUrl.trim(),
        apiKey: channel.apiKey.trim(),
        timeoutMs: FETCH_TIMEOUT_MS,
      },
      FETCH_TIMEOUT_MS + INVOKE_SLACK_MS,
      [channel.apiKey],
    );
    const models = (response.models ?? [])
      .filter(model => typeof model.id === 'string' && model.id.trim().length > 0)
      .map<RemoteModelInfo>(model => ({
        id: model.id!.trim(),
        displayName: model.displayName?.trim() || undefined,
        ownedBy: model.ownedBy?.trim() || undefined,
        contextWindow:
          typeof model.contextWindow === 'number' && model.contextWindow > 0
            ? model.contextWindow
            : undefined,
      }));
    return { status: 'ok', data: models };
  } catch (error) {
    if (error instanceof ChannelSyncIpcError && error.unavailable) {
      return unavailableResult<RemoteModelInfo[]>(error);
    }
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Could not fetch models',
    };
  }
}

export async function testChannelConnection(
  channel: ChannelDraft,
  modelId?: string,
): Promise<ChannelSyncResult<ConnectionTestResult>> {
  const startedAt = performance.now();
  try {
    const response = await invoke<{
      ok?: boolean;
      latencyMs?: number;
      status?: number;
      errorCode?: string;
      message?: string;
    }>(
      CHANNEL_SYNC_COMMANDS.testConnection,
      {
        protocol: channel.protocol,
        baseUrl: channel.baseUrl.trim(),
        apiKey: channel.apiKey.trim(),
        ...(modelId ? { modelId } : {}),
        timeoutMs: TEST_TIMEOUT_MS,
      },
      TEST_TIMEOUT_MS + INVOKE_SLACK_MS,
      [channel.apiKey],
    );
    const measured = Math.max(0, Math.round(performance.now() - startedAt));
    return {
      status: 'ok',
      data: {
        ok: response.ok === true,
        latencyMs:
          typeof response.latencyMs === 'number' && response.latencyMs >= 0
            ? Math.round(response.latencyMs)
            : measured,
        status: response.status,
        errorCode: response.errorCode,
        message: response.message ? redactSecrets(response.message, [channel.apiKey]) : undefined,
      },
    };
  } catch (error) {
    if (error instanceof ChannelSyncIpcError && error.unavailable) {
      return unavailableResult<ConnectionTestResult>(error);
    }
    const message = redactSecrets(
      error instanceof Error ? error.message : 'Connection test failed',
      [channel.apiKey],
    );
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (/timeout|timed out|deadline/i.test(message)) {
      return {
        status: 'ok',
        data: {
          ok: false,
          latencyMs,
          errorCode: 'timeout',
          message: 'The channel did not answer within 2 seconds.',
        },
      };
    }
    return {
      status: 'error',
      message,
    };
  }
}

export async function previewChannelSync(
  channel: ChannelDraft,
  selectedModelIds: string[],
  targets: SyncTargetId[],
): Promise<ChannelSyncResult<PreviewTargetResult[]>> {
  try {
    const response = await invoke<PreviewResponse>(
      CHANNEL_SYNC_COMMANDS.preview,
      {
        channel,
        selectedModelIds,
        targets,
      },
      PREVIEW_TIMEOUT_MS,
      [channel.apiKey],
    );
    const previews: PreviewTargetResult[] = [];
    for (const target of response.targets ?? []) {
      if (!isSyncTargetId(target.targetId)) continue;
      previews.push({
        targetId: target.targetId,
        filePath: target.filePath ?? null,
        format:
          target.format === 'yaml' || target.format === 'toml' || target.format === 'json'
            ? target.format
            : 'flint-config',
        changed: target.changed === true,
        backupPath: target.backupPath,
        redactedBefore: typeof target.redactedBefore === 'string' ? target.redactedBefore : '',
        redactedAfter: typeof target.redactedAfter === 'string' ? target.redactedAfter : '',
        warnings: normalizeWarnings(target.warnings),
      });
    }
    return { status: 'ok', data: previews };
  } catch (error) {
    if (error instanceof ChannelSyncIpcError && error.unavailable) {
      return unavailableResult<PreviewTargetResult[]>(error);
    }
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Could not preview channel sync',
    };
  }
}

export interface ChannelSyncApplyPayload {
  applied: ApplyTargetResult[];
  partialFailures: ApplyPartialFailure[];
}

export async function applyChannelSync(
  channel: ChannelDraft,
  selectedModelIds: string[],
  targets: SyncTargetId[],
  expectedPreviewHash?: string,
): Promise<ChannelSyncResult<ChannelSyncApplyPayload>> {
  try {
    const scope = getActiveSurfaceScope();
    const response = await invoke<ApplyResponse>(
      CHANNEL_SYNC_COMMANDS.apply,
      {
        channel,
        selectedModelIds,
        targets,
        ...(expectedPreviewHash ? { expectedPreviewHash } : {}),
      },
      APPLY_TIMEOUT_MS,
      [channel.apiKey],
    );
    const applied: ApplyTargetResult[] = [];
    for (const target of response.applied ?? []) {
      if (!isSyncTargetId(target.targetId)) continue;
      applied.push({
        targetId: target.targetId,
        filePath: target.filePath ?? null,
        backupPath: target.backupPath,
      });
    }
    const partialFailures: ApplyPartialFailure[] = [];
    for (const failure of response.partialFailures ?? []) {
      if (!isSyncTargetId(failure.targetId)) continue;
      partialFailures.push({
        targetId: failure.targetId,
        errorCode: failure.errorCode ?? 'invalid_target',
        message: redactSecrets(failure.message ?? 'Sync failed', [channel.apiKey]),
      });
    }
    if (applied.some(item => item.targetId === 'flint')) {
      const { configManager } = await import('@/infrastructure/config/services/ConfigManager');
      scope.assertCurrent('refresh synced models');
      await configManager.refreshAfterChannelSync();
    }
    return { status: 'ok', data: { applied, partialFailures } };
  } catch (error) {
    if (error instanceof ChannelSyncIpcError && error.unavailable) {
      return unavailableResult<ChannelSyncApplyPayload>(error);
    }
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Could not apply channel sync',
    };
  }
}

export function summarizeSyncPlan(plan: SyncPlan): { changed: number; unchanged: number; failed: number } {
  return {
    changed: plan.targets.filter(target => target.changed).length,
    unchanged: plan.targets.filter(target => !target.changed).length,
    failed: plan.errors.length,
  };
}
