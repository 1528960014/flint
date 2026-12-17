import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  formatShortResetCountdown,
  formatUsageAge,
  isBucketResetPassed,
} from '@/features/antigravity/antigravityUsageApi';
import { useAntigravityAuthStore } from '@/features/antigravity/useAntigravityAuthStore';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import type {
  AntigravityAccountRecord,
  AntigravityAuthSnapshot,
  AntigravityUsageBucket,
  AntigravityUsageSnapshot,
} from '@/features/antigravity/types';

/** Maximum age (10 minutes) for a quota snapshot to qualify as authoritative live data (P0-07). */
export const QUOTA_LIVE_TTL_MS = 10 * 60_000;
/** Maximum allowed forward clock skew (2 minutes); timestamps further in the future are rejected (P1-D). */
export const MAX_FUTURE_CLOCK_SKEW_MS = 2 * 60_000;

export interface VibeQuotaWindow {
  id: string;
  name: string;
  window: 'weekly' | '5h' | 'other';
  /** Last observed remaining percent (never fabricated as 100% after reset time). */
  remainingPercent: number;
  usedPercent: number;
  resetsAt?: string;
  resetCountdown: string | null;
  resetPassed: boolean;
}

export interface VibeQuotaPool {
  id: string;
  name: string;
  shortName: string;
  description?: string;
  weekly?: VibeQuotaWindow;
  fiveHour?: VibeQuotaWindow;
  otherWindows: VibeQuotaWindow[];
}

export interface VibeQuotaAccountOption {
  id: string;
  email?: string;
  label: string;
  authKind: AntigravityAccountRecord['authKind'];
  active: boolean;
  /** Strictly matches observed remaining % across this account's pools (never fabricated 100% after reset). */
  minRemaining: number | null;
}

export type VibeQuotaFreshness =
  | 'live'
  | 'cached'
  | 'stale_ttl'
  | 'stale_reset_passed'
  | 'refreshing'
  | 'signed_out'
  | 'expired'
  | 'cli_missing'
  | 'unsupported'
  | 'unavailable';

export interface VibeProviderQuota {
  providerId: string;
  supported: boolean;
  freshness: VibeQuotaFreshness;
  status: 'ok' | 'loading' | 'unavailable' | 'signed_out' | 'unsupported' | 'cli_missing' | 'update_required';
  /**
   * Single authoritative live-quota gate (P0-07):
   * true ONLY when backend is available, auth status is strictly 'signed_in',
   * target account is valid Google OAuth, snapshot is non-cached, within QUOTA_LIVE_TTL_MS,
   * and no window has passed its reset timestamp.
   */
  canDisplayLiveQuota: boolean;
  /**
   * True when auth is healthy ('signed_in') and historical/cached pools exist,
   * but the data is NOT live (cached, TTL-expired, reset-passed, or mid-refresh).
   * UI may display these pools ONLY with explicit historical/stale framing and a refresh CTA.
   */
  hasHistoricalQuota: boolean;
  /** Currently inspected account (view-only unless user explicitly switches global active account). */
  viewingAccountId?: string;
  /** Flint's real globally active Antigravity account id (may be 'adc'). */
  activeAccountId?: string | null;
  isViewingActiveAccount: boolean;
  accountEmail?: string;
  accountLabel?: string;
  accounts: VibeQuotaAccountOption[];
  planLabel?: string;
  engineBadge: string;
  /** i18n key for the engine badge; resolved by localizeVibeQuotaCopy before display. */
  engineBadgeKey?: string;
  pools: VibeQuotaPool[];
  primaryPool: VibeQuotaPool | null;
  /** Pool with lowest observed remaining % across all pools (P1-14). */
  tightestPool: { pool: VibeQuotaPool; remainingPercent: number } | null;
  checkedAt?: string;
  staleLabel: string | null;
  message?: string;
  /** i18n key for the blocked-state message; resolved by localizeVibeQuotaCopy before display. */
  messageKey?: string;
  /** Interpolation params for messageKey (e.g. {{mode}}). */
  messageParams?: Record<string, unknown>;
  refreshing: boolean;
  anyRefreshing: boolean;
  switchingAccount: boolean;
}

