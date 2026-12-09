import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import {
  daemonSdk,
  type AcpAuthStatus,
  type BackgroundJobSummary,
  type HostWindowCorner,
  type SparkSummary,
  type SuperAgentMissionSummary,
  type WorkspaceInfo,
} from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';

export type MissionStatus = SuperAgentMissionSummary['status'];
export type ApprovalStatus = 'pending' | 'applying' | 'needs_review' | 'approved' | 'rejected' | 'conflict_returned' | 'superseded';
export type AlertSeverity = 'info' | 'warning' | 'danger';
export type AlertStatus = 'active' | 'snoozed' | 'dismissed' | 'applied';
export type SessionReusePolicy = 'auto' | 'reuse' | 'new';

export interface ChiefConfigView {
  chiefId: string; displayName: string; engine: string; modelId?: string;
  proactiveEnabled: boolean; maxConcurrentWriteWorkers: number; patrolCooldownSecs: number;
}
export interface AssistantProfileView {
  assistantId: string; displayName: string; engine: string; modelId?: string; personaSummary: string;
  specialties: string[]; activeFocus: string[]; totalCompleted: number; totalFailed: number; totalRejected: number;
  status: 'busy' | 'idle'; lastActiveAt?: string;
}
export interface MissionArtifactView { title: string; path?: string; url?: string; summary?: string }
export interface MissionNodeView {
  missionId: string; title: string; summary: string; status: MissionStatus; leadAssistantId: string;
  kind: 'solo' | 'squad'; workflowId?: string; dependsOnMissionIds: string[];
  artifacts: MissionArtifactView[]; workspacePath?: string; createdAt?: number | string; updatedAt?: number | string;
}
export interface WorkerNodeView {
  workerId: string; title: string; status: string; missionId?: string; templateId?: string; branch?: string;
}
export interface UnifiedApprovalView {
  approvalId: string; missionId?: string; workerId?: string; leadAssistantId?: string;
  kind: string; title: string; summary: string; diffStats?: string; branch?: string;
  status: ApprovalStatus; createdAt?: number | string;
}
export interface ProactiveAlertView {
  alertId: string; kind: string; title: string; detail: string; severity: AlertSeverity;
  status: AlertStatus; relatedAssistantIds: string[]; createdAt?: number | string;
}
export interface WorkflowDraftStepView {
  id: string; title: string; summary: string; leadAssistantId: string; dependsOnStepIds: string[];
  doneMeans?: string; readonly?: boolean; sessionPolicy?: SessionReusePolicy;
}
export interface WorkflowDraftView {
  draftId: string; title: string; summary: string; source: string;
  status: 'draft' | 'launched' | 'discarded'; steps: WorkflowDraftStepView[]; workspacePath?: string;
}
export interface SparkItemView {
  sparkId: string; name: string; description: string; version?: string; origin?: string;
  pinned: boolean; status: 'running' | 'idle' | 'error'; pipOpen: boolean; updatedAt?: number;
}
export interface SkillItemView {
  key: string; name: string; description: string; level: 'user' | 'project'; disabled: boolean; sourcePath?: string;
}
export interface McpServerItemView {
  serverId: string; name: string; transport: string; enabled: boolean;
  status: string; toolCount: number; statusMessage?: string;
}
export interface DispatchMissionInput {
  leadAssistantId: string; title: string; summary?: string; doneMeans?: string; kind?: 'solo' | 'squad';
  sessionPolicy?: SessionReusePolicy; workspacePath?: string | null; projectWorkspaceId?: string | null; dependsOnMissionIds?: string[];
}
export interface WorkspaceScopeInput { workspaceId?: string | null; workspacePath?: string | null }

export interface OrchestrationData {
  chiefConfig: ChiefConfigView | null; profiles: AssistantProfileView[]; missions: MissionNodeView[];
  workers: WorkerNodeView[]; approvals: UnifiedApprovalView[]; alerts: ProactiveAlertView[];
  workflowDrafts: WorkflowDraftView[]; bgJobs: BackgroundJobSummary[];
  superAgentLoading: boolean; superAgentError: string | null; lastUpdatedAt: number | null;
  sparks: SparkItemView[]; activePipSparkId: string | null; pipCorner: HostWindowCorner;
  sparksLoading: boolean; sparksError: string | null;
  skills: SkillItemView[]; mcpServers: McpServerItemView[]; assistants: WorkspaceInfo[];
  acpAuth: AcpAuthStatus | null; extensionsLoading: boolean; extensionsError: string | null;
}

