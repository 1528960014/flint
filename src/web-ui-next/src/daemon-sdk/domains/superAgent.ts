import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  BackgroundJobSummary,
  DispatchMissionRequest,
  SuperAgentAlertSummary,
  SuperAgentMissionSummary,
  SuperAgentOverviewSnapshot,
  SuperAgentWorkerSummary,
} from '../types/superAgent';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function rows(raw: unknown, name: string): unknown[] {
  if (!Array.isArray(raw)) throw new Error('Invalid ' + name + ': expected an array');
  return raw;
}

function id(raw: unknown, name: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Missing ' + name);
  return raw;
}

function normalizeMission(raw: unknown): SuperAgentMissionSummary {
  const r = rec(raw);
  return {
    ...(r as unknown as SuperAgentMissionSummary),
    missionId: id(r.id ?? r.missionId, 'mission id'),
    title: str(r.title) ?? 'Untitled Mission',
    status: (str(r.status) ?? 'planned') as SuperAgentMissionSummary['status'],
    leadAssistantId: str(r.leadAssistantId) ?? 'unassigned',
    kind: r.kind === 'squad' ? 'squad' : 'solo',
  };
}

function normalizeWorker(raw: unknown): SuperAgentWorkerSummary {
  const r = rec(raw);
  return {
    ...(r as unknown as SuperAgentWorkerSummary),
    workerId: id(r.id ?? r.workerId, 'worker id'),
    title: str(r.title) ?? str(r.templateId),
    status: str(r.status) ?? 'running',
  };
}

function normalizeAlert(raw: unknown): SuperAgentAlertSummary {
  const r = rec(raw);
  const sev = str(r.severity) ?? 'warning';
  const severity: SuperAgentAlertSummary['severity'] =
    sev === 'danger' || sev === 'error' || sev === 'critical'
      ? 'danger'
      : sev === 'info'
        ? 'info'
        : 'warning';
  return {
    ...(r as unknown as SuperAgentAlertSummary),
    alertId: id(r.id ?? r.alertId, 'alert id'),
    kind: str(r.kind) ?? 'cross_domain_suggestion',
    title: str(r.title) ?? '系统预警',
    detail: str(r.detail) ?? str(r.summary),
    severity,
  };
}

function normalizeOverview(raw: unknown): SuperAgentOverviewSnapshot {
  const r = rec(raw);
  const missions = rows(r.missions, 'overview missions').map(normalizeMission);
  const workers = rows(r.workers, 'overview workers').map(normalizeWorker);
  const rawApprovals = Array.isArray(r.pendingApprovals)
    ? r.pendingApprovals
    : Array.isArray(r.approvals)
      ? r.approvals
      : [];
  const approvals = rawApprovals.map(item => rec(item));
  const rawAlerts = Array.isArray(r.activeAlerts)
    ? r.activeAlerts
    : Array.isArray(r.alerts)
      ? r.alerts
      : [];
  const alerts = rawAlerts.map(normalizeAlert);

  return {
    missions,
    workers,
    approvals,
    pendingApprovals: approvals,
    alerts,
    activeAlerts: alerts,
    profiles: Array.isArray(r.profiles) ? r.profiles.map(item => rec(item)) : undefined,
    workflowDrafts: Array.isArray(r.workflowDrafts)
      ? r.workflowDrafts.map(item => rec(item))
      : undefined,
    delegations: Array.isArray(r.delegations)
      ? r.delegations.map(item => rec(item))
      : undefined,
    activeThreads: Array.isArray(r.activeThreads)
      ? r.activeThreads.map(item => rec(item))
      : undefined,
    recentTimeline: Array.isArray(r.recentTimeline)
      ? r.recentTimeline.map(item => rec(item))
      : undefined,
    chiefConfig: r.chiefConfig && typeof r.chiefConfig === 'object' ? rec(r.chiefConfig) : undefined,
  };
}

