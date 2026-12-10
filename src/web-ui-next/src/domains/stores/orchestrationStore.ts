import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import {
  daemonSdk,
  type AcpAuthStatus,
  type BackgroundJobSummary,
  type HostWindowCorner,
  type SparkSummary,
  type SuperAgentMissionSummary,
  type SuperAgentOverviewSnapshot,
  type WorkspaceInfo,
} from '@/daemon-sdk';
import { sharedSubscription } from '../sharedSubscription';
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
  sparkId: string; name: string; icon?: string; description: string; version?: string; origin?: string;
  workerDisabledReason?: string; pinned: boolean; status: 'running' | 'idle' | 'error'; pipOpen: boolean; updatedAt?: number;
}
export interface SkillItemView {
  key: string; name: string; description: string; level: 'user' | 'project'; disabled: boolean; sourcePath?: string;
}
export interface McpServerItemView {
  serverId: string; name: string; transport: string; enabled: boolean;
  status: string; toolCount?: number; statusMessage?: string; startDisabledReason?: string;
}
export interface DispatchMissionInput {
  leadAssistantId: string; title: string; summary?: string; doneMeans?: string; kind?: 'solo' | 'squad';
  sessionPolicy?: SessionReusePolicy; workspacePath?: string | null; projectWorkspaceId?: string | null; dependsOnMissionIds?: string[];
}
export interface WorkspaceScopeInput { workspaceId?: string | null; workspacePath?: string | null }