export interface OrchestrationStoreState extends OrchestrationData {
  refreshSuperAgent: (signal?: AbortSignal) => Promise<void>;
  dispatchMission: (input: DispatchMissionInput) => Promise<void>;
  cancelMission: (missionId: string, reason?: string) => Promise<void>;
  launchWorkflowDraft: (draftId: string) => Promise<void>;
  discardWorkflowDraft: (draftId: string) => Promise<void>;
  resolveApproval: (approvalId: string, decision: 'approve' | 'reject', note?: string) => Promise<void>;
  runPatrol: () => Promise<void>;
  dismissAlert: (alertId: string, snoozeSecs?: number) => Promise<void>;
  refreshSparks: (signal?: AbortSignal) => Promise<void>;
  startSpark: (sparkId: string) => Promise<void>;
  stopSpark: (sparkId: string) => Promise<void>;
  openSparkPip: (sparkId: string, options?: { width?: number; height?: number }) => Promise<void>;
  snapSparkPip: (corner: HostWindowCorner) => Promise<void>;
  closeSparkPip: () => Promise<void>;
  refreshExtensions: (scope?: WorkspaceScopeInput, signal?: AbortSignal) => Promise<void>;
  toggleSkill: (skillKey: string, disabled: boolean, scope?: WorkspaceScopeInput) => Promise<void>;
  toggleMcpServer: (serverId: string, enabled: boolean) => Promise<void>;
  controlMcpServer: (serverId: string, action: 'start' | 'stop' | 'restart') => Promise<void>;
  bindDaemonEvents: () => () => void;
  reset: () => void;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' ? (v as Rec) : {});
const str = (v: unknown, fb = ''): string => (typeof v === 'string' ? v : fb);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown, fb = 0): number => (typeof v === 'number' ? v : fb);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const tsVal = (v: unknown): number | string | undefined => (typeof v === 'number' || typeof v === 'string' ? v : undefined);
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const scopeArgs = (s?: WorkspaceScopeInput): Rec => ({
  ...(s?.workspaceId ? { workspaceId: s.workspaceId } : {}),
  ...(s?.workspacePath ? { workspacePath: s.workspacePath } : {}),
});
const rpcRead = <T>(cmd: string, args?: Rec, signal?: AbortSignal, timeoutTier: 'fast' | 'standard' = 'standard') =>
  daemonSdk.rpc.invoke<T>(cmd, args, { timeoutTier, idempotent: true, signal });
const rpcWrite = <T = unknown>(cmd: string, args?: Rec, timeoutTier: 'fast' | 'standard' | 'heavy' = 'standard') =>
  daemonSdk.rpc.invoke<T>(cmd, args, { timeoutTier, idempotent: false });

