import { Activity, Bot, CheckCircle2, Plus, Radar, RefreshCw, ShieldAlert } from 'lucide-react';
import type { AssistantProfileView, ChiefConfigView } from '@/domains/stores/orchestrationStore';
import { SurfaceGlowCard, Badge, Button, cn } from '@/ui';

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
    <section className="space-y-3 border-b-[length:var(--flint-hairline)] border-border bg-surface/60 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-accent/10 text-accent">
              <Bot className="h-4 w-4" />
            </span>
            <h1 className="truncate text-base font-semibold text-text">
              {chiefConfig?.displayName ?? 'Super Agent 编排中心'}
            </h1>
            <Badge>
              {chiefConfig?.engine ?? 'Standard'}
              {chiefConfig?.modelId ? ` · ${chiefConfig.modelId}` : ''}
            </Badge>
            {chiefConfig?.proactiveEnabled ? (
              <Badge tone="success">
                主动巡检中
              </Badge>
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
            <RefreshCw className="h-3.5 w-3.5" />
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
          className="flex max-w-full gap-2 overflow-x-auto pb-1"
        >
          {profiles.map(profile => {
            const total = profile.totalCompleted + profile.totalFailed + profile.totalRejected;
            const successRate = total > 0 ? Math.round((profile.totalCompleted / total) * 100) + '%' : '—';
            return (
              <SurfaceGlowCard interactive render={<button type="button" />}
                key={profile.assistantId}
                onClick={() => onOpenDispatch(profile.assistantId)}
                className="flint-focus-inset flex w-52 shrink-0 cursor-pointer flex-col gap-1.5 px-3 py-2 text-start"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        'h-2 w-2 shrink-0 rounded-full',
                        profile.status === 'busy' ? 'bg-accent' : 'bg-success',
                      )}
                    />
                    <span className="truncate text-xs font-semibold text-text">
                      {profile.displayName}
                    </span>
                  </div>
                  <Badge className="shrink-0">
                    {profile.status === 'busy' ? '执行中' : '空闲'}
                  </Badge>
                </div>

                {profile.specialties.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {profile.specialties.slice(0, 4).map(tag => (
                      <Badge
                        key={tag}
                      >
                        {tag}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <p className="truncate text-meta text-text-muted">
                    {profile.personaSummary || profile.engine}
                  </p>
                )}

                <div className="mt-auto flex items-center justify-between border-t-[length:var(--flint-hairline)] border-border pt-1.5 text-meta text-text-muted">
                  <span className="inline-flex items-center gap-1">
                    <CheckCircle2 className="h-3 w-3 text-success" />
                    完成 {profile.totalCompleted} · 失败 {profile.totalFailed}
                  </span>
                  <span className="font-medium text-text">{successRate}</span>
                </div>
              </SurfaceGlowCard>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
