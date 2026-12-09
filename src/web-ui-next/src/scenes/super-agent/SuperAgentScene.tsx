import { useEffect, useState } from 'react';
import { TerminalSquare } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { Button, cn, ErrorCard, ScrollArea } from '@/ui';
import { AlertsControlBar } from './AlertsControlBar';
import { ApprovalQueueBar } from './ApprovalQueueBar';
import { ChiefOverviewHeader } from './ChiefOverviewHeader';
import { MissionDagCanvas } from './MissionDagCanvas';
import { QuickDispatchDialog } from './QuickDispatchDialog';
import type { SuperAgentSceneProps } from './types';

export function SuperAgentScene({
  workspaceId,
  workspacePath,
  onOpenPreview,
  className,
}: SuperAgentSceneProps) {
  const {
    chiefConfig,
    profiles,
    missions,
    workers,
    approvals,
    alerts,
    workflowDrafts,
    bgJobs,
    superAgentLoading,
    superAgentError,
    refreshSuperAgent,
    dispatchMission,
    cancelMission,
    launchWorkflowDraft,
    discardWorkflowDraft,
    resolveApproval,
    runPatrol,
    dismissAlert,
    bindDaemonEvents,
  } = useOrchestrationStore(
    useShallow(s => ({
      chiefConfig: s.chiefConfig,
      profiles: s.profiles,
      missions: s.missions,
      workers: s.workers,
      approvals: s.approvals,
      alerts: s.alerts,
      workflowDrafts: s.workflowDrafts,
      bgJobs: s.bgJobs,
      superAgentLoading: s.superAgentLoading,
      superAgentError: s.superAgentError,
      refreshSuperAgent: s.refreshSuperAgent,
      dispatchMission: s.dispatchMission,
      cancelMission: s.cancelMission,
      launchWorkflowDraft: s.launchWorkflowDraft,
      discardWorkflowDraft: s.discardWorkflowDraft,
      resolveApproval: s.resolveApproval,
      runPatrol: s.runPatrol,
      dismissAlert: s.dismissAlert,
      bindDaemonEvents: s.bindDaemonEvents,
    })),
  );

  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [dispatchAssistantId, setDispatchAssistantId] = useState<string | null>(null);
  const [patrolling, setPatrolling] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void refreshSuperAgent(controller.signal);
    const unbind = bindDaemonEvents();
    return () => {
      controller.abort();
      unbind();
    };
  }, [refreshSuperAgent, bindDaemonEvents]);

  const activeMissionCount = missions.filter(
    m => m.status === 'running' || m.status === 'planned',
  ).length;
  const activeWorkerCount = workers.filter(
    w => w.status === 'running' || w.status === 'starting',
  ).length;
  const pendingApprovalCount = approvals.filter(
    a => a.status === 'pending' || a.status === 'needs_review',
  ).length;
  const activeAlertCount = alerts.filter(a => a.status === 'active').length;

  const handleRunPatrol = async () => {
    setPatrolling(true);
    try {
      await runPatrol();
    } finally {
      setPatrolling(false);
    }
  };

  return (
    <div
      data-scene="super-agent"
      className={cn('flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-canvas text-text', className)}
    >
      <ChiefOverviewHeader
        chiefConfig={chiefConfig}
        profiles={profiles}
        activeMissionCount={activeMissionCount}
        activeWorkerCount={activeWorkerCount}
        pendingApprovalCount={pendingApprovalCount}
        activeAlertCount={activeAlertCount}
        loading={superAgentLoading}
        patrolling={patrolling}
        onRefresh={() => void refreshSuperAgent()}
        onRunPatrol={() => void handleRunPatrol()}
        onOpenDispatch={assistantId => {
          setDispatchAssistantId(assistantId ?? null);
          setDispatchOpen(true);
        }}
      />

      <ScrollArea className="min-h-0 flex-1" viewportClassName="p-5 space-y-4">
        {superAgentError ? (
          <ErrorCard
            title="无法加载 Super Agent 状态"
            detail={superAgentError}
            action={
              <Button size="sm" variant="secondary" onClick={() => void refreshSuperAgent()}>
                重试
              </Button>
            }
          />
        ) : null}

        <ApprovalQueueBar approvals={approvals} onResolve={resolveApproval} />

        <AlertsControlBar
          alerts={alerts}
          patrolling={patrolling}
          onDismiss={dismissAlert}
          onRunPatrol={handleRunPatrol}
        />

        <MissionDagCanvas
          missions={missions}
          workers={workers}
          drafts={workflowDrafts}
          workspaceId={workspaceId}
          onCancelMission={cancelMission}
          onLaunchDraft={launchWorkflowDraft}
          onDiscardDraft={discardWorkflowDraft}
          onOpenPreview={onOpenPreview}
        />

        {bgJobs.length > 0 ? (
          <section className="rounded-xl border border-border bg-surface/50 px-4 py-3 space-y-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-text">
              <TerminalSquare className="h-3.5 w-3.5 text-text-muted" />
              <span>后台任务队列 ({bgJobs.length})</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {bgJobs.map(job => (
                <div
                  key={job.jobId}
                  className="inline-flex items-center gap-2 rounded-lg border border-border bg-canvas px-2.5 py-1 text-xs"
                >
                  <span className="font-medium text-text">{job.title}</span>
                  <span className="text-[11px] text-text-muted">{job.status}</span>
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </ScrollArea>

      <QuickDispatchDialog
        open={dispatchOpen}
        initialAssistantId={dispatchAssistantId}
        profiles={profiles}
        workspaceId={workspaceId}
        workspacePath={workspacePath}
        onOpenChange={setDispatchOpen}
        onSubmit={dispatchMission}
      />
    </div>
  );
}