const toChief = (raw: unknown): ChiefConfigView | null => {
  const r = rec(raw);
  return !r.chiefId && !r.displayName && !r.engine ? null : {
    chiefId: str(r.chiefId, 'chief'), displayName: str(r.displayName, 'Chief of Staff'), engine: str(r.engine, 'Standard'),
    modelId: optStr(r.modelId), proactiveEnabled: typeof r.proactiveEnabled === 'boolean' ? r.proactiveEnabled : true,
    maxConcurrentWriteWorkers: num(r.maxConcurrentWriteWorkers, 2), patrolCooldownSecs: num(r.patrolCooldownSecs, 300),
  };
};
const toMission = (raw: unknown): MissionNodeView => {
  const r = rec(raw);
  const artifacts: MissionArtifactView[] = Array.isArray(r.artifacts)
    ? r.artifacts.map(item => { const a = rec(item); return { title: str(a.title, str(a.path, 'Artifact')), path: optStr(a.path), url: optStr(a.url), summary: optStr(a.summary) }; })
    : [];
  return {
    missionId: str(r.missionId, str(r.id)), title: str(r.title, 'Untitled Mission'), summary: str(r.summary),
    status: str(r.status, 'planned') as MissionStatus, leadAssistantId: str(r.leadAssistantId, 'unassigned'),
    kind: r.kind === 'squad' ? 'squad' : 'solo', workflowId: optStr(r.workflowId),
    dependsOnMissionIds: strArr(r.dependsOnMissionIds), artifacts, workspacePath: optStr(r.workspacePath),
    createdAt: tsVal(r.createdAt), updatedAt: tsVal(r.updatedAt),
  };
};
const toWorker = (raw: unknown): WorkerNodeView => { const r = rec(raw); return { workerId: str(r.workerId, str(r.id)), title: str(r.title, str(r.templateId, 'Worker')), status: str(r.status, 'running'), missionId: optStr(r.missionId), templateId: optStr(r.templateId), branch: optStr(r.branch) }; };
const toApproval = (raw: unknown): UnifiedApprovalView => { const r = rec(raw); return { approvalId: str(r.approvalId, str(r.id)), missionId: optStr(r.missionId), workerId: optStr(r.workerId), leadAssistantId: optStr(r.leadAssistantId), kind: str(r.kind, 'worker_handoff'), title: str(r.title, '待审批变更'), summary: str(r.summary, str(r.detail)), diffStats: optStr(r.diffStats), branch: optStr(r.branch), status: str(r.status, 'pending') as ApprovalStatus, createdAt: tsVal(r.createdAt) }; };
const toAlert = (raw: unknown): ProactiveAlertView => {
  const r = rec(raw); const sev = str(r.severity, 'warning');
  const severity: AlertSeverity = sev === 'danger' || sev === 'error' || sev === 'critical' ? 'danger' : sev === 'info' ? 'info' : 'warning';
  return { alertId: str(r.alertId, str(r.id)), kind: str(r.kind, 'cross_domain_suggestion'), title: str(r.title, '系统预警'), detail: str(r.detail, str(r.summary)), severity, status: str(r.status, 'active') as AlertStatus, relatedAssistantIds: strArr(r.relatedAssistantIds), createdAt: tsVal(r.createdAt) };
};
const toProfile = (raw: unknown, busyIds: Set<string>): AssistantProfileView => {
  const r = rec(raw); const assistantId = str(r.assistantId, str(r.id));
  return { assistantId, displayName: str(r.displayName, assistantId || 'Assistant'), engine: str(r.engine, 'Standard'), modelId: optStr(r.modelId), personaSummary: str(r.personaSummary), specialties: strArr(r.specialties), activeFocus: strArr(r.activeFocus), totalCompleted: num(r.totalCompleted), totalFailed: num(r.totalFailed), totalRejected: num(r.totalRejected), status: busyIds.has(assistantId) ? 'busy' : 'idle', lastActiveAt: optStr(r.lastActiveAt) };
};
const toDraft = (raw: unknown): WorkflowDraftView => {
  const r = rec(raw);
  const steps: WorkflowDraftStepView[] = Array.isArray(r.steps)
    ? r.steps.map(step => { const s = rec(step); return { id: str(s.id), title: str(s.title, 'Untitled Step'), summary: str(s.summary), leadAssistantId: str(s.leadAssistantId, 'unassigned'), dependsOnStepIds: strArr(s.dependsOnStepIds), doneMeans: optStr(s.doneMeans), readonly: typeof s.readonly === 'boolean' ? s.readonly : undefined, sessionPolicy: s.sessionPolicy as SessionReusePolicy | undefined }; })
    : [];
  return { draftId: str(r.draftId, str(r.id)), title: str(r.title, 'Workflow Draft'), summary: str(r.summary), source: str(r.source, 'chief'), status: r.status === 'launched' || r.status === 'discarded' ? r.status : 'draft', steps, workspacePath: optStr(r.workspacePath) };
};
const toSpark = (raw: SparkSummary | Rec, runningIds: Set<string>, pipId: string | null): SparkItemView => {
  const r = rec(raw); const sparkId = str(r.sparkId, str(r.id));
  return { sparkId, name: str(r.name, str(r.title, sparkId || 'Untitled Spark')), description: str(r.description), version: optStr(r.version), origin: optStr(r.origin), pinned: Boolean(r.pinned), status: runningIds.has(sparkId) ? 'running' : 'idle', pipOpen: pipId === sparkId, updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : undefined };
};
const toSkill = (raw: unknown, disabledSet: Set<string>): SkillItemView => {
  const r = rec(raw); const key = str(r.key, str(r.name));
  return { key, name: str(r.name, key), description: str(r.description), level: r.level === 'project' ? 'project' : 'user', disabled: typeof r.disabled === 'boolean' ? r.disabled : disabledSet.has(key), sourcePath: optStr(r.path) ?? optStr(r.sourcePath) };
};
const toMcp = (raw: unknown): McpServerItemView => {
  const r = rec(raw);
  return { serverId: str(r.id, str(r.serverId)), name: str(r.name, str(r.id)), transport: str(r.serverType, str(r.transport, 'stdio')), enabled: typeof r.enabled === 'boolean' ? r.enabled : true, status: str(r.status, 'Stopped'), toolCount: num(r.toolCount, Array.isArray(r.tools) ? r.tools.length : 0), statusMessage: optStr(r.statusMessage) };
};

