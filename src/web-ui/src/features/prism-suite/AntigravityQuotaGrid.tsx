import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  fetchAntigravityUsage,
  getCachedAntigravityUsage,
} from '@/features/antigravity/antigravityUsageApi';
import { useAntigravityAuthStore } from '@/features/antigravity/useAntigravityAuthStore';
import type {
  AntigravityUsageBucket,
  AntigravityUsageSnapshot,
} from '@/features/antigravity/types';

export interface AntigravityQuotaGridProps {
  /** Optional preloaded snapshot (primarily for deterministic unit tests). */
  initialSnapshot?: AntigravityUsageSnapshot | null;
  /** Optional cache badge text (e.g. "Cache 73%"). */
  badgeText?: string;
  /** Optional compact session telemetry strip displayed below quota groups. */
  sessionStrip?: React.ReactNode;
  /** Optional compact session telemetry footer text. */
  footerSummary?: string;
  /** Optional fallback content rendered when quota is unsupported/unavailable. */
  fallbackContent?: React.ReactNode;
  /** Compact standalone mode when rendered outside the Prism vial split. */
  standalone?: boolean;
}

function formatGroupTitle(name: string): string {
  const trimmed = name.trim();
  if (/^claude\s+and\s+gpt\s+models$/i.test(trimmed)) return 'Claude & GPT';
  if (/^gemini\s+models$/i.test(trimmed)) return 'Gemini';
  return trimmed;
}

function formatWindowTag(bucket: AntigravityUsageBucket): string {
  if (bucket.window === '5h') return '5h';
  if (bucket.window === 'weekly') return '7d';
  return bucket.name || bucket.window;
}

