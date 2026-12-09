import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  BackgroundJobSummary,
  SuperAgentAlertSummary,
  SuperAgentMissionSummary,
  SuperAgentOverviewSnapshot,
  SuperAgentWorkerSummary,
} from '../types/superAgent';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function normalizeMission(raw: unknown): SuperAgentMissionSummary {
  const r = rec(raw);
  return {
    ...(r as unknown as SuperAgentMissionSummary),
    missionId: str(r.missionId) ?? str(r.id) ?? '',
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
    workerId: str(r.workerId) ?? str(r.id) ?? '',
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
    alertId: str(r.alertId) ?? str(r.id) ?? '',
    kind: str(r.kind) ?? 'cross_domain_suggestion',
    title: str(r.title) ?? '系统预警',
    detail: str(r.detail) ?? str(r.summary),
    severity,
  };
}

function normalizeOverview(raw: unknown): SuperAgentOverviewSnapshot {
  const r = rec(raw);
  const missions = Array.isArray(r.missions) ? r.missions.map(normalizeMission) : [];
  const workers = Array.isArray(r.workers) ? r.workers.map(normalizeWorker) : [];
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
      return Array.isArray(raw) ? raw.map(normalizeMission) : [];
    },
    async listWorkers(signal?: AbortSignal): Promise<SuperAgentWorkerSummary[]> {
      const raw = await rpc.invoke<unknown[]>('flint_super_agent_list_workers', undefined, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
      return Array.isArray(raw) ? raw.map(normalizeWorker) : [];
    },
    runPatrol(): Promise<Record<string, unknown>> {
      return rpc.invoke<Record<string, unknown>>('flint_super_agent_run_patrol', undefined, {
        timeoutTier: 'standard',
        idempotent: true,
      });
    },
    dismissAlert(alertId: string, snoozeSecs?: number): Promise<void> {
      return rpc.invoke<void>(
        'flint_super_agent_dismiss_alert',
        { alertId, ...(typeof snoozeSecs === 'number' && snoozeSecs > 0 ? { snoozeSecs } : {}) },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    cancelMission(missionId: string, reason?: string): Promise<void> {
      return rpc.invoke<void>(
        'flint_super_agent_cancel_mission',
        { missionId, ...(reason ? { reason } : {}) },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    listBackgroundJobs(sessionId?: string, signal?: AbortSignal): Promise<BackgroundJobSummary[]> {
      return rpc.invoke<BackgroundJobSummary[]>(
        'flint_bg_job_list',
        sessionId ? { sessionId } : undefined,
        { timeoutTier: 'fast', idempotent: true, signal },
      );
    },
  };
}

export const superAgentDomain = createSuperAgentDomain();