const INITIAL_DATA: OrchestrationData = {
  chiefConfig: null, profiles: [], missions: [], workers: [], approvals: [], alerts: [], workflowDrafts: [], bgJobs: [],
  superAgentLoading: false, superAgentError: null, lastUpdatedAt: null,
  sparks: [], activePipSparkId: null, pipCorner: 'br', sparksLoading: false, sparksError: null,
  skills: [], mcpServers: [], assistants: [], acpAuth: null, extensionsLoading: false, extensionsError: null,
};

let overviewSeq = 0;
let sparksSeq = 0;
let extSeq = 0;
let activeEventBindings = 0;
let sharedUnbind: (() => void) | null = null;

export const useOrchestrationStore = create<OrchestrationStoreState>()(
  subscribeWithSelector((set, get) => ({
    ...INITIAL_DATA,
    async refreshSuperAgent(signal) {
      const seq = ++overviewSeq;
      set({ superAgentLoading: true, superAgentError: null });
      try {
        const [rawOverview, bgJobs] = await Promise.all([
          daemonSdk.superAgent.getOverview(signal),
          daemonSdk.superAgent.listBackgroundJobs(undefined, signal).catch(() => [] as BackgroundJobSummary[]),
        ]);
        if (signal?.aborted || seq !== overviewSeq) return;
        const ov = rec(rawOverview);
        const missions = Array.isArray(ov.missions) ? ov.missions.map(toMission) : [];
        const busyIds = new Set(missions.filter(m => m.status === 'running').map(m => m.leadAssistantId));
        const rawApprovals = Array.isArray(ov.pendingApprovals) ? ov.pendingApprovals : ov.approvals;
        const rawAlerts = Array.isArray(ov.activeAlerts) ? ov.activeAlerts : ov.alerts;
        set({
          chiefConfig: toChief(ov.chiefConfig),
          profiles: Array.isArray(ov.profiles) ? ov.profiles.map(p => toProfile(p, busyIds)) : [],
          missions, workers: Array.isArray(ov.workers) ? ov.workers.map(toWorker) : [],
          approvals: Array.isArray(rawApprovals) ? rawApprovals.map(toApproval) : [],
          alerts: Array.isArray(rawAlerts) ? rawAlerts.map(toAlert) : [],
          workflowDrafts: Array.isArray(ov.workflowDrafts) ? ov.workflowDrafts.map(toDraft) : [],
          bgJobs, superAgentLoading: false, superAgentError: null, lastUpdatedAt: Date.now(),
        });
      } catch (err) {
        if (!signal?.aborted && seq === overviewSeq) set({ superAgentLoading: false, superAgentError: errMsg(err) });
      }
    },
    async dispatchMission(input) {
      await rpcWrite('flint_super_agent_dispatch_mission', {
        callerTier: 'chief', leadAssistantId: input.leadAssistantId, title: input.title.trim(),
        summary: input.summary?.trim() || undefined, doneMeans: input.doneMeans?.trim() || undefined,
        kind: input.kind ?? 'solo', sessionPolicy: input.sessionPolicy ?? 'auto',
        workspacePath: input.workspacePath ?? undefined, projectWorkspaceId: input.projectWorkspaceId ?? undefined,
        dependsOnMissionIds: input.dependsOnMissionIds ?? [],
      });
      domainEventBus.emit('toast:push', { title: '已派发任务', description: input.title, tone: 'success' });
      await get().refreshSuperAgent();
    },
    async cancelMission(missionId, reason) {
      await daemonSdk.superAgent.cancelMission(missionId, reason);
      set(s => ({ missions: s.missions.map(m => (m.missionId === missionId ? { ...m, status: 'cancelled' } : m)) }));
    },
    async launchWorkflowDraft(draftId) {
      await rpcWrite('flint_super_agent_launch_workflow_draft', { draftId });
      set(s => ({ workflowDrafts: s.workflowDrafts.map(d => (d.draftId === draftId ? { ...d, status: 'launched' } : d)) }));
      await get().refreshSuperAgent();
    },
    async discardWorkflowDraft(draftId) {
      await rpcWrite('flint_super_agent_discard_workflow_draft', { draftId });
      set(s => ({ workflowDrafts: s.workflowDrafts.filter(d => d.draftId !== draftId) }));
    },
    async resolveApproval(approvalId, decision, note) {
      await rpcWrite('flint_super_agent_resolve_approvals', {
        approvalIds: [approvalId], decision, ...(note?.trim() ? { note: note.trim() } : {}),
      });
      set(s => ({
        approvals: s.approvals.map(a => (a.approvalId === approvalId ? { ...a, status: decision === 'approve' ? 'approved' : 'rejected' } : a)),
      }));
      await get().refreshSuperAgent();
    },
    async runPatrol() {
      await daemonSdk.superAgent.runPatrol();
      await get().refreshSuperAgent();
    },
    async dismissAlert(alertId, snoozeSecs) {
      if (typeof snoozeSecs === 'number' && snoozeSecs > 0) {
        await rpcWrite('flint_super_agent_dismiss_alert', { alertId, snoozeSecs });
      } else {
        await daemonSdk.superAgent.dismissAlert(alertId);
      }
      set(s => ({ alerts: s.alerts.filter(a => a.alertId !== alertId) }));
    },
    async refreshSparks(signal) {
      const seq = ++sparksSeq;
      set({ sparksLoading: true, sparksError: null });
      try {
        const [rawSparks, runningRaw] = await Promise.all([
          daemonSdk.sparks.list(signal),
          rpcRead<unknown[]>('flint_spark_worker', { op: 'listRunning' }, signal, 'fast').catch(() => [] as unknown[]),
        ]);
        if (signal?.aborted || seq !== sparksSeq) return;
        const runningIds = new Set<string>(
          Array.isArray(runningRaw)
            ? runningRaw.map(x => (typeof x === 'string' ? x : str(rec(x).sparkId, str(rec(x).id)))).filter(Boolean)
            : [],
        );
        const pipId = get().activePipSparkId;
        set({ sparks: Array.isArray(rawSparks) ? rawSparks.map(sp => toSpark(sp, runningIds, pipId)) : [], sparksLoading: false, sparksError: null });
      } catch (err) {
        if (!signal?.aborted && seq === sparksSeq) set({ sparksLoading: false, sparksError: errMsg(err) });
      }
    },
    async startSpark(sparkId) {
      await rpcWrite('flint_spark_worker', { op: 'start', sparkId });
      set(s => ({ sparks: s.sparks.map(sp => (sp.sparkId === sparkId ? { ...sp, status: 'running' } : sp)) }));
    },
    async stopSpark(sparkId) {
      await rpcWrite('flint_spark_worker', { op: 'stop', sparkId });
      set(s => ({ sparks: s.sparks.map(sp => (sp.sparkId === sparkId ? { ...sp, status: 'idle' } : sp)) }));
    },
    async openSparkPip(sparkId, options) {
      await daemonSdk.sparks.openPip(sparkId, options);
      set(s => ({ activePipSparkId: sparkId, sparks: s.sparks.map(sp => ({ ...sp, pipOpen: sp.sparkId === sparkId })) }));
    },
    async snapSparkPip(corner) {
      await daemonSdk.sparks.snapPip(corner);
      set({ pipCorner: corner });
    },
    async closeSparkPip() {
      await daemonSdk.sparks.closePip();
      set(s => ({ activePipSparkId: null, sparks: s.sparks.map(sp => ({ ...sp, pipOpen: false })) }));
    },
    async refreshExtensions(scope, signal) {
      const seq = ++extSeq;
      set({ extensionsLoading: true, extensionsError: null });
      const wsArgs = scopeArgs(scope);
      const [skillsRes, disabledRes, mcpRes, assistantsRes, acpRes] = await Promise.allSettled([
        rpcRead<unknown[]>('get_skill_configs', wsArgs, signal),
        rpcRead<Rec>('get_global_skill_settings', wsArgs, signal, 'fast'),
        rpcRead<unknown[]>('get_mcp_servers', undefined, signal),
        daemonSdk.workspace.getAssistants(signal),
        daemonSdk.acp.getAuthStatus(signal),
      ]);
      if (signal?.aborted || seq !== extSeq) return;
      const disabledSet = new Set<string>(
        disabledRes.status === 'fulfilled'
          ? [...strArr(rec(disabledRes.value).globallyDisabledUserSkillKeys), ...strArr(rec(disabledRes.value).globallyDisabledProjectSkillKeys)]
          : [],
      );
      set({
        skills: skillsRes.status === 'fulfilled' && Array.isArray(skillsRes.value) ? skillsRes.value.map(x => toSkill(x, disabledSet)) : get().skills,
        mcpServers: mcpRes.status === 'fulfilled' && Array.isArray(mcpRes.value) ? mcpRes.value.map(toMcp) : get().mcpServers,
        assistants: assistantsRes.status === 'fulfilled' ? assistantsRes.value : get().assistants,
        acpAuth: acpRes.status === 'fulfilled' ? acpRes.value : get().acpAuth,
        extensionsLoading: false, extensionsError: null,
      });
    },
    async toggleSkill(skillKey, disabled, scope) {
      await rpcWrite('set_global_skill_disabled', { skillKey, disabled, ...scopeArgs(scope) });
      set(s => ({ skills: s.skills.map(sk => (sk.key === skillKey ? { ...sk, disabled } : sk)) }));
    },
    async toggleMcpServer(serverId, enabled) {
      await rpcWrite('toggle_mcp_server', { serverId, enabled });
      set(s => ({ mcpServers: s.mcpServers.map(m => (m.serverId === serverId ? { ...m, enabled, status: enabled ? m.status : 'Stopped' } : m)) }));
    },
    async controlMcpServer(serverId, action) {
      await rpcWrite(`${action}_mcp_server`, { serverId }, 'heavy');
      set(s => ({ mcpServers: s.mcpServers.map(m => (m.serverId === serverId ? { ...m, status: action === 'stop' ? 'Stopped' : 'Connected' } : m)) }));
    },
    bindDaemonEvents() {
      activeEventBindings += 1;
      if (!sharedUnbind) {
        const refreshMap: Array<[string, () => Promise<void>]> = [
          ['flint://super-agent-updated', () => get().refreshSuperAgent()],
          ['flint://chief-alert', () => get().refreshSuperAgent()],
          ['flint://worker-updated', () => get().refreshSuperAgent()],
          ['flint://bg-job-updated', () => get().refreshSuperAgent()],
          ['flint://sparks-changed', () => get().refreshSparks()],
          ['mcp://servers-changed', () => get().refreshExtensions()],
          ['extensions://skills-changed', () => get().refreshExtensions()],
          ['acp://client-status-changed', () => get().refreshExtensions()],
        ];
        const cleanups = [
          ...refreshMap.map(([ev, fn]) => daemonSdk.events.listen(ev, () => void fn())),
          daemonSdk.events.listen<Rec>('flint://spark-pip-changed', payload => {
            const sparkId = optStr(payload?.sparkId) ?? null;
            set(s => ({ activePipSparkId: sparkId, sparks: s.sparks.map(sp => ({ ...sp, pipOpen: Boolean(sparkId && sp.sparkId === sparkId) })) }));
          }),
          daemonSdk.events.listen('spark-pip-closed', () => {
            set(s => ({ activePipSparkId: null, sparks: s.sparks.map(sp => ({ ...sp, pipOpen: false })) }));
          }),
        ];
        sharedUnbind = () => {
          while (cleanups.length > 0) cleanups.pop()?.();
          sharedUnbind = null;
        };
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeEventBindings = Math.max(0, activeEventBindings - 1);
        if (activeEventBindings === 0) sharedUnbind?.();
      };
    },
    reset() {
      overviewSeq += 1; sparksSeq += 1; extSeq += 1;
      // Preserve live daemon event bindings held by mounted SuperAgent/Sparks scenes;
      // only reset store data and bump sequence counters to discard stale in-flight loads.
      set({ ...INITIAL_DATA });
    },
  })),
);