function formatResetCountdown(resetsAt: string | undefined, remainingPercent: number): string {
  if (!resetsAt) {
    return remainingPercent >= 99.5 ? '满额可用' : '滚动周期';
  }
  const targetMs = Date.parse(resetsAt);
  if (Number.isNaN(targetMs)) return '滚动周期';
  const diffMs = targetMs - Date.now();
  if (diffMs <= 60_000) return '即将重置';
  const totalMins = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  if (days > 0) {
    return hours > 0 ? `${days}天${hours}小时后重置` : `${days}天后重置`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}小时${mins}分后重置` : `${hours}小时后重置`;
  }
  return `${mins}分钟后重置`;
}

function formatCheckedTime(checkedAt: string | undefined): string | null {
  if (!checkedAt) return null;
  const parsed = new Date(checkedAt);
  if (Number.isNaN(parsed.getTime())) return null;
  const hh = String(parsed.getHours()).padStart(2, '0');
  const mm = String(parsed.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function resolveQuotaTone(remainingPercent: number): 'healthy' | 'warning' | 'danger' {
  if (remainingPercent < 20) return 'danger';
  if (remainingPercent < 50) return 'warning';
  return 'healthy';
}

export const AntigravityQuotaGrid: React.FC<AntigravityQuotaGridProps> = ({
  initialSnapshot,
  badgeText,
  sessionStrip,
  footerSummary,
  fallbackContent,
  standalone = false,
}) => {
  const activeAccountId = useAntigravityAuthStore(state => state.snapshot.activeAccountId);
  const [snapshot, setSnapshot] = useState<AntigravityUsageSnapshot | null>(
    () => initialSnapshot ?? getCachedAntigravityUsage(activeAccountId, { allowStale: true }),
  );
  const [loading, setLoading] = useState<boolean>(
    () => initialSnapshot === undefined && getCachedAntigravityUsage(activeAccountId, { allowStale: false }) === null,
  );

  const loadQuota = useCallback((force: boolean, targetAccountId?: string | null) => {
    let active = true;
    const resolvedId = targetAccountId ?? useAntigravityAuthStore.getState().snapshot.activeAccountId;
    setLoading(true);
    void fetchAntigravityUsage({
      force,
      ...(resolvedId ? { accountId: resolvedId } : {}),
    }).then(result => {
      if (!active) return;
      setSnapshot(result);
      setLoading(false);
      useAntigravityAuthStore.getState().applyAccountUsage(result);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (initialSnapshot !== undefined) {
      setSnapshot(initialSnapshot);
      setLoading(false);
      return undefined;
    }
    const fresh = getCachedAntigravityUsage(activeAccountId, { allowStale: false });
    if (fresh) {
      setSnapshot(fresh);
      setLoading(false);
      return undefined;
    }
    const stale = getCachedAntigravityUsage(activeAccountId, { allowStale: true });
    if (stale) {
      setSnapshot(stale);
    }
    return loadQuota(false, activeAccountId);
  }, [activeAccountId, initialSnapshot, loadQuota]);

  useEffect(() => {
    if (initialSnapshot !== undefined) return undefined;
    const onAccountSwitched = (event: Event) => {
      const detail = (event as CustomEvent<{ accountId?: string }>).detail;
      const nextId = detail?.accountId ?? useAntigravityAuthStore.getState().snapshot.activeAccountId;
      const cached = getCachedAntigravityUsage(nextId, { allowStale: true });
      if (cached) {
        setSnapshot(cached);
        setLoading(false);
        return;
      }
      loadQuota(false, nextId);
    };
    window.addEventListener('openbitfun:antigravity-account-switched', onAccountSwitched);
    return () => {
      window.removeEventListener('openbitfun:antigravity-account-switched', onAccountSwitched);
    };
  }, [initialSnapshot, loadQuota]);

  const handleRefresh = useCallback(() => {
    if (loading) return;
    loadQuota(true, activeAccountId);
  }, [activeAccountId, loadQuota, loading]);

  const checkedTime = formatCheckedTime(snapshot?.checkedAt);
  const hasGroups = snapshot?.status === 'ok' && snapshot.groups.length > 0;

  return (
    <div
      className={`prism-quota-panel__right${standalone ? ' prism-quota-panel__right--standalone' : ''}`}
      data-testid="antigravity-quota-grid"
    >
      <div className="prism-quota-panel__header">
        <div className="prism-quota-panel__title-group">
          <span className="prism-quota-panel__title">Antigravity 配额</span>
          {snapshot?.accountEmail && (
            <span className="prism-quota-panel__account" title={snapshot.accountEmail}>
              {snapshot.accountEmail}
            </span>
          )}
        </div>
        <div className="prism-quota-panel__header-right">
          {badgeText && <span className="prism-quota-panel__badge">{badgeText}</span>}
          <button
            type="button"
            className={`prism-quota-panel__refresh${loading ? ' is-loading' : ''}`}
            onClick={handleRefresh}
            disabled={loading}
            aria-label="刷新 Antigravity 配额"
            title={checkedTime ? `上次更新 ${checkedTime}（5 分钟缓存，点击强制刷新）` : '刷新 Antigravity 5h / 7d 配额'}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {hasGroups ? (
        <>
          <div className="prism-agy-groups">
            {snapshot.groups.map(group => (
              <div
                key={group.name}
                className="prism-agy-group"
                title={group.description}
              >
                <div className="prism-agy-group__head">
                  <span className="prism-agy-group__name">{formatGroupTitle(group.name)}</span>
                  <span className="prism-agy-group__sub">5h / 7d</span>
                </div>
                <div className="prism-agy-group__buckets">
                  {group.buckets.map(bucket => {
                    const pct = Math.round(bucket.remainingPercent);
                    const tone = resolveQuotaTone(bucket.remainingPercent);
                    const fillWidth = bucket.remainingPercent > 0
                      ? Math.max(4, Math.min(100, bucket.remainingPercent))
                      : 0;
                    return (
                      <div key={bucket.id} className="prism-agy-bucket">
                        <div className="prism-agy-bucket__meta">
                          <div className="prism-agy-bucket__left">
                            <span className={`prism-agy-bucket__tag prism-agy-bucket__tag--${bucket.window === '5h' ? '5h' : '7d'}`}>
                              {formatWindowTag(bucket)}
                            </span>
                            <span className="prism-agy-bucket__reset">
                              {formatResetCountdown(bucket.resetsAt, bucket.remainingPercent)}
                            </span>
                          </div>
                          <span className={`prism-agy-bucket__pct prism-agy-bucket__pct--${tone}`}>
                            剩余 {pct}%
                          </span>
                        </div>
                        <div className="prism-quota-panel__bar-track">
                          <div
                            className={`prism-quota-panel__bar-fill prism-quota-panel__bar-fill--${tone}`}
                            style={{ transform: `scaleX(${fillWidth / 100})` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
          {sessionStrip}
        </>
      ) : loading ? (
        <div className="prism-agy-loading" role="status" aria-live="polite">
          <div className="prism-agy-groups">
            <div className="prism-agy-group prism-agy-group--skeleton">
              <div className="prism-agy-skeleton-line prism-agy-skeleton-line--title" />
              <div className="prism-agy-skeleton-line" />
              <div className="prism-agy-skeleton-line" />
            </div>
            <div className="prism-agy-group prism-agy-group--skeleton">
              <div className="prism-agy-skeleton-line prism-agy-skeleton-line--title" />
              <div className="prism-agy-skeleton-line" />
              <div className="prism-agy-skeleton-line" />
            </div>
          </div>
          <span className="prism-agy-loading__hint">正在通过 agy usage 读取 5h / 7d 配额…</span>
        </div>
      ) : (
        <div className="prism-agy-fallback">
          <div className="prism-agy-notice" role="status">
            <span className="prism-agy-notice__text">
              {snapshot?.message ?? '暂未获取到 Antigravity 5h / 7d 配额。'}
            </span>
            <button
              type="button"
              className="prism-agy-notice__retry"
              onClick={handleRefresh}
            >
              重试
            </button>
          </div>
          {fallbackContent}
        </div>
      )}

      {(footerSummary || checkedTime) && (
        <div className="prism-quota-panel__forecast prism-quota-panel__forecast--split">
          <span>{footerSummary ?? 'Antigravity 官方 CLI 配额'}</span>
          {checkedTime && (
            <span className="prism-quota-panel__checked">
              {snapshot?.cached ? `缓存 · ${checkedTime}` : `更新于 ${checkedTime}`}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