/** Resolve i18n keys (badge / message / synthesized window names) into display strings at the hook boundary. */
export function localizeVibeQuotaCopy<T extends VibeProviderQuota>(
  quota: T,
  translate: (key: string, params?: Record<string, unknown>) => string,
): VibeProviderQuota {
  const localizeName = (name: string) => (name.startsWith('home.') ? translate(name) : name);
  return {
    ...quota,
    engineBadge: quota.engineBadgeKey ? translate(quota.engineBadgeKey) : quota.engineBadge,
    ...(quota.messageKey ? { message: translate(quota.messageKey, quota.messageParams) } : {}),
    pools: quota.pools.map((pool) => ({
      ...pool,
      name: localizeName(pool.name),
      weekly: pool.weekly ? { ...pool.weekly, name: localizeName(pool.weekly.name) } : undefined,
      fiveHour: pool.fiveHour ? { ...pool.fiveHour, name: localizeName(pool.fiveHour.name) } : undefined,
      otherWindows: pool.otherWindows.map((win) => ({ ...win, name: localizeName(win.name) })),
    })),
  };
}

function readAuthenticChannelProtocol(
  channel: { protocol?: string; rawProtocol?: string | null } | null | undefined,
): string {
  if (!channel) return '';
  if ('rawProtocol' in channel) {
    return (channel.rawProtocol ?? '').trim().toLowerCase();
  }
  return (channel.protocol ?? '').trim().toLowerCase();
}

/**
 * Strict official Antigravity channel matcher (P1-18 & Round 3/4):
 * - Uses authentic backend `rawProtocol` when present on projected `HomeChannelNode`, so display fallback
 *   subtitles (e.g. model names when legacy/Tauri ledgers omit `protocol`) never trigger false rejection.
 * - Rejects explicitly non-Antigravity protocols (e.g. `protocol=openai` with custom display name "Antigravity").
 * - Prefers trusted protocol/key identifiers; only falls back to display name when protocol is empty or generic `acp`.
 */
export function isAntigravityChannel(
  channel: { id?: string; key?: string; name?: string; protocol?: string; rawProtocol?: string | null } | null | undefined,
): boolean {
  if (!channel) return false;
  const key = (channel.key ?? channel.id ?? '').trim().toLowerCase();
  const name = (channel.name ?? '').trim().toLowerCase();
  const proto = readAuthenticChannelProtocol(channel);

  if (/\bnot[-_\s]?antigravity\b/.test(`${key} ${name}`)) return false;
  if (proto === 'acp:antigravity' || proto === 'acp:agy' || proto === 'antigravity') return true;
  // Explicitly reject known non-Antigravity protocols even if a user named their custom channel "Antigravity"
  if (proto && proto !== 'acp') return false;
  if (/^(acp:)?(antigravity|agy)([:_-]|$)/.test(key)) return true;
  if (/^g[-_:]antigravity$/.test(key)) return true;
  if (/^channel:(acp:)?(antigravity|agy)([:_-]|$)/.test(key)) return true;
  if (name === 'antigravity' || name === 'google antigravity' || name === 'agy') return true;
  return false;
}

export function isOfficialAntigravityProtocol(
  channel: { protocol?: string; rawProtocol?: string | null } | null | undefined,
): boolean {
  const proto = readAuthenticChannelProtocol(channel);
  return proto === 'acp:antigravity' || proto === 'acp:agy' || proto === 'antigravity';
}