export function createSuperAgentDomain(rpc: DaemonRpcClient = daemonRpc) {
  const write = <T>(command: string, request: Rec) =>
    rpc.invoke<T>(command, { request }, { timeoutTier: 'heavy', idempotent: false });
  return {
    async getOverview(signal?: AbortSignal): Promise<SuperAgentOverviewSnapshot> {
      const raw = await rpc.invoke<unknown>('flint_super_agent_overview', undefined, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
      return normalizeOverview(raw);
    },
    async listMissions(signal?: AbortSignal): Promise<SuperAgentMissionSummary[]> {
      const raw = await rpc.invoke<unknown[]>('flint_super_agent_list_missions', undefined, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
      return rows(raw, 'mission list').map(normalizeMission);
    },
    async listWorkers(signal?: AbortSignal): Promise<SuperAgentWorkerSummary[]> {
      const raw = await rpc.invoke<unknown[]>('flint_super_agent_list_workers', undefined, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
      return rows(raw, 'worker list').map(normalizeWorker);
    },
    async dispatchMission(request: DispatchMissionRequest): Promise<SuperAgentMissionSummary> {
      const result = await write<{ mission: unknown }>('flint_super_agent_dispatch_mission', {
        ...request, callerTier: 'chief',
      });
      return normalizeMission(result?.mission);
    },
    async launchWorkflowDraft(draftId: string): Promise<void> {
      const result = await write<{ draft: { id: string }; missions: unknown[] }>(
        'flint_super_agent_launch_workflow_draft', { draftId },
      );
      if (result?.draft?.id !== draftId || !Array.isArray(result.missions)) {
        throw new Error('Workflow launch not confirmed');
      }
    },
    async discardWorkflowDraft(draftId: string): Promise<void> {
      const result = await write<{ discarded: boolean }>('flint_super_agent_discard_workflow_draft', { draftId });
      if (result?.discarded !== true) throw new Error('Workflow draft was not discarded');
    },
    async resolveApproval(approvalId: string, decision: 'approve' | 'reject', note?: string): Promise<void> {
      type Result = { approvalId: string; status: string; message: string };
      const batch = await write<{ results: Result[] }>('flint_super_agent_resolve_approvals', {
        approvalIds: [approvalId], decision, ...(note?.trim() ? { note: note.trim() } : {}),
      });
      const item = batch?.results?.find(row => row.approvalId === approvalId);
      if (item?.status !== (decision === 'approve' ? 'approved' : 'rejected')) {
        throw new Error(item?.message || 'Approval decision was not applied');
      }
    },
    runPatrol(): Promise<Record<string, unknown>> {
      return rpc.invoke('flint_super_agent_run_patrol', undefined, { timeoutTier: 'standard', idempotent: false });
    },
    async dismissAlert(alertId: string, snoozeSecs?: number): Promise<void> {
      const result = await write<{ updated: boolean }>('flint_super_agent_dismiss_alert', {
        alertId, ...(snoozeSecs && snoozeSecs > 0 ? { snoozeSecs } : {}),
      });
      if (result?.updated !== true) throw new Error('Alert was not updated');
    },
    async cancelMission(missionId: string, reason?: string): Promise<void> {
      const result = await write<{ cancelledMissionIds: string[] }>('flint_super_agent_cancel_mission', {
        missionId, ...(reason ? { reason } : {}),
      });
      if (!result?.cancelledMissionIds?.includes(missionId)) throw new Error('Mission was not cancelled');
    },
    async listBackgroundJobs(sessionId?: string, signal?: AbortSignal): Promise<BackgroundJobSummary[]> {
      const raw = await rpc.invoke<unknown>('flint_bg_job_list', sessionId ? { sessionId } : undefined,
        { timeoutTier: 'fast', idempotent: true, signal });
      return rows(raw, 'background jobs').map(job => {
        const r = rec(job);
        const jobId = id(r.id ?? r.jobId, 'background job id');
        const timestamp = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? v : undefined;
        return { jobId, title: str(r.title) ?? str(r.command) ?? jobId, status: str(r.status) ?? 'unknown',
          startedAt: timestamp(r.startedAt), finishedAt: timestamp(r.finishedAt),
          exitCode: typeof r.exitCode === 'number' ? r.exitCode : undefined };
      });
    },
  };
}

export const superAgentDomain = createSuperAgentDomain();
