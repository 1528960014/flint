import { Activity, Bot, CheckCircle2, Plus, Radar, RefreshCw, ShieldAlert } from 'lucide-react';
import type { AssistantProfileView, ChiefConfigView } from '@/domains/stores/orchestrationStore';
import { Button, cn } from '@/ui';

export interface ChiefOverviewHeaderProps {
  chiefConfig: ChiefConfigView | null;
  profiles: readonly AssistantProfileView[];
  activeMissionCount: number;
  activeWorkerCount: number;
  pendingApprovalCount: number;
  activeAlertCount: number;
  loading: boolean;
  patrolling: boolean;
  onRefresh: () => void;
  onRunPatrol: () => void;
  onOpenDispatch: (assistantId?: string) => void;
}

export function ChiefOverviewHeader({
  chiefConfig,
  profiles,
  activeMissionCount,
  activeWorkerCount,
  pendingApprovalCount,
  activeAlertCount,
  loading,
  patrolling,
  onRefresh,
  onRunPatrol,
  onOpenDispatch,
}: ChiefOverviewHeaderProps) {
  const maxWrite = chiefConfig?.maxConcurrentWriteWorkers ?? 2;

  return (
    <section className="space-y-3 border-b border-border bg-surface/40 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
              <Bot className="h-4 w-4" />
            </span>
            <h1 className="truncate text-base font-semibold text-text">
              {chiefConfig?.displayName ?? 'Super Agent 编排中心'}
            </h1>
            <span className="rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] text-text-muted">
              {chiefConfig?.engine ?? 'Standard'}
              {chiefConfig?.modelId ? ` · ${chiefConfig.modelId}` : ''}
            </span>
            {chiefConfig?.proactiveEnabled ? (
              <span className="rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
                主动巡检中
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs text-text-muted">
            <span className="inline-flex items-center gap-1">
              <Activity className="h-3.5 w-3.5 text-info" />
              进行中任务 {activeMissionCount}
            </span>
            <span>
              活跃 Worker {activeWorkerCount} / 写并发上限 {maxWrite}
            </span>
            <span className={cn(pendingApprovalCount > 0 && 'font-medium text-warning')}>
              待审批 {pendingApprovalCount}
            </span>
            <span className={cn('inline-flex items-center gap-1', activeAlertCount > 0 && 'font-medium text-danger')}>
              <ShieldAlert className="h-3.5 w-3.5" />
              预警 {activeAlertCount}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={onRefresh} disabled={loading} aria-label="刷新编排总览">
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
            刷新
          </Button>
          <Button size="sm" variant="secondary" onClick={onRunPatrol} disabled={patrolling}>
            <Radar className="h-3.5 w-3.5" />
            {patrolling ? '巡检中…' : '立即巡检'}
          </Button>
          <Button size="sm" variant="primary" onClick={() => onOpenDispatch()}>
            <Plus className="h-3.5 w-3.5" />
            快捷派单
          </Button>
        </div>
      </div>

      {profiles.length > 0 ? (
        <div
          data-testid="assistant-profiles-strip"
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
        >
          {profiles.map(profile => {
            const total = profile.totalCompleted + profile.totalFailed + profile.totalRejected;
            const successRate = total > 0 ? Math.round((profile.totalCompleted / total) * 100) : 100;
            return (
              <button
                key={profile.assistantId}
                type="button"
                onClick={() => onOpenDispatch(profile.assistantId)}
                className="group flex flex-col gap-2 rounded-xl border border-border bg-surface p-3 text-left transition-colors hover:border-border-strong hover:bg-surface-elevated cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        'h-2 w-2 shrink-0 rounded-full',
                        profile.status === 'busy' ? 'bg-accent animate-pulse' : 'bg-success',
                      )}
                    />
                    <span className="truncate text-xs font-semibold text-text">
                      {profile.displayName}
                    </span>
                  </div>
                  <span className="shrink-0 rounded bg-canvas px-1.5 py-0.5 text-[10px] text-text-muted">
                    {profile.status === 'busy' ? '执行中' : '空闲'}
                  </span>
                </div>

                {profile.specialties.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {profile.specialties.slice(0, 4).map(tag => (
                      <span
                        key={tag}
                        className="rounded-md border border-border bg-canvas/70 px-1.5 py-0.5 text-[10px] text-text-muted"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="truncate text-[11px] text-text-muted">
                    {profile.personaSummary || profile.engine}
                  </p>
                )}

                <div className="mt-auto flex items-center justify-between border-t border-border/60 pt-1.5 text-[11px] text-text-muted">
                  <span className="inline-flex items-center gap-1">
                    <CheckCircle2 className="h-3 w-3 text-success" />
                    完成 {profile.totalCompleted} · 失败 {profile.totalFailed}
                  </span>
                  <span className="font-medium text-text">{successRate}%</span>
                </div>
              </button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