function mapBucketToWindow(bucket: AntigravityUsageBucket, nowMs: number): VibeQuotaWindow {
  const resetPassed = isBucketResetPassed(bucket, nowMs);
  // Keep last observed remaining % instead of fabricating 100% after reset time (P1-13)
  const remainingPercent = Math.max(0, Math.min(100, Math.round(bucket.remainingPercent * 10) / 10));
  const usedPercent = Math.max(0, Math.min(100, Math.round((100 - remainingPercent) * 10) / 10));
  const winType: VibeQuotaWindow['window'] =
    bucket.window === 'weekly' ? 'weekly' : bucket.window === '5h' ? '5h' : 'other';
  return {
    id: bucket.id,
    name: bucket.name || (winType === 'weekly' ? 'home.modelsView.poolWeeklyName' : winType === '5h' ? 'home.modelsView.poolFiveHourName' : bucket.window),
    window: winType,
    remainingPercent,
    usedPercent,
    ...(bucket.resetsAt ? { resetsAt: bucket.resetsAt } : {}),
    resetCountdown: formatShortResetCountdown(bucket.resetsAt, nowMs),
    resetPassed,
  };
}

function buildAntigravityPools(usage: AntigravityUsageSnapshot | null | undefined, nowMs: number): VibeQuotaPool[] {
  if (!usage || usage.status !== 'ok' || usage.groups.length === 0) return [];
  return usage.groups.map((group, idx) => {
    const trimmed = group.name.trim() || `Pool ${idx + 1}`;
    const isGemini = /gemini/i.test(trimmed);
    const isThirdParty = /claude|gpt/i.test(trimmed);
    const shortName = isGemini ? 'Gemini' : isThirdParty ? 'Claude & GPT' : trimmed;
    const weeklyBucket = group.buckets.find((b) => b.window === 'weekly');
    const fiveHourBucket = group.buckets.find((b) => b.window === '5h');
    // Unknown windows go to otherWindows — NEVER stuffed into weekly (P1-14)
    const otherBuckets = group.buckets.filter((b) => b !== weeklyBucket && b !== fiveHourBucket);

    return {
      id: `${shortName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${idx}`,
      name: trimmed,
      shortName,
      ...(group.description ? { description: group.description } : {}),
      ...(weeklyBucket ? { weekly: mapBucketToWindow(weeklyBucket, nowMs) } : {}),
      ...(fiveHourBucket ? { fiveHour: mapBucketToWindow(fiveHourBucket, nowMs) } : {}),
      otherWindows: otherBuckets.map((b) => mapBucketToWindow(b, nowMs)),
    };
  });
}

function computeTightestPool(pools: VibeQuotaPool[]): { pool: VibeQuotaPool; remainingPercent: number } | null {
  let best: { pool: VibeQuotaPool; remainingPercent: number } | null = null;
  for (const pool of pools) {
    const values = [
      pool.weekly?.remainingPercent,
      pool.fiveHour?.remainingPercent,
      ...pool.otherWindows.map((w) => w.remainingPercent),
    ].filter((v): v is number => typeof v === 'number');
    if (!values.length) continue;
    const minVal = Math.min(...values);
    if (!best || minVal < best.remainingPercent) {
      best = { pool, remainingPercent: minVal };
    }
  }
  return best;
}

/**
 * Pure projection of Antigravity quota state — easily testable in isolation.
 * Enforces P0-06 (ADC never falls back to accounts[0]), P0-07 (strict live gate:
 * requires signed_in + backendAvailable + non-cached + within TTL + not reset-passed),
 * P1-13 (observed remaining % consistent across pools and accounts[].minRemaining),
 * and P1-14 (unknown windows).
 */