export interface OrchestrationData {
  overview: SuperAgentOverviewSnapshot | null;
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
  startSpark: (sparkId: string, workspacePath?: string) => Promise<void>;
  stopSpark: (sparkId: string) => Promise<void>;
  openSparkPip: (sparkId: string, options?: { width?: number; height?: number }) => Promise<void>;
  snapSparkPip: (corner: HostWindowCorner) => Promise<void>;
  closeSparkPip: () => Promise<void>;
  refreshExtensions: (scope?: WorkspaceScopeInput, signal?: AbortSignal) => Promise<void>;
  toggleSkill: (skillKey: string, disabled: boolean, scope?: WorkspaceScopeInput) => Promise<void>;
  toggleMcpServer: (serverId: string, enabled: boolean) => Promise<void>;
  controlMcpServer: (serverId: string, action: 'start' | 'stop' | 'restart') => Promise<void>;
  bindDaemonEvents: (group?: 'overview' | 'extensions') => () => void;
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
export function reportOrchestrationError(error: unknown) {
  domainEventBus.emit('toast:push', { title: '操作失败', description: errMsg(error), tone: 'danger' });
}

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
const toSpark = (sp: SparkSummary, runningIds: Set<string> | null, pipId: string | null): SparkItemView => ({
  sparkId: sp.id, name: sp.name, icon: sp.icon, description: sp.description ?? '', version: sp.version,
  origin: sp.origin, pinned: sp.pinned === true, updatedAt: sp.updatedAt,
  workerDisabledReason: sp.runtimeProfile?.toLowerCase() === 'market_strict'
    ? 'Isolated Sparks cannot start a worker.' : undefined,
  status: !runningIds ? 'error' : runningIds.has(sp.id) ? 'running' : 'idle',
  pipOpen: pipId === sp.id,
});
const toSkill = (raw: unknown, disabledSet: Set<string>): SkillItemView => {
  const r = rec(raw); const key = str(r.key, str(r.name));
  return { key, name: str(r.name, key), description: str(r.description), level: r.level === 'project' ? 'project' : 'user', disabled: disabledSet.has(key), sourcePath: optStr(r.path) ?? optStr(r.sourcePath) };
};
const toMcp = (raw: unknown): McpServerItemView => {
  const r = rec(raw);
  return { serverId: str(r.id, str(r.serverId)), name: str(r.name, str(r.id)), transport: str(r.transport, str(r.serverType)), enabled: typeof r.enabled === 'boolean' ? r.enabled : true, status: str(r.status, 'Unknown'), toolCount: typeof r.toolCount === 'number' ? r.toolCount : undefined,
    startDisabledReason: r.startSupported === false ? str(r.startDisabledReason, 'Unsupported transport') : undefined, statusMessage: optStr(r.statusMessage) };
};

const INITIAL_DATA: OrchestrationData = {
  overview: null, chiefConfig: null, profiles: [], missions: [], workers: [], approvals: [], alerts: [], workflowDrafts: [], bgJobs: [],
  superAgentLoading: false, superAgentError: null, lastUpdatedAt: null,
  sparks: [], activePipSparkId: null, pipCorner: 'br', sparksLoading: false, sparksError: null,
  skills: [], mcpServers: [], assistants: [], acpAuth: null, extensionsLoading: false, extensionsError: null,
};

let overviewSeq = 0;
let sparksSeq = 0;
let extSeq = 0;
let extensionScope: WorkspaceScopeInput | undefined;
const retainOverviewEvents = sharedSubscription(() => {
  const c = new AbortController();
  const refresh = () => void useOrchestrationStore.getState().refreshSuperAgent(c.signal);
  const off = ['flint://super-agent-updated', 'flint://chief-alert', 'flint://worker-updated', 'flint://bg-job-updated']
    .map(event => daemonSdk.events.listen(event, refresh));
  let last = daemonSdk.events.getConnectionState();
  off.push(daemonSdk.events.onLagged(refresh), daemonSdk.events.onStateChange(state => {
    if (state === 'ready' && last !== state) refresh();
    if (state !== 'ready') {
      overviewSeq++;
      useOrchestrationStore.setState({ overview: null, superAgentLoading: false, superAgentError: '守护进程未连接。' });
    }
    last = state;
  }));
  return () => { c.abort(); off.forEach(stop => stop()); };
});

const retainExtensionEvents = sharedSubscription(() => {
  const refreshMap: Array<[string, () => Promise<void>]> = [
    ['flint://sparks-changed', () => useOrchestrationStore.getState().refreshSparks()],
    ['spark-worker-restarted', () => useOrchestrationStore.getState().refreshSparks()],
    ['spark-worker-stopped', () => useOrchestrationStore.getState().refreshSparks()],
    ['mcp://status-changed', () => useOrchestrationStore.getState().refreshExtensions()],
    ['mcp://servers-changed', () => useOrchestrationStore.getState().refreshExtensions()],
    ['extensions://skills-changed', () => useOrchestrationStore.getState().refreshExtensions()],
    ['acp://client-status-changed', () => useOrchestrationStore.getState().refreshExtensions()],
  ];
  const cleanups = [
    ...refreshMap.map(([ev, fn]) => daemonSdk.events.listen(ev, () => void fn())),
    daemonSdk.events.listen<Rec | null>('flint://spark-pip-changed', payload => {
      const sparkId = payload?.visible === false ? null : optStr(payload?.appId) ?? null;
      const corner = payload?.corner;
      useOrchestrationStore.setState(s => ({ activePipSparkId: sparkId,
        pipCorner: corner === 'tl' || corner === 'tr' || corner === 'bl' || corner === 'br' ? corner : s.pipCorner,
        sparks: s.sparks.map(sp => ({ ...sp, pipOpen: sp.sparkId === sparkId })) }));
    }),
    daemonSdk.events.listen('spark-pip-closed', () => {
      useOrchestrationStore.setState(s => ({ activePipSparkId: null, sparks: s.sparks.map(sp => ({ ...sp, pipOpen: false })) }));
    }),
  ];
  return () => cleanups.forEach(stop => stop());
});

async function confirmWorker(sparkId: string, expected: boolean) {
  // Read the pool itself, not the restart acknowledgement or a possibly superseded catalog refresh.
  const ids = new Set(await daemonSdk.sparks.listRunning());
  useOrchestrationStore.setState(s => ({
    sparks: s.sparks.map(sp => ({ ...sp, status: ids.has(sp.sparkId) ? 'running' : 'idle' })),
  }));
  if (ids.has(sparkId) !== expected) throw new Error(expected ? 'Spark worker did not start' : 'Spark worker is still running');
}

export const useOrchestrationStore = create<OrchestrationStoreState>()(
  subscribeWithSelector((set, get) => ({
    ...INITIAL_DATA,
    async refreshSuperAgent(signal) {
      const seq = ++overviewSeq;
      set({ superAgentLoading: true, superAgentError: null });
      try {
        const [rawOverview, bgJobs] = await Promise.all([
          daemonSdk.superAgent.getOverview(signal),
          daemonSdk.superAgent.listBackgroundJobs(undefined, signal).then(jobs => ({ jobs, error: null }),
            error => ({ jobs: get().bgJobs, error: errMsg(error) })),
        ]);
        if (signal?.aborted || seq !== overviewSeq) return;
        const ov = rec(rawOverview);
        const missions = Array.isArray(ov.missions) ? ov.missions.map(toMission) : [];
        const busyIds = new Set(missions.filter(m => m.status === 'running').map(m => m.leadAssistantId));
        const rawApprovals = Array.isArray(ov.pendingApprovals) ? ov.pendingApprovals : ov.approvals;
        const rawAlerts = Array.isArray(ov.activeAlerts) ? ov.activeAlerts : ov.alerts;
        set({
          overview: rawOverview, chiefConfig: toChief(ov.chiefConfig),
          profiles: Array.isArray(ov.profiles) ? ov.profiles.map(p => toProfile(p, busyIds)) : [],
          missions, workers: Array.isArray(ov.workers) ? ov.workers.map(toWorker) : [],
          approvals: Array.isArray(rawApprovals) ? rawApprovals.map(toApproval) : [],
          alerts: Array.isArray(rawAlerts) ? rawAlerts.map(toAlert) : [],
          workflowDrafts: Array.isArray(ov.workflowDrafts) ? ov.workflowDrafts.map(toDraft) : [],
          bgJobs: bgJobs.jobs, superAgentLoading: false, superAgentError: bgJobs.error, lastUpdatedAt: Date.now(),
        });
      } catch (err) {
        if (!signal?.aborted && seq === overviewSeq) set({ overview: null, superAgentError: errMsg(err) });
      } finally {
        if (seq === overviewSeq) set({ superAgentLoading: false });
      }
    },
    async dispatchMission(input) {
      await daemonSdk.superAgent.dispatchMission({
        leadAssistantId: input.leadAssistantId, title: input.title.trim(),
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
      await get().refreshSuperAgent();
    },
    async launchWorkflowDraft(draftId) {
      await daemonSdk.superAgent.launchWorkflowDraft(draftId);
      await get().refreshSuperAgent();
    },
    async discardWorkflowDraft(draftId) {
      await daemonSdk.superAgent.discardWorkflowDraft(draftId);
      await get().refreshSuperAgent();
    },
    async resolveApproval(approvalId, decision, note) {
      try {
        await daemonSdk.superAgent.resolveApproval(approvalId, decision, note);
      } finally {
        // A conflict can change the ledger even though the approval was not applied.
        await get().refreshSuperAgent();
      }
    },
    async runPatrol() {
      await daemonSdk.superAgent.runPatrol();
      await get().refreshSuperAgent();
    },
    async dismissAlert(alertId, snoozeSecs) {
      await daemonSdk.superAgent.dismissAlert(alertId, snoozeSecs);
      await get().refreshSuperAgent();
    },
    async refreshSparks(signal) {
      const seq = ++sparksSeq;
      set({ sparksLoading: true, sparksError: null });
      try {
        const [rows, workers] = await Promise.all([
          daemonSdk.sparks.list(signal),
          daemonSdk.sparks.listRunning(signal).then(ids => ({ ids: new Set(ids), error: null }),
            err => ({ ids: null, error: errMsg(err) })),
        ]);
        if (signal?.aborted || seq !== sparksSeq) return;
        set({ sparks: rows.map(sp => toSpark(sp, workers.ids, get().activePipSparkId)),
          sparksError: workers.error });
      } catch (err) {
        if (!signal?.aborted && seq === sparksSeq) set({ sparksError: errMsg(err) });
      } finally {
        if (seq === sparksSeq) set({ sparksLoading: false });
      }
    },
    async startSpark(sparkId, workspacePath) {
      const reason = get().sparks.find(sp => sp.sparkId === sparkId)?.workerDisabledReason;
      if (reason) throw new Error(reason);
      // restart is best-effort (even when no worker process could be spawned).
      await daemonSdk.sparks.restartWorker(sparkId, workspacePath);
      await confirmWorker(sparkId, true);
    },
    async stopSpark(sparkId) {
      await daemonSdk.sparks.stopWorker(sparkId);
      await confirmWorker(sparkId, false);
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
    async refreshExtensions(scope = extensionScope, signal) {
      const seq = ++extSeq;
      const changed = scope?.workspaceId !== extensionScope?.workspaceId || scope?.workspacePath !== extensionScope?.workspacePath;
      extensionScope = scope;
      set({ extensionsLoading: true, extensionsError: null, ...(changed ? { skills: [] } : {}) });
      const [skills, mcp, assistants, acp] = await Promise.allSettled([
        daemonSdk.extensions.listSkills(scope, signal),
        daemonSdk.extensions.listMcpServers(signal),
        daemonSdk.workspace.getAssistants(signal),
        daemonSdk.acp.getAuthStatus(signal),
      ]);
      if (seq !== extSeq) return;
      if (signal?.aborted) { set({ extensionsLoading: false }); return; }
      const errors = [skills, mcp, assistants, acp].flatMap(r => r.status === 'rejected' ? [errMsg(r.reason)] : []);
      set({
        skills: skills.status === 'fulfilled' ? skills.value.skills.map(x => toSkill(x, skills.value.disabled)) : [],
        mcpServers: mcp.status === 'fulfilled' ? mcp.value.map(toMcp) : [],
        assistants: assistants.status === 'fulfilled' ? assistants.value : [],
        acpAuth: acp.status === 'fulfilled' ? acp.value : null,
        extensionsLoading: false, extensionsError: errors.length ? errors.join('; ') : null,
      });
    },
    async toggleSkill(skillKey, disabled, scope = extensionScope) {
      const keys = await daemonSdk.extensions.setSkillDisabled(skillKey, disabled, scope);
      if (scope?.workspaceId === extensionScope?.workspaceId && scope?.workspacePath === extensionScope?.workspacePath) {
        set(s => ({ skills: s.skills.map(sk => ({ ...sk, disabled: keys.has(sk.key) })) }));
      }
      if (keys.has(skillKey) !== disabled) throw new Error('Skill change not confirmed');
    },
    async toggleMcpServer(serverId, enabled) {
      const info = toMcp(await daemonSdk.extensions.toggleMcpServer(serverId, enabled));
      set(s => ({ mcpServers: s.mcpServers.map(m => m.serverId === serverId ? info : m) }));
    },
    async controlMcpServer(serverId, action) {
      const server = get().mcpServers.find(m => m.serverId === serverId);
      if (action !== 'stop' && server?.startDisabledReason) throw new Error(server.startDisabledReason);
      const info = toMcp(await daemonSdk.extensions.controlMcpServer(serverId, action));
      set(s => ({ mcpServers: s.mcpServers.map(m => m.serverId === serverId ? info : m) }));
    },
    bindDaemonEvents(group) {
      if (group === 'overview') return retainOverviewEvents();
      if (group === 'extensions') return retainExtensionEvents();
      const offOverview = retainOverviewEvents();
      const offExtensions = retainExtensionEvents();
      return () => { offOverview(); offExtensions(); };
    },
    reset() {
      overviewSeq += 1; sparksSeq += 1; extSeq += 1; extensionScope = undefined;
      // Preserve live daemon event bindings held by mounted SuperAgent/Sparks scenes;
      // only reset store data and bump sequence counters to discard stale in-flight loads.
      set({ ...INITIAL_DATA });
    },
  })),
);
