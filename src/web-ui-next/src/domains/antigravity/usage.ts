import {
  daemonSdk,
  type AcpAccountList,
  type AcpAccountSummary,
  type AcpAccountUsageBucket,
  type AcpAccountUsageSnapshot,
  type AcpAuthStatus,
} from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';

export type QuotaTone = 'healthy' | 'warning' | 'danger' | 'reset' | 'muted';

export interface CompactQuotaMetric {
  groupKey: 'gemini' | 'third_party' | 'other';
  shortLabel: string;
  fiveHourRemaining: number | null;
  fiveHourResetPassed: boolean;
  fiveHourResetsAt?: string;
  weeklyRemaining: number | null;
  weeklyResetPassed: boolean;
  weeklyResetsAt?: string;
  tone: QuotaTone;
}

export interface AccountUsageSummary {
  status: string;
  metrics: CompactQuotaMetric[];
  overallTone: QuotaTone;
  minEffectiveRemaining: number | null;
  checkedAt: string;
  staleLabel: string | null;
  message?: string;
}

export interface UsageStatusNotice {
  text: string;
  tone: 'danger' | 'muted';
  title?: string;
}

function clampPct(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function resolveEffectiveRemaining(bucket: AcpAccountUsageBucket, nowMs: number) {
  const targetMs = bucket.resetsAt ? Date.parse(bucket.resetsAt) : NaN;
  const resetPassed = Number.isFinite(targetMs) && targetMs <= nowMs;
  const pct = clampPct(bucket.remainingPercent);
  if (resetPassed && pct < 99.5) return { remaining: 100, resetPassed: true };
  return { remaining: Math.round(pct), resetPassed: false };
}

function toneFromPercent(pct: number, resetPassed = false): QuotaTone {
  if (resetPassed) return 'reset';
  if (pct < 20) return 'danger';
  if (pct < 50) return 'warning';
  return 'healthy';
}

export function formatUsageAge(checkedAt: string | undefined, nowMs = Date.now()): string | null {
  if (!checkedAt) return null;
  const ts = Date.parse(checkedAt);
  if (!Number.isFinite(ts)) return null;
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时前`;
  return `${Math.floor(hr / 24)}天前`;
}

export function formatShortResetCountdown(resetsAt: string | undefined, nowMs = Date.now()): string | null {
  if (!resetsAt) return null;
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 60_000) return '已过重置点';
  const totalMins = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h后重置` : `${days}d后重置`;
  if (hours > 0) return mins > 0 ? `${hours}h${mins}m后重置` : `${hours}h后重置`;
  return `${mins}m后重置`;
}

export function summarizeAccountUsage(
  usage: AcpAccountUsageSnapshot | null | undefined,
  nowMs = Date.now(),
): AccountUsageSummary | null {
  if (!usage) return null;
  const staleLabel = formatUsageAge(usage.checkedAt, nowMs);
  if (usage.status !== 'ok' || !Array.isArray(usage.groups) || usage.groups.length === 0) {
    return {
      status: usage.status,
      metrics: [],
      overallTone: usage.status === 'signed_out' ? 'danger' : 'muted',
      minEffectiveRemaining: null,
      checkedAt: usage.checkedAt,
      staleLabel,
      message: usage.message,
    };
  }
  const metrics: CompactQuotaMetric[] = usage.groups.map(group => {
    const name = group.name.trim();
    const isGemini = /gemini/i.test(name);
    const isThirdParty = /claude|gpt/i.test(name);
    const fiveHour = group.buckets.find(b => b.window === '5h');
    const weekly = group.buckets.find(b => b.window === 'weekly');
    const fh = fiveHour ? resolveEffectiveRemaining(fiveHour, nowMs) : null;
    const wk = weekly ? resolveEffectiveRemaining(weekly, nowMs) : null;
    const values = [fh?.remaining, wk?.remaining].filter((v): v is number => typeof v === 'number');
    const worst = values.length > 0 ? Math.min(...values) : 100;
    const allResetPassed = Boolean((fh?.resetPassed || !fh) && (wk?.resetPassed || !wk) && (fh?.resetPassed || wk?.resetPassed));
    return {
      groupKey: isGemini ? 'gemini' : isThirdParty ? 'third_party' : 'other',
      shortLabel: isGemini ? 'Gemini' : isThirdParty ? 'Claude/GPT' : name,
      fiveHourRemaining: fh ? fh.remaining : null,
      fiveHourResetPassed: fh?.resetPassed ?? false,
      ...(fiveHour?.resetsAt ? { fiveHourResetsAt: fiveHour.resetsAt } : {}),
      weeklyRemaining: wk ? wk.remaining : null,
      weeklyResetPassed: wk?.resetPassed ?? false,
      ...(weekly?.resetsAt ? { weeklyResetsAt: weekly.resetsAt } : {}),
      tone: toneFromPercent(worst, allResetPassed && worst >= 99.5),
    };
  });
  const allValues = metrics.flatMap(m => [m.fiveHourRemaining, m.weeklyRemaining].filter((v): v is number => typeof v === 'number'));
  const minEffectiveRemaining = allValues.length > 0 ? Math.min(...allValues) : null;
  return {
    status: usage.status,
    metrics,
    overallTone: minEffectiveRemaining === null ? 'muted' : toneFromPercent(minEffectiveRemaining),
    minEffectiveRemaining,
    checkedAt: usage.checkedAt,
    staleLabel,
    message: usage.message,
  };
}

export function formatUsageStatusNotice(
  summary: AccountUsageSummary | null | undefined,
  mode: 'compact' | 'detailed',
): UsageStatusNotice {
  if (!summary) {
    return {
      text: mode === 'compact' ? '暂无缓存额度' : '暂无本地额度缓存（可点右侧单号查额度）',
      tone: 'muted',
    };
  }
  switch (summary.status) {
    case 'signed_out':
      return { text: '凭据失效 · 需重登', tone: 'danger', ...(summary.message ? { title: summary.message } : {}) };
    case 'unsupported':
      return {
        text: mode === 'compact' ? '账号暂不支持配额' : (summary.message ?? '该账号暂不支持查询 5h / 7d 配额'),
        tone: 'muted',
        ...(summary.message ? { title: summary.message } : {}),
      };
    case 'update_required':
      return {
        text: mode === 'compact' ? '需升级 agy CLI' : (summary.message ?? '请将 agy 升级至 1.5.22 或更高版本以查看配额'),
        tone: 'muted',
        ...(summary.message ? { title: summary.message } : {}),
      };
    case 'cli_missing':
      return {
        text: mode === 'compact' ? '未检测到 agy CLI' : (summary.message ?? '未找到 Antigravity CLI (agy)'),
        tone: 'muted',
        ...(summary.message ? { title: summary.message } : {}),
      };
    case 'unavailable':
      return {
        text: mode === 'compact' ? '配额获取失败 · 可重试' : (summary.message ?? '读取 Antigravity 配额失败，点击刷新重试'),
        tone: 'muted',
        ...(summary.message ? { title: summary.message } : {}),
      };
    default:
      return {
        text: mode === 'compact' ? '暂无缓存额度' : '暂无本地额度缓存（可点右侧单号查额度）',
        tone: 'muted',
      };
  }
}

function mergeUsageIntoAccounts(
  previous: readonly AcpAccountSummary[],
  incoming: readonly AcpAccountSummary[],
): AcpAccountSummary[] {
  const prevById = new Map(previous.map(a => [a.id, a]));
  return incoming.map(account => {
    if (account.usage) return account;
    const oldUsage = prevById.get(account.id)?.usage;
    return oldUsage ? { ...account, usage: oldUsage } : account;
  });
}

function applyAccountListToStore(list: AcpAccountList): AcpAuthStatus {
  const cur = useSettingsConfigStore.getState().acpAuthStatus;
  const next: AcpAuthStatus = {
    ...(cur ?? { flow: null }),
    ...list,
    accounts: mergeUsageIntoAccounts(cur?.accounts ?? [], list.accounts),
    authenticated: list.status === 'signed_in',
  };
  useSettingsConfigStore.setState({ acpAuthStatus: next });
  return next;
}

function patchAccountUsageInStore(accountId: string, usage: AcpAccountUsageSnapshot): void {
  const cur = useSettingsConfigStore.getState().acpAuthStatus;
  if (!cur) return;
  useSettingsConfigStore.setState({
    acpAuthStatus: {
      ...cur,
      accounts: cur.accounts.map(a => (a.id === accountId ? { ...a, usage } : a)),
    },
  });
}

export async function refreshAntigravityAccountUsage(
  accountId: string,
  options: { force?: boolean; signal?: AbortSignal } = {},
  acp: Pick<typeof daemonSdk.acp, 'getAccountUsage'> = daemonSdk.acp,
): Promise<AcpAccountUsageSnapshot> {
  const usage = await acp.getAccountUsage({ accountId, force: options.force ?? true }, options.signal);
  if (!options.signal?.aborted) patchAccountUsageInStore(accountId, usage);
  return usage;
}

export async function switchAntigravityAccount(
  accountId: string,
  acp: Pick<typeof daemonSdk.acp, 'switchAccount' | 'getAccountUsage'> = daemonSdk.acp,
): Promise<AcpAuthStatus> {
  const list = await acp.switchAccount(accountId);
  const next = applyAccountListToStore(list);
  const activeId = next.activeAccountId ?? accountId;
  domainEventBus.emit('acp:accountSwitched', { accountId: activeId });
  const active = next.accounts.find(a => a.id === activeId);
  if (active && active.authKind === 'google_oauth' && (!active.usage || active.usage.status === 'unavailable')) {
    void refreshAntigravityAccountUsage(activeId, { force: false }, acp).catch(() => undefined);
  }
  return next;
}