export function buildAntigravityProviderQuota(params: {
  snapshot: AntigravityAuthSnapshot;
  viewingAccountId: string | null;
  refreshingUsageAccountId: string | null;
  switchingAccountId: string | null;
  nowMs: number;
}): VibeProviderQuota {
  const { snapshot, viewingAccountId, refreshingUsageAccountId, switchingAccountId, nowMs } = params;

  // Compute accounts[].minRemaining from observed pools (never inflated to 100% on resetPassed - P0-07/P1-13)
  const accounts: VibeQuotaAccountOption[] = snapshot.accounts.map((acc) => {
    const accPools = buildAntigravityPools(acc.usage, nowMs);
    const tightest = computeTightestPool(accPools);
    return {
      id: acc.id,
      ...(acc.email ? { email: acc.email } : {}),
      label: acc.displayName || acc.email || acc.id,
      authKind: acc.authKind,
      active: acc.id === snapshot.activeAccountId,
      minRemaining: tightest?.remainingPercent ?? null,
    };
  });

  // Resolve real active account WITHOUT falling back to accounts[0] when activeAccountId is set (e.g. 'adc') (P0-06)
  const isAdcOrVertexActive =
    snapshot.activeAccountId === 'adc'
    || (snapshot.authKind === 'vertex' && !snapshot.accounts.some((a) => a.id === snapshot.activeAccountId));

  const realActiveAccount = snapshot.activeAccountId
    ? snapshot.accounts.find((a) => a.id === snapshot.activeAccountId) ?? null
    : snapshot.accounts.find((a) => a.active) ?? null;

  // View-only selection: if user explicitly picked an account to inspect, show it; else follow active account
  const targetAccount = viewingAccountId
    ? snapshot.accounts.find((a) => a.id === viewingAccountId) ?? realActiveAccount
    : realActiveAccount;

  const isViewingActiveAccount = !viewingAccountId || targetAccount?.id === realActiveAccount?.id;
  const anyRefreshing = Boolean(refreshingUsageAccountId);
  const isRefreshingTarget = Boolean(targetAccount && refreshingUsageAccountId === targetAccount.id);

  const blockedBase = {
    providerId: 'antigravity',
    canDisplayLiveQuota: false,
    hasHistoricalQuota: false,
    activeAccountId: snapshot.activeAccountId,
    isViewingActiveAccount: true,
    accounts,
    pools: [] as VibeQuotaPool[],
    primaryPool: null,
    tightestPool: null,
    staleLabel: null,
    anyRefreshing,
    switchingAccount: Boolean(switchingAccountId),
  };

  // Hard gate 1: desktop backend must be available (P0-07)
  if (!snapshot.backendAvailable) {
    return {
      ...blockedBase,
      supported: false,
      freshness: 'unavailable',
      status: 'unavailable',
      engineBadge: '',
      engineBadgeKey: 'home.quota.engineBadge',
      messageKey: 'home.quota.serviceUnavailable',
      refreshing: false,
    };
  }

  // Hard gate 2: CLI must be installed (P0-07)
  if (snapshot.status === 'cli_missing') {
    return {
      ...blockedBase,
      supported: true,
      freshness: 'cli_missing',
      status: 'cli_missing',
      engineBadge: '',
      engineBadgeKey: 'home.quota.engineBadgeMissing',
      messageKey: 'home.quota.cliMissing',
      refreshing: false,
    };
  }

  // Hard gate 3: signed_out or expired NEVER exposes cached pools (P0-07)
  if (snapshot.status === 'signed_out' || snapshot.status === 'expired') {
    return {
      ...blockedBase,
      supported: true,
      freshness: snapshot.status,
      status: 'signed_out',
      engineBadge: '',
      engineBadgeKey: 'home.quota.engineBadge',
      messageKey: snapshot.status === 'expired' ? 'home.quota.expired' : 'home.quota.signedOut',
      refreshing: false,
    };
  }

  // Hard gate 4: unavailable auth status ALWAYS blocks even when backendAvailable=true (P0-07)
  if (snapshot.status === 'unavailable') {
    return {
      ...blockedBase,
      supported: true,
      freshness: 'unavailable',
      status: 'unavailable',
      engineBadge: '',
      engineBadgeKey: 'home.quota.engineBadge',
      messageKey: 'home.quota.authUnavailable',
      refreshing: false,
    };
  }

  // Hard gate 5: checking auth status ALWAYS stays loading even if old cached accounts exist (P0-07)
  if (snapshot.status === 'checking') {
    return {
      ...blockedBase,
      supported: true,
      freshness: 'refreshing',
      status: 'loading',
      engineBadge: '',
      engineBadgeKey: 'home.quota.engineBadge',
      messageKey: 'home.quota.checkingAuth',
      refreshing: true,
      anyRefreshing: true,
    };
  }

  // Only snapshot.status === 'signed_in' may proceed past this point!
  if (snapshot.status !== 'signed_in') {
    return {
      ...blockedBase,
      supported: true,
      freshness: 'unavailable',
      status: 'unavailable',
      engineBadge: '',
      engineBadgeKey: 'home.quota.engineBadge',
      messageKey: 'home.quota.authUnknown',
      refreshing: false,
    };
  }

  // Explicitly handle ADC / Vertex / API Key (P0-06)
  if ((isAdcOrVertexActive && !viewingAccountId) || (targetAccount && targetAccount.authKind !== 'google_oauth')) {
    const modeLabel = isAdcOrVertexActive
      ? 'ADC / Vertex'
      : targetAccount?.authKind === 'api_key'
        ? 'API Key'
        : 'Vertex';
    return {
      ...blockedBase,
      supported: true,
      freshness: 'unsupported',
      status: 'unsupported',
      viewingAccountId: targetAccount?.id,
      isViewingActiveAccount,
      accountLabel: targetAccount?.displayName || (isAdcOrVertexActive ? 'Application Default Credentials (ADC)' : undefined),
      planLabel: modeLabel,
      engineBadge: '',
      engineBadgeKey: 'home.quota.engineBadge',
      messageKey: 'home.quota.modeNoQuota',
      messageParams: { mode: modeLabel },
      refreshing: false,
    };
  }

  if (!targetAccount) {
    return {
      ...blockedBase,
      supported: true,
      freshness: 'signed_out',
      status: 'signed_out',
      engineBadge: '',
      engineBadgeKey: 'home.quota.engineBadge',
      messageKey: 'home.quota.noAccounts',
      refreshing: false,
    };
  }

  const usage = targetAccount.usage ?? null;
  const pools = buildAntigravityPools(usage, nowMs);
  const primaryPool = pools.find((p) => p.shortName === 'Gemini') ?? pools[0] ?? null;
  const tightestPool = computeTightestPool(pools);
  const anyResetPassed = pools.some(
    (p) =>
      p.weekly?.resetPassed
      || p.fiveHour?.resetPassed
      || p.otherWindows.some((w) => w.resetPassed),
  );
  const checkedAtMs = usage?.checkedAt ? Date.parse(usage.checkedAt) : NaN;
  const rawAgeMs = Number.isFinite(checkedAtMs) ? nowMs - checkedAtMs : NaN;
  // Reject missing, unparseable, expired, or anomalous future timestamps (> 2m ahead) from live gate (P0-07 & P1-D)
  const isFreshByTtl =
    Number.isFinite(rawAgeMs)
    && rawAgeMs >= -MAX_FUTURE_CLOCK_SKEW_MS
    && rawAgeMs <= QUOTA_LIVE_TTL_MS;

  let status: VibeProviderQuota['status'] = 'unavailable';
  let freshness: VibeQuotaFreshness = 'unavailable';
  if (isRefreshingTarget && pools.length === 0) {
    status = 'loading';
    freshness = 'refreshing';
  } else if (usage && usage.status === 'ok' && pools.length > 0) {
    status = 'ok';
    freshness = isRefreshingTarget
      ? 'refreshing'
      : anyResetPassed
        ? 'stale_reset_passed'
        : !isFreshByTtl
          ? 'stale_ttl'
          : usage.cached
            ? 'cached'
            : 'live';
  } else if (usage) {
    status = usage.status;
    freshness =
      usage.status === 'signed_out'
        ? 'signed_out'
        : usage.status === 'cli_missing'
          ? 'cli_missing'
          : usage.status === 'unsupported'
            ? 'unsupported'
            : 'unavailable';
  }

  // Single authoritative live-quota gate (P0-07)
  const canDisplayLiveQuota = Boolean(
    status === 'ok'
    && primaryPool !== null
    && freshness === 'live',
  );
  const hasHistoricalQuota = Boolean(
    status === 'ok'
    && primaryPool !== null
    && !canDisplayLiveQuota,
  );

  return {
    providerId: 'antigravity',
    supported: true,
    freshness,
    status,
    canDisplayLiveQuota,
    hasHistoricalQuota,
    viewingAccountId: targetAccount.id,
    activeAccountId: snapshot.activeAccountId,
    isViewingActiveAccount,
    ...(targetAccount.email ? { accountEmail: targetAccount.email } : {}),
    accountLabel: targetAccount.displayName || targetAccount.email || targetAccount.id,
    accounts,
    planLabel: 'Google OAuth',
    engineBadge: '',
    engineBadgeKey: 'home.quota.engineBadge',
    pools,
    primaryPool,
    tightestPool,
    ...(usage?.checkedAt ? { checkedAt: usage.checkedAt } : {}),
    staleLabel: formatUsageAge(usage?.checkedAt, nowMs),
    ...(usage?.message ? { message: usage.message } : {}),
    refreshing: isRefreshingTarget,
    anyRefreshing,
    switchingAccount: Boolean(switchingAccountId),
  };
}

