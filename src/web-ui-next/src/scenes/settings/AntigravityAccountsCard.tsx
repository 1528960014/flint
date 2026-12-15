import { RefreshCw, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import type { AcpAuthStatus } from '@/daemon-sdk/types/acp';
import {
  formatShortResetCountdown,
  formatUsageStatusNotice,
  refreshAntigravityAccountUsage,
  summarizeAccountUsage,
  switchAntigravityAccount,
  type QuotaTone,
} from '@/domains/antigravity/usage';
import { Badge, Button, Card, type Tone } from '@/ui';

function badgeToneForQuota(tone: QuotaTone): Tone {
  if (tone === 'danger') return 'danger';
  if (tone === 'warning') return 'warning';
  if (tone === 'healthy' || tone === 'reset') return 'success';
  return 'neutral';
}

export interface AntigravityAccountsCardProps {
  status: AcpAuthStatus | null;
}

export function AntigravityAccountsCard({ status }: AntigravityAccountsCardProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const accounts = status?.accounts ?? [];
  const activeId = status?.activeAccountId ?? accounts.find(a => a.active)?.id ?? null;

  const run = async (id: string, op: () => Promise<unknown>) => {
    if (busyId) return;
    setBusyId(id);
    setError('');
    try {
      await op();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card render={<section />} variant="outlined" data-testid="antigravity-accounts-card" className="space-y-3 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 text-info" />
          <div>
            <div className="text-sm font-medium text-text">ACP / Antigravity 账号与配额</div>
            <div className="text-xs text-text-muted">
              {status?.authenticated
                ? `已登录（${accounts.length} 个账号）`
                : '未连接或未登录 ACP 账号'}
            </div>
          </div>
        </div>
        <Badge className="font-mono">
          {!status ? 'UNKNOWN' : status.authenticated ? 'ACTIVE' : 'SIGNED OUT'}
        </Badge>
      </div>

      {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}

      {accounts.length > 0 ? (
        <ul className="divide-y divide-border rounded-lg border-[length:var(--flint-hairline)] border-border bg-canvas/50">
          {accounts.map(account => {
            const isActive = account.id === activeId || account.active;
            const summary = summarizeAccountUsage(account.usage);
            const notice = summary && summary.metrics.length > 0 ? null : formatUsageStatusNotice(summary, 'detailed');
            const label = account.email || account.displayName || account.id;
            const isBusy = busyId !== null;
            return (
              <li key={account.id} data-agy-account={account.id} className="space-y-1.5 px-3 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-xs font-medium text-text">{label}</span>
                    {isActive ? <Badge tone="accent">当前</Badge> : null}
                    <Badge>{account.authKind}</Badge>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {account.authKind === 'google_oauth' ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        aria-label={`查询 ${label} 配额`}
                        onClick={() => void run(`usage:${account.id}`, () => refreshAntigravityAccountUsage(account.id, { force: true }))}
                      >
                        <RefreshCw className="h-3 w-3" />
                        <span>查额度</span>
                      </Button>
                    ) : null}
                    {!isActive ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() => void run(`switch:${account.id}`, () => switchAntigravityAccount(account.id))}
                      >
                        切换账号
                      </Button>
                    ) : null}
                  </div>
                </div>

                {account.authKind === 'google_oauth' ? (
                  <div className="flex flex-wrap items-center gap-1.5 text-meta">
                    {summary && summary.metrics.length > 0 ? (
                      <>
                        {summary.metrics.map(metric => {
                          const reset = formatShortResetCountdown(metric.fiveHourResetsAt ?? metric.weeklyResetsAt);
                          return (
                            <Badge key={metric.shortLabel} tone={badgeToneForQuota(metric.tone)} title={reset ?? undefined}>
                              {metric.shortLabel}
                              {metric.fiveHourRemaining !== null ? ` 5h ${metric.fiveHourRemaining}%` : ''}
                              {metric.weeklyRemaining !== null ? ` · 7d ${metric.weeklyRemaining}%` : ''}
                            </Badge>
                          );
                        })}
                        {summary.staleLabel ? <span className="text-text-muted">{summary.staleLabel}</span> : null}
                      </>
                    ) : notice ? (
                      notice.tone === 'danger' ? (
                        <Badge tone="danger" title={notice.title}>{notice.text}</Badge>
                      ) : (
                        <span className="text-text-muted" title={notice.title}>{notice.text}</span>
                      )
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </Card>
  );
}
