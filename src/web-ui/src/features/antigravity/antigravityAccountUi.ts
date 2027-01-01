import {
  formatShortResetCountdown,
  resolveQuotaToneFromPercent,
  type AntigravityQuotaTone,
  type CompactQuotaMetric,
} from './antigravityUsageApi';
import type { AntigravityAccountRecord, AntigravityAuthKind } from './types';

export type AccountAvatarTone = 'accent' | 'info' | 'success' | 'warning' | 'neutral';

const AVATAR_TONES: readonly AccountAvatarTone[] = [
  'accent',
  'info',
  'success',
  'warning',
  'neutral',
];

export function resolveAccountInitial(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return 'G';
  const match = trimmed.match(/[A-Za-z0-9\u4e00-\u9fff]/);
  return (match ? match[0] : trimmed[0]).toUpperCase();
}

export function resolveAccountAvatarTone(seed: string): AccountAvatarTone {
  const normalized = seed.trim().toLowerCase();
  if (!normalized) return 'accent';
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = ((hash << 5) - hash + normalized.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length];
}

export function clampQuotaPercent(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function resolveWindowQuotaTone(
  remaining: number | null,
  resetPassed: boolean,
): AntigravityQuotaTone {
  if (remaining === null) return 'muted';
  return resolveQuotaToneFromPercent(remaining, resetPassed);
}

export function resolveMetricResetHint(metric: CompactQuotaMetric): string | null {
  if (metric.fiveHourRemaining !== null) {
    if (metric.fiveHourResetPassed) return '5h 已重置';
    const countdown = formatShortResetCountdown(metric.fiveHourResetsAt);
    if (countdown) return countdown;
  }
  if (metric.weeklyRemaining !== null) {
    if (metric.weeklyResetPassed) return '7d 已重置';
    const countdown = formatShortResetCountdown(metric.weeklyResetsAt);
    if (countdown) return countdown;
  }
  return null;
}

export function formatWindowQuotaValue(
  remaining: number | null,
  resetPassed: boolean,
): string | null {
  if (remaining === null) return null;
  return resetPassed ? '已重置' : `${clampQuotaPercent(remaining)}%`;
}

export function authKindShortBadge(kind: AntigravityAuthKind): string {
  switch (kind) {
    case 'api_key':
      return 'API Key';
    case 'vertex':
      return 'ADC';
    default:
      return 'Google';
  }
}

export function pickActiveAntigravityAccount(
  accounts: readonly AntigravityAccountRecord[],
  activeAccountId: string | null,
): AntigravityAccountRecord | null {
  return (
    accounts.find(account => account.id === activeAccountId)
    ?? accounts.find(account => account.active)
    ?? null
  );
}