export interface UseVibeQuotaProvidersResult {
  antigravity: VibeProviderQuota;
  /** View-only inspection of another account's quota without switching Flint's global account (P1-16). */
  inspectAntigravityAccount: (accountId: string) => void;
  /** Explicit global account switch with boolean result (P1-16). */
  switchGlobalAntigravityAccount: (accountId: string) => Promise<boolean>;
  refreshAntigravity: () => Promise<void>;
  getQuotaForChannel: (channel: { id?: string; key?: string; name?: string; protocol?: string } | null | undefined) => VibeProviderQuota | null;
}

export function useVibeQuotaProviders(isActive: boolean): UseVibeQuotaProvidersResult {
  const { t: tQuota } = useI18n('scenes/personal-overview');
  const surfaceScope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const snapshot = useAntigravityAuthStore((s) => s.snapshot);
  const initialized = useAntigravityAuthStore((s) => s.initialized);
  const refreshingUsageAccountId = useAntigravityAuthStore((s) => s.refreshingUsageAccountId);
  const switchingAccountId = useAntigravityAuthStore((s) => s.switchingAccountId);
  const initialize = useAntigravityAuthStore((s) => s.initialize);
  const refreshAccountUsage = useAntigravityAuthStore((s) => s.refreshAccountUsage);
  const switchAccount = useAntigravityAuthStore((s) => s.switchAccount);

  const [viewingAccountId, setViewingAccountId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const trailingRefreshRef = useRef<{ epoch: number; accountId: string } | null>(null);
  const autoProbedIdsRef = useRef<Set<string>>(new Set());

  // Isolate viewingAccountId, trailing refresh queue, and auto-probe set per surface epoch (P0-09)
  useEffect(() => {
    setViewingAccountId(null);
    trailingRefreshRef.current = null;
    autoProbedIdsRef.current.clear();
  }, [surfaceScope.epoch]);

  // Reset view-only selection when activeAccountId changes externally
  useEffect(() => {
    setViewingAccountId(null);
  }, [snapshot.activeAccountId]);

  useEffect(() => {
    if (isActive && !initialized) {
      initialize();
    }
  }, [isActive, initialized, initialize, surfaceScope.epoch]);

  // Live 30s clock tick so countdowns, TTL, and staleLabel never freeze (P1-12 & P0-07)
  useEffect(() => {
    if (!isActive || typeof window === 'undefined') return;
    setNowMs(Date.now());
    const tick = () => {
      if (document.visibilityState !== 'hidden') {
        setNowMs(Date.now());
      }
    };
    const timer = window.setInterval(tick, 30_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [isActive]);

  const antigravity = useMemo(
    () =>
      localizeVibeQuotaCopy(
        buildAntigravityProviderQuota({
          snapshot,
          viewingAccountId,
          refreshingUsageAccountId,
          switchingAccountId,
          nowMs,
        }),
        tQuota,
      ),
    [snapshot, viewingAccountId, refreshingUsageAccountId, switchingAccountId, nowMs, tQuota],
  );

  // Auto-probe once per surface+account when signed-in OAuth account lacks fresh live quota (P0-07 & P1-11)
  useEffect(() => {
    if (!isActive || snapshot.status !== 'signed_in' || !snapshot.backendAvailable) return;
    const targetId = antigravity.viewingAccountId;
    if (!targetId || antigravity.status === 'unsupported') return;
    if (antigravity.canDisplayLiveQuota || antigravity.refreshing || antigravity.anyRefreshing) return;
    const probeKey = `${surfaceScope.epoch}:${targetId}`;
    if (autoProbedIdsRef.current.has(probeKey)) return;
    autoProbedIdsRef.current.add(probeKey);
    const force =
      antigravity.freshness === 'stale_reset_passed'
      || antigravity.freshness === 'stale_ttl'
      || antigravity.freshness === 'cached';
    void refreshAccountUsage(targetId, { force });
  }, [isActive, surfaceScope.epoch, snapshot.status, snapshot.backendAvailable, antigravity, refreshAccountUsage]);

  // Execute queued trailing refresh once an in-flight refresh on another account finishes (same surface epoch only - P0-09 & P1-15)
  useEffect(() => {
    const pending = trailingRefreshRef.current;
    if (refreshingUsageAccountId || !pending) return;
    trailingRefreshRef.current = null;
    if (pending.epoch !== surfaceScope.epoch || !surfaceScope.isCurrent()) return;
    void refreshAccountUsage(pending.accountId, { force: true });
  }, [refreshingUsageAccountId, surfaceScope, refreshAccountUsage]);

  const refreshAntigravity = useCallback(async () => {
    const targetId = antigravity.viewingAccountId;
    if (!targetId || antigravity.status === 'unsupported' || antigravity.status === 'signed_out') return;
    if (refreshingUsageAccountId && refreshingUsageAccountId !== targetId) {
      trailingRefreshRef.current = { epoch: surfaceScope.epoch, accountId: targetId };
      return;
    }
    await refreshAccountUsage(targetId, { force: true });
  }, [antigravity.viewingAccountId, antigravity.status, refreshingUsageAccountId, surfaceScope.epoch, refreshAccountUsage]);

  const inspectAntigravityAccount = useCallback((accountId: string) => {
    setViewingAccountId(accountId || null);
    if (!accountId) return;
    const acc = snapshot.accounts.find((a) => a.id === accountId);
    if (acc && acc.authKind === 'google_oauth' && !acc.usage) {
      if (refreshingUsageAccountId && refreshingUsageAccountId !== accountId) {
        trailingRefreshRef.current = { epoch: surfaceScope.epoch, accountId };
      } else if (!refreshingUsageAccountId) {
        void refreshAccountUsage(accountId, { force: false });
      }
    }
  }, [snapshot.accounts, refreshingUsageAccountId, surfaceScope.epoch, refreshAccountUsage]);

  const switchGlobalAntigravityAccount = useCallback(async (accountId: string): Promise<boolean> => {
    if (!accountId) return false;
    const ok = await switchAccount(accountId);
    if (ok) {
      setViewingAccountId(null);
    }
    return ok;
  }, [switchAccount]);

  const getQuotaForChannel = useCallback(
    (channel: { id?: string; key?: string; name?: string; protocol?: string } | null | undefined): VibeProviderQuota | null => {
      if (isAntigravityChannel(channel)) {
        return antigravity;
      }
      return null;
    },
    [antigravity],
  );

  return {
    antigravity,
    inspectAntigravityAccount,
    switchGlobalAntigravityAccount,
    refreshAntigravity,
    getQuotaForChannel,
  };
}
