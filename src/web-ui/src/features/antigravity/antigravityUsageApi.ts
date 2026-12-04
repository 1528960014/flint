import { api } from '@/infrastructure/api/service-api/ApiClient';
import { isTauriRuntime } from '@/infrastructure/runtime';
import type {
  AntigravityUsageBucket,
  AntigravityUsageGroup,
  AntigravityUsageRequest,
  AntigravityUsageSnapshot,
  AntigravityUsageStatus,
} from './types';

export const ANTIGRAVITY_USAGE_COMMAND = 'flint_agy_auth_usage';

const USAGE_TIMEOUT_MS = 35_000;
const CLIENT_CACHE_TTL_MS = 5 * 60_000;

interface CachedEntry {
  storedAt: number;
  snapshot: AntigravityUsageSnapshot;
}

let cachedUsage: CachedEntry | null = null;
let inFlightUsage: Promise<AntigravityUsageSnapshot> | null = null;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeStatus(value: unknown): AntigravityUsageStatus {
  switch (value) {
    case 'ok':
    case 'unavailable':
    case 'unsupported':
    case 'update_required':
    case 'signed_out':
    case 'cli_missing':
      return value;
    default:
      return 'unavailable';
  }
}

function clampPct(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function normalizeBucket(value: unknown): AntigravityUsageBucket | null {
  const rec = asRecord(value);
  const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : '';
  const window = typeof rec.window === 'string' && rec.window.trim() ? rec.window.trim() : 'other';
  if (!id && typeof rec.remainingPercent !== 'number') return null;
  const remainingPercent = clampPct(rec.remainingPercent);
  const usedPercent = typeof rec.usedPercent === 'number'
    ? clampPct(rec.usedPercent)
    : clampPct(100 - remainingPercent);
  return {
    id: id || window,
    name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : window,
    window,
    remainingPercent,
    usedPercent,
    ...(typeof rec.resetsAt === 'string' && rec.resetsAt.trim() ? { resetsAt: rec.resetsAt.trim() } : {}),
    ...(typeof rec.windowDurationMins === 'number' && Number.isFinite(rec.windowDurationMins)
      ? { windowDurationMins: rec.windowDurationMins }
      : {}),
  };
}

export function normalizeAntigravityUsageSnapshot(raw: unknown): AntigravityUsageSnapshot {
  const rec = asRecord(raw);
  const rawGroups = Array.isArray(rec.groups) ? rec.groups : [];
  const groups: AntigravityUsageGroup[] = [];
  for (const item of rawGroups) {
    const groupRec = asRecord(item);
    const rawBuckets = Array.isArray(groupRec.buckets) ? groupRec.buckets : [];
    const buckets = rawBuckets
      .map(normalizeBucket)
      .filter((b): b is AntigravityUsageBucket => b !== null);
    if (buckets.length === 0) continue;
    groups.push({
      name: typeof groupRec.name === 'string' && groupRec.name.trim()
        ? groupRec.name.trim()
        : 'Antigravity',
      ...(typeof groupRec.description === 'string' && groupRec.description.trim()
        ? { description: groupRec.description.trim() }
        : {}),
      buckets,
    });
  }

  return {
    status: normalizeStatus(rec.status),
    ...(typeof rec.accountId === 'string' && rec.accountId.trim() ? { accountId: rec.accountId.trim() } : {}),
    ...(typeof rec.accountEmail === 'string' && rec.accountEmail.trim()
      ? { accountEmail: rec.accountEmail.trim() }
      : {}),
    groups,
    checkedAt: typeof rec.checkedAt === 'string' && rec.checkedAt.trim()
      ? rec.checkedAt.trim()
      : new Date().toISOString(),
    cached: Boolean(rec.cached),
    ...(typeof rec.message === 'string' && rec.message.trim() ? { message: rec.message.trim() } : {}),
  };
}

export function getCachedAntigravityUsage(): AntigravityUsageSnapshot | null {
  if (!cachedUsage) return null;
  if (Date.now() - cachedUsage.storedAt >= CLIENT_CACHE_TTL_MS) {
    cachedUsage = null;
    return null;
  }
  return { ...cachedUsage.snapshot, cached: true };
}

export function invalidateAntigravityUsageCache(): void {
  cachedUsage = null;
  inFlightUsage = null;
}

export async function fetchAntigravityUsage(
  request: AntigravityUsageRequest = {},
): Promise<AntigravityUsageSnapshot> {
  const force = Boolean(request.force);
  if (!force) {
    const cached = getCachedAntigravityUsage();
    if (cached && (!request.accountId || cached.accountId === request.accountId)) {
      return cached;
    }
    if (inFlightUsage) {
      return inFlightUsage;
    }
  }

  if (!isTauriRuntime()) {
    return {
      status: 'unavailable',
      groups: [],
      checkedAt: new Date().toISOString(),
      cached: false,
      message: '当前非桌面端环境，无法调用 agy usage。',
    };
  }

  const pending = api
    .invoke<unknown>(
      ANTIGRAVITY_USAGE_COMMAND,
      { request },
      { timeout: USAGE_TIMEOUT_MS },
    )
    .then(raw => {
      const normalized = normalizeAntigravityUsageSnapshot(raw);
      if (normalized.status === 'ok') {
        cachedUsage = { storedAt: Date.now(), snapshot: normalized };
      }
      return normalized;
    })
    .catch((error: unknown): AntigravityUsageSnapshot => {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        status: 'unavailable',
        groups: [],
        checkedAt: new Date().toISOString(),
        cached: false,
        message: /not found/i.test(msg)
          ? '桌面端后端尚未升级，请重启应用以启用 Antigravity 配额。'
          : '读取 Antigravity 配额失败，点击刷新重试。',
      };
    })
    .finally(() => {
      if (inFlightUsage === pending) {
        inFlightUsage = null;
      }
    });

  if (!force) {
    inFlightUsage = pending;
  }
  return pending;
}
