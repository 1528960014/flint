import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useIsPresent } from 'motion/react';
import { Activity, Archive, GitFork, History, ShieldCheck } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { daemonSdk } from '@/daemon-sdk';
import { observeSuperAgent } from '@/domains/liveOverview';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { dispatchTargets } from './dispatchTargets';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { Sheet, SheetContent, SheetTitle, useNarrowPane, Tabs, TabsList, TabsTrigger, TabsPanel, SlidingPill, Badge, Button, cn, EmptyState, ErrorCard, ScrollArea } from '@/ui';
import { AlertsControlBar } from './AlertsControlBar';
import { ApprovalQueueBar } from './ApprovalQueueBar';
import { ArtifactShelf } from './ArtifactShelf';
import { ChiefOverviewHeader } from './ChiefOverviewHeader';
import { ChiefSearchPane } from './ChiefSearchPane';
import { dismissAllAlerts, liveDelegations, type DispatchOrder, type DispatchSeed } from './commandApi';
import { MissionDagCanvas } from './MissionDagCanvas';
import { MissionInspector } from './MissionInspector';
import { QuickDispatchDialog } from './QuickDispatchDialog';
import { RunControls, TaskFlow } from './TaskFlow';
import { useSceneAction, useSceneRead } from './useSceneRequest';
import type { SuperAgentSceneProps } from './types';

const VIEWS = [
  { id: 'canvas', label: '作战画布', icon: GitFork },
  { id: 'live', label: '实时任务流', icon: Activity },
  { id: 'chief', label: 'Chief 全局检索', icon: History },
  { id: 'control', label: '审批与告警中心', icon: ShieldCheck },
  { id: 'artifacts', label: '交付产物汇总', icon: Archive },
] as const;
type View = (typeof VIEWS)[number]['id'];

export function SuperAgentScene(props: SuperAgentSceneProps) {
  // A workspace switch closes old forms/permissions and releases in-flight reads.
  return <CommandCenter key={JSON.stringify([props.workspaceId, props.workspacePath])} {...props} />;
}

function CommandCenter({ workspaceId, workspacePath, onOpenPreview, className }: SuperAgentSceneProps) {
  const s = useOrchestrationStore(useShallow(s => ({
    chief: s.chiefConfig, profiles: s.profiles, missions: s.missions, workers: s.workers, drafts: s.workflowDrafts,
    approvals: s.approvals, alerts: s.alerts, jobs: s.bgJobs, revision: s.lastUpdatedAt,
    loading: s.superAgentLoading, error: s.superAgentError, refresh: s.refreshSuperAgent,
    cancel: s.cancelMission, launch: s.launchWorkflowDraft, discard: s.discardWorkflowDraft,
    resolve: s.resolveApproval, patrol: s.runPatrol, dismiss: s.dismissAlert,
  })));
  const { refresh } = s;
  const directory = useWorkspaceStore(w => w.assistantWorkspaces);
  const known = useWorkspaceStore(w => w.initialized && !w.error);
  const targets = useMemo(() => dispatchTargets(directory, known, s.profiles), [directory, known, s.profiles]);
  const [view, setView] = useState<View>('canvas');
  const [selected, inspect] = useState<string | null>(null);
  const [dispatch, setDispatch] = useState<DispatchSeed | null>(null);
  // No persistence of task text. Exact retries are possible for our confirmed orders;
  // for older L1 runs the public ledger intentionally omits the permission mandate.
  const receipts = useRef(new Map<string, DispatchOrder>());
  const patrol = useSceneAction();
  const tabsId = useId();
  const [contentArea, compactInspector] = useNarrowPane<HTMLDivElement>(480 + 384);
  const mission = s.missions.find(m => m.missionId === selected);
  const scope = { workspaceId, workspacePath, onOpenPreview };
  const extra = useSceneRead(view === 'control' || view === 'live' ? 'delegations' : null, liveDelegations, s.revision);
  const activeMissionCount = s.missions.filter(m => m.status === 'running' || m.status === 'planned').length;
  const activeWorkerCount = s.workers.filter(w => w.status === 'running' || w.status === 'starting').length;
  const approvals = s.approvals.filter(a => a.status === 'pending' || a.status === 'needs_review').length;
  const alerts = s.alerts.filter(a => a.status === 'active').length;

  const present = useIsPresent();
  useEffect(() => { if (present) return observeSuperAgent(); }, [present]);

  const submit = async (order: DispatchOrder) => {
    // Store.dispatchMission projects only the foundation's fields. The SDK writes
    // the entire request, injects callerTier:chief and validates the mission receipt.
    const result = await daemonSdk.superAgent.dispatchMission(order);
    receipts.current.set(result.missionId, order);
    inspect(result.missionId);
    domainEventBus.emit('toast:push', { title: '已派发任务', description: order.title, tone: 'success' });
    await refresh();
  };
  const inspector = mission && <MissionInspector key={mission.missionId} modal={compactInspector} mission={mission} workers={s.workers} revision={s.revision} receipt={receipts.current.get(mission.missionId)}
          onClose={() => inspect(null)} onDispatch={submit} onReview={setDispatch} onCancel={s.cancel} onRefresh={refresh} {...scope} />;
  const switchView = (id: View) => { setView(id); inspect(null); };
  const noOverview = s.revision === null && !s.missions.length && !s.drafts.length;
  return <Tabs value={view} onValueChange={id => switchView(id as View)} data-scene="super-agent" className={cn('flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas text-text', className)}>
    <div className="max-h-[36%] shrink-0 overflow-auto"><ChiefOverviewHeader chiefConfig={s.chief} profiles={s.profiles}
      activeMissionCount={activeMissionCount} activeWorkerCount={activeWorkerCount} pendingApprovalCount={approvals} activeAlertCount={alerts}
      loading={s.loading} patrolling={patrol.busy} onRefresh={() => void refresh()} onRunPatrol={() => void patrol.run(s.patrol)}
      onOpenDispatch={assistant => setDispatch({ leadAssistantId: directory.find(w => w.id === assistant)?.assistantId || assistant })} /></div>
    <div className="shrink-0 overflow-x-auto border-b-[length:var(--flint-hairline)] border-border px-4 py-2">
      <TabsList aria-label="指挥台视图" activateOnFocus>
        <SlidingPill />
        {VIEWS.map(({ id, label, icon: Icon }) => <TabsTrigger key={id} id={tabsId + id} value={id}
          className="inline-flex min-h-7 shrink-0 items-center gap-1.5 whitespace-nowrap">
          <Icon aria-hidden size={14} />{label}{id === 'control' && approvals + alerts > 0 && <Badge tone="warning">{approvals + alerts}</Badge>}
        </TabsTrigger>)}
      </TabsList>
    </div>
    <div ref={contentArea} className="relative flex min-h-0 min-w-0 flex-1">
      <ScrollArea className="min-w-0 flex-1" viewportClassName="p-3 sm:p-4">
        {s.error && <ErrorCard title="无法加载 Super Agent 状态" detail={s.error} className="mb-2" action={<Button size="sm" onClick={() => void refresh()}>重试</Button>} />}
        <TabsPanel keepMounted value="canvas" id={tabsId + 'panel-canvas'}>
          {noOverview && s.error ? null : noOverview && s.loading ? (
            <p role="status" className="p-3 text-sm text-text-muted">正在读取任务拓扑…</p>
          ) : <MissionDagCanvas missions={s.missions} drafts={s.drafts} profiles={targets} selectedId={selected} onInspect={inspect}
            workspaceId={workspaceId} workspacePath={workspacePath} onChain={id => setDispatch({ dependsOnMissionIds: [id] })}
            onLaunchDraft={s.launch} onDiscardDraft={s.discard} onRefresh={refresh} />}
        </TabsPanel>
        {view !== 'canvas' && <TabsPanel key={view} value={view} id={tabsId + 'panel-' + view} className="space-y-3">
          {extra.error && <ErrorCard title="无法读取委派实时状态" detail={extra.error} action={<Button size="sm" onClick={() => void refresh()}>重试</Button>} />}
          {extra.loading && !extra.data && <p role="status" className="text-xs text-text-muted">正在读取委派进度…</p>}
          {view === 'live' && <TaskFlow missions={s.missions} bgJobs={s.jobs} delegations={extra.data ?? []} onInspect={inspect} />}
          {view === 'chief' && <ChiefSearchPane revision={s.revision} />}
          {view === 'control' && <>
            {s.revision !== null && !s.loading && !s.error && !approvals && !alerts && <EmptyState title="当前没有待审批项或活动告警" />}
            <ApprovalQueueBar approvals={s.approvals} onResolve={s.resolve} />
            <AlertsControlBar alerts={s.alerts} onDismiss={s.dismiss} patrolling={patrol.busy} onRunPatrol={() => patrol.run(s.patrol)}
              onDismissAll={async () => { await dismissAllAlerts(); await refresh(); }} />
            <RunControls missions={s.missions} delegations={extra.data} onInspect={inspect} onCancel={s.cancel} onRefresh={refresh} />
          </>}
          {view === 'artifacts' && <ArtifactShelf missions={s.missions} {...scope} />}
        </TabsPanel>}
      </ScrollArea>
      {mission && (compactInspector ? <Sheet open onOpenChange={open => { if (!open) inspect(null); }}>
        <SheetContent><SheetTitle className="sr-only">任务详情</SheetTitle>{inspector}</SheetContent>
      </Sheet> : <div className="w-96 shrink-0 overflow-y-auto border-s-[length:var(--flint-hairline)] border-border bg-surface">
        {inspector}
      </div>)}
    </div>
    <QuickDispatchDialog open={dispatch !== null} seed={dispatch ?? undefined} profiles={targets} missions={s.missions}
      workspaceId={workspaceId} workspacePath={workspacePath} onOpenChange={v => { if (!v) setDispatch(null); }} onSubmit={submit} />
  </Tabs>;
}
