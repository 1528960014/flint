/**
 * Super-Agent IPC client wrapping all 15 `flint_super_agent_*` Tauri commands.
 * Standalone browser preview / unit tests use a local in-memory/localStorage
 * mirror; native Tauri errors always propagate loudly to callers.
 */

import { api } from '@/infrastructure/api/service-api/ApiClient';
import { getActiveSurfaceId, isLocalSurface } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { createLogger } from '@/shared/utils/logger';
import {
  BUILTIN_SUBAGENT_TEMPLATES,
  DEFAULT_CHIEF_ENGINE,
  DEFAULT_CHIEF_ID,
  DEFAULT_CHIEF_NAME,
  SUPER_AGENT_EVENTS,
  type ApprovalItem,
  type ApprovalResolutionItem,
  type AssistantProfileCard,
  type BatchApprovalResult,
  type ChiefConfig,
  type ChiefConfigPatch,
  type ChiefMemorySearchRequest,
  type ChiefMemorySearchResponse,
  type DismissAlertRequest,
  type DispatchMissionRequest,
  type DispatchMissionResult,
  type DistillCooldownRequest,
  type DistillCooldownResult,
  type GlobalPoolStats,
  type FreezeWorkflowDraftRequest,
  type LaunchWorkflowDraftResult,
  type ListAssistantSessionsRequest,
  type ListAssistantSessionsResponse,
  type MissionRecord,
  type ProactiveAlert,
  type RedoMissionRequest,
  type ReinforceSquadRequest,
  type ResolveApprovalsRequest,
  type ResumeWorkerRequest,
  type SendBackMissionRequest,
  type SendBackMissionResult,
  type SuperAgentOverview,
  type UpdateAssistantProfileRequest,
  type UpdateQueuedExecutionRequest,
  type UpsertWorkflowDraftRequest,
  type VectorModelConfig,
  type VectorModelConfigWrite,
  type WorkerHandoff,
  type WorkerRunRecord,
  type WorkflowDraftRecord,
} from './types';

const log = createLogger('superAgentApi');
const STORAGE_KEY_PREFIX = 'flint.superAgent.v1.';

function storage(): Storage | undefined {
  try {
    if (typeof window === 'undefined') return undefined;
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function surfaceStorageKey(): string {
  let surface = 'local';
  try {
    surface = getActiveSurfaceId() || 'local';
  } catch {
    surface = 'local';
  }
  return `${STORAGE_KEY_PREFIX}${surface}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : `${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  return `${prefix}_${random}`;
}

function defaultPreviewOverview(): SuperAgentOverview {
  const now = nowIso();
  return {
    chiefConfig: {
      chiefId: DEFAULT_CHIEF_ID,
      displayName: DEFAULT_CHIEF_NAME,
      engine: DEFAULT_CHIEF_ENGINE,
      modelId: null,
      proactiveEnabled: true,
      patrolCooldownSecs: 900,
      stallThresholdSecs: 1800,
      maxConcurrentWriteWorkers: 4,
      maxRetryRounds: 2,
      updatedAt: now,
    },
    templates: BUILTIN_SUBAGENT_TEMPLATES,
    poolStats: {
      activeWriteWorkers: 0,
      maxConcurrentWriteWorkers: 4,
      activeReadonlyWorkers: 0,
      activeLeadAssistants: 0,
      interruptedWorkers: 0,
      pendingApprovals: 0,
      activeAlerts: 0,
    },
    profiles: [],
    missions: [],
    workflowDrafts: [],
    workers: [],
    pendingApprovals: [],
    activeAlerts: [],
    activeThreads: [],
    recentTimeline: [],
    vectorConfig: {
      enabled: false,
      providerKind: 'cloud_open_ai',
      endpoint: '',
      model: '',
      dimensions: null,
      hasApiKey: false,
      apiKeyMasked: null,
    },
  };
}

function computePoolStats(snapshot: SuperAgentOverview): GlobalPoolStats {
  const activeWorkers = snapshot.workers.filter(
    (w) => w.status === 'starting' || w.status === 'running' || w.status === 'waiting',
  );
  const activeWriteWorkers = activeWorkers.filter((w) => w.usesWorktree).length;
  const activeReadonlyWorkers = activeWorkers.filter((w) => !w.usesWorktree).length;
  const activeLeadAssistants = new Set(activeWorkers.map((w) => w.leadAssistantId)).size;
  const interruptedWorkers = snapshot.workers.filter((w) => w.status === 'interrupted' && !w.supersededBy).length;
  const pendingApprovals = snapshot.pendingApprovals.filter((a) => a.status === 'pending').length;
  const activeAlerts = snapshot.activeAlerts.filter((a) => a.status === 'active').length;
  return {
    activeWriteWorkers,
    maxConcurrentWriteWorkers: snapshot.chiefConfig.maxConcurrentWriteWorkers,
    activeReadonlyWorkers,
    activeLeadAssistants,
    interruptedWorkers,
    pendingApprovals,
    activeAlerts,
  };
}

function readLocalOverview(): SuperAgentOverview {
  const store = storage();
  if (!store) return defaultPreviewOverview();
  try {
    const raw = store.getItem(surfaceStorageKey());
    if (!raw) return defaultPreviewOverview();
    const parsed = JSON.parse(raw) as Partial<SuperAgentOverview>;
    const base = defaultPreviewOverview();
    const merged: SuperAgentOverview = {
      ...base,
      ...parsed,
      chiefConfig: { ...base.chiefConfig, ...(parsed.chiefConfig ?? {}) },
      vectorConfig: { ...base.vectorConfig, ...(parsed.vectorConfig ?? {}) },
      templates: parsed.templates?.length ? parsed.templates : base.templates,
    };
    merged.poolStats = computePoolStats(merged);
    return merged;
  } catch (error) {
    log.warn('Failed to read local Super-Agent preview state', { error });
    return defaultPreviewOverview();
  }
}

function writeLocalOverview(snapshot: SuperAgentOverview): SuperAgentOverview {
  const updated: SuperAgentOverview = {
    ...snapshot,
    poolStats: computePoolStats(snapshot),
  };
  const store = storage();
  if (store) {
    try {
      store.setItem(surfaceStorageKey(), JSON.stringify(updated));
    } catch (error) {
      log.warn('Failed to persist local Super-Agent preview state', { error });
    }
  }
  return updated;
}

async function withFallback<T>(command: string, args: unknown, fallback: () => T | Promise<T>): Promise<T> {
  if (!isDesktopRuntime() && isLocalSurface(getActiveSurfaceId())) {
    return fallback();
  }
  return api.invoke<T>(command, args);
}

export const superAgentApi = {
  overview(missionId?: string): Promise<SuperAgentOverview> {
    return withFallback('flint_super_agent_overview', { request: missionId ? { missionId } : {} }, () => readLocalOverview());
  },

  listAssistantSessions(request: ListAssistantSessionsRequest): Promise<ListAssistantSessionsResponse> {
    return withFallback('flint_super_agent_list_sessions', { request }, () => ({
      assistantId: request.assistantId,
      workspaceId: '',
      sessions: [],
    }));
  },

  updateChiefConfig(patch: ChiefConfigPatch): Promise<ChiefConfig> {
    return withFallback('flint_super_agent_update_chief_config', { request: patch }, () => {
      const state = readLocalOverview();
      const next: ChiefConfig = {
        ...state.chiefConfig,
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        ...(patch.engine !== undefined ? { engine: patch.engine } : {}),
        ...(patch.modelId !== undefined ? { modelId: patch.modelId || null } : {}),
        ...(patch.proactiveEnabled !== undefined ? { proactiveEnabled: patch.proactiveEnabled } : {}),
        ...(patch.patrolCooldownSecs !== undefined ? { patrolCooldownSecs: patch.patrolCooldownSecs } : {}),
        ...(patch.stallThresholdSecs !== undefined ? { stallThresholdSecs: patch.stallThresholdSecs } : {}),
        ...(patch.maxConcurrentWriteWorkers !== undefined
          ? { maxConcurrentWriteWorkers: Math.max(1, patch.maxConcurrentWriteWorkers) }
          : {}),
        ...(patch.maxRetryRounds !== undefined ? { maxRetryRounds: Math.max(1, patch.maxRetryRounds) } : {}),
        updatedAt: nowIso(),
      };
      writeLocalOverview({ ...state, chiefConfig: next });
      return next;
    });
  },

  updateQueuedExecution(request: UpdateQueuedExecutionRequest): Promise<{ updated: boolean }> {
    return withFallback('flint_super_agent_update_queued_execution', { request }, () => {
      throw new Error('Updating a queued delegation requires a supporting host.');
    });
  },

  dispatchMission(request: DispatchMissionRequest): Promise<DispatchMissionResult> {
    return withFallback('flint_super_agent_dispatch_mission', { request }, () => {
      if (request.callerTier === 'chief') throw new Error('Chief delegation requires a running host.');
      const state = readLocalOverview();
      const now = nowIso();
      const missionId = newId('msn');
      const templateIds = request.templateIds.length ? request.templateIds : ['coder'];
      const kind = request.kind ?? (templateIds.length > 1 ? 'squad' : 'solo');
      const mission: MissionRecord = {
        id: missionId,
        leadAssistantId: request.leadAssistantId,
        delegatedByChief: false,
        itemId: request.itemId ?? null,
        workspacePath: request.workspacePath ?? null,
        title: request.title,
        summary: request.summary ?? '',
        kind,
        status: 'running',
        retryCount: 0,
        maxRetries: state.chiefConfig.maxRetryRounds,
        createdAt: now,
        updatedAt: now,
        verifySpec: request.verifySpec ?? null,
        verifyRoundsUsed: 0,
        reviewOfMissionId: request.reviewOfMissionId ?? null,
        onRejectMissionId: request.onRejectMissionId ?? null,
        sendBackLimit: request.sendBackLimit,
        sendBackCount: 0,
        workflowRound: 1,
        maxRounds: request.maxRounds,
        discardReason: request.discardReason ?? null,
        redoneFromMissionId: request.redoneFromMissionId ?? null,
        scopeAudit: null,
      };
      const workers: WorkerRunRecord[] = templateIds.map((tplId, idx) => {
        const tpl = state.templates.find((t) => t.id === tplId) ?? BUILTIN_SUBAGENT_TEMPLATES[0];
        const workerId = newId('wrk');
        return {
          id: workerId,
          missionId,
          leadAssistantId: request.leadAssistantId,
          itemId: request.itemId ?? null,
          templateId: tpl.id,
          roleName: `${tpl.rolePrefix}-${idx + 1}`,
          title: `${request.title} · ${tpl.label}`,
          engine: tpl.engine,
          layer: idx > 0 && tpl.id === 'verifier' ? 1 : 0,
          status: idx > 0 && tpl.id === 'verifier' ? 'queued' : 'running',
          usesWorktree: tpl.usesWorktree,
          worktreeId: null,
          worktreePath: null,
          branch: tpl.usesWorktree ? `wt/${tpl.rolePrefix}-${workerId.slice(-6)}` : null,
          claimKey: tpl.usesWorktree ? `worker:${workerId}` : null,
          dependsOn: [],
          retryRound: 0,
          mandate: {
            goal: request.title,
            allowedPaths: request.allowedPaths ?? [],
            forbiddenPaths: request.forbiddenPaths ?? [],
            doneMeans: request.doneMeans ?? 'Verified and ready for review',
            isolateWorktree: tpl.usesWorktree,
            readonly: tpl.readonly,
            modelId: request.modelId ?? null,
            reasoningEffort: request.reasoningEffort ?? null,
            serviceTier: request.serviceTier ?? null,
            fastMode: request.fastMode ?? null,
            presetId: request.presetId ?? null,
            targetSessionId: request.targetSessionId ?? null,
            sessionPolicy: request.sessionPolicy ?? null,
          },
          handoff: null,
          startedAt: now,
          updatedAt: now,
          finishedAt: null,
        };
      });
      writeLocalOverview({
        ...state,
        missions: [mission, ...state.missions],
        workers: [...workers, ...state.workers],
      });
      return { mission, workers };
    });
  },

  cancelMission(missionId: string): Promise<{ cancelledWorkerIds: string[] }> {
    return withFallback('flint_super_agent_cancel_mission', { request: { missionId } }, () => {
      const state = readLocalOverview();
      const now = nowIso();
      const cancelledWorkerIds: string[] = [];
      const workers = state.workers.map((w) => {
        if (w.missionId === missionId && !['completed', 'merged', 'failed', 'stopped'].includes(w.status)) {
          cancelledWorkerIds.push(w.id);
          return { ...w, status: 'stopped' as const, updatedAt: now, finishedAt: now };
        }
        return w;
      });
      const delegations = (state.delegations ?? []).map((d) => {
        if (d.missionId === missionId && ['starting', 'running', 'waiting', 'interrupted'].includes(d.status)) {
          cancelledWorkerIds.push(d.delegationId);
          return { ...d, status: 'cancelled' as const, lastReport: 'Mission cancelled', updatedAt: now };
        }
        return d;
      });
      const missions = state.missions.map((m) =>
        m.id === missionId && !['completed', 'failed', 'cancelled'].includes(m.status)
          ? { ...m, status: 'cancelled' as const, updatedAt: now }
          : m,
      );
      writeLocalOverview({ ...state, missions, workers, delegations });
      return { cancelledWorkerIds };
    });
  },

  reinforceSquad(request: ReinforceSquadRequest): Promise<WorkerRunRecord> {
    return withFallback('flint_super_agent_reinforce_squad', { request }, () => {
      const state = readLocalOverview();
      const mission = state.missions.find((m) => m.id === request.missionId);
      if (!mission) throw new Error(`Mission not found: ${request.missionId}`);
      const tpl = state.templates.find((t) => t.id === request.templateId) ?? BUILTIN_SUBAGENT_TEMPLATES[0];
      const now = nowIso();
      const workerId = newId('wrk');
      const worker: WorkerRunRecord = {
        id: workerId,
        missionId: mission.id,
        leadAssistantId: mission.leadAssistantId,
        itemId: mission.itemId ?? null,
        templateId: tpl.id,
        roleName: `${tpl.rolePrefix}-${workerId.slice(-4)}`,
        title: request.title?.trim() || `${mission.title} · ${tpl.label}`,
        engine: tpl.engine,
        layer: 0,
        status: 'running',
        usesWorktree: tpl.usesWorktree,
        worktreeId: null,
        worktreePath: null,
        branch: tpl.usesWorktree ? `wt/${tpl.rolePrefix}-${workerId.slice(-6)}` : null,
        claimKey: tpl.usesWorktree ? `worker:${workerId}` : null,
        dependsOn: [],
        retryRound: 0,
        mandate: {
          goal: mission.title,
          allowedPaths: [],
          forbiddenPaths: [],
          doneMeans: request.doneMeans ?? 'Reinforcement verified',
          isolateWorktree: tpl.usesWorktree,
          readonly: tpl.readonly,
        },
        handoff: null,
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      };
      writeLocalOverview({
        ...state,
        missions: state.missions.map((m) =>
          m.id === mission.id ? { ...m, kind: 'squad', status: 'running', updatedAt: now } : m,
        ),
        workers: [worker, ...state.workers],
      });
      return worker;
    });
  },

  recordHandoff(request: WorkerHandoff): Promise<ApprovalItem> {
    return withFallback('flint_super_agent_record_handoff', { request }, () => {
      const state = readLocalOverview();
      const now = nowIso();
      const approval: ApprovalItem = {
        id: newId('apr'),
        itemId: null,
        missionId: request.missionId,
        workerId: request.workerId,
        leadAssistantId: request.leadAssistantId,
        kind: 'merge_worktree',
        title: request.summary.slice(0, 64) || 'Worker handoff',
        summary: request.summary,
        diffStats: request.diffStats ?? null,
        branch: null,
        worktreePath: null,
        options: [],
        status: 'pending',
        decisionNote: null,
        createdAt: now,
        resolvedAt: null,
      };
      writeLocalOverview({
        ...state,
        workers: state.workers.map((w) =>
          w.id === request.workerId ? { ...w, status: 'ready_for_approval', handoff: request, updatedAt: now } : w,
        ),
        pendingApprovals: [approval, ...state.pendingApprovals],
      });
      return approval;
    });
  },

  resolveApprovals(request: ResolveApprovalsRequest): Promise<BatchApprovalResult> {
    return withFallback('flint_super_agent_resolve_approvals', { request }, () => {
      const state = readLocalOverview();
      const now = nowIso();
      const idSet = new Set<string>();
      const affectedWorkerIds = new Set<string>();
      const nextStatus = request.decision === 'approve' ? 'approved' : 'rejected';
      const results = request.approvalIds.map((approvalId): ApprovalResolutionItem => {
        const item = state.pendingApprovals.find((approval) => approval.id === approvalId);
        if (item?.status !== 'pending' || idSet.has(approvalId)) {
          return {
            approvalId,
            status: idSet.has(approvalId) ? nextStatus : item?.status ?? 'pending',
            message: 'Approval is no longer available',
            conflictingFiles: [],
          };
        }
        idSet.add(approvalId);
        if (item.workerId) affectedWorkerIds.add(item.workerId);
        return {
          approvalId,
          status: nextStatus,
          message: request.decision === 'approve' ? 'Approved' : 'Rejected',
          conflictingFiles: [],
        };
      });
      const remainingApprovals = state.pendingApprovals.filter((a) => !idSet.has(a.id));
      writeLocalOverview({
        ...state,
        pendingApprovals: remainingApprovals,
        workers: state.workers.map((w) =>
          affectedWorkerIds.has(w.id)
            ? { ...w, status: request.decision === 'approve' ? 'merged' : 'stopped', updatedAt: now, finishedAt: now }
            : w,
        ),
      });
      return {
        results,
        approvedCount: request.decision === 'approve' ? idSet.size : 0,
        rejectedCount: request.decision === 'reject' ? idSet.size : 0,
        conflictCount: 0,
        failedCount: results.length - idSet.size,
      };
    });
  },

  reconcileStartup(): Promise<{ interruptedWorkers: WorkerRunRecord[] }> {
    return withFallback('flint_super_agent_reconcile_startup', { request: {} }, () => ({
      interruptedWorkers: readLocalOverview().workers.filter((w) => w.status === 'interrupted' && !w.supersededBy),
    }));
  },

  resumeWorker(request: ResumeWorkerRequest): Promise<WorkerRunRecord> {
    return withFallback('flint_super_agent_resume_worker', { request }, () => {
      const state = readLocalOverview();
      const target = state.workers.find((w) => w.id === request.workerId);
      if (!target) throw new Error(`Worker not found: ${request.workerId}`);
      const updated: WorkerRunRecord = {
        ...target,
        engine: request.overrideEngine?.trim() || target.engine,
        status: 'running',
        updatedAt: nowIso(),
      };
      writeLocalOverview({
        ...state,
        workers: state.workers.map((w) => (w.id === updated.id ? updated : w)),
      });
      return updated;
    });
  },

  runPatrol(): Promise<{ surfacedAlerts: ProactiveAlert[] }> {
    return withFallback('flint_super_agent_run_patrol', { request: {} }, () => ({
      surfacedAlerts: readLocalOverview().activeAlerts,
    }));
  },

  dismissAlert(request: DismissAlertRequest): Promise<{ updated: boolean }> {
    return withFallback('flint_super_agent_dismiss_alert', { request }, () => {
      const state = readLocalOverview();
      const found = state.activeAlerts.some((a) => a.id === request.alertId);
      writeLocalOverview({
        ...state,
        activeAlerts: state.activeAlerts.filter((a) => a.id !== request.alertId),
      });
      return { updated: found };
    });
  },

  chiefSearch(request: ChiefMemorySearchRequest): Promise<ChiefMemorySearchResponse> {
    return withFallback('flint_super_agent_chief_search', { request }, () => {
      const state = readLocalOverview();
      const q = request.query.trim().toLowerCase();
      const hits = state.recentTimeline
        .filter((e) => (request.includeSuperseded ? true : e.status === 'active'))
        .filter((e) => !q || e.title.toLowerCase().includes(q) || e.summary.toLowerCase().includes(q))
        .slice(0, request.limit ?? 12)
        .map((entry) => ({ entry, score: 1, matchedBy: 'keyword' }));
      return {
        query: request.query,
        hits,
        vectorEnabled: state.vectorConfig.enabled,
        embeddingModel: state.vectorConfig.enabled ? state.vectorConfig.model || null : null,
        degraded: null,
      };
    });
  },

  distillCooldown(request: DistillCooldownRequest): Promise<DistillCooldownResult> {
    return withFallback('flint_super_agent_distill_cooldown', { request }, () => {
      const state = readLocalOverview();
      if (!request.signals.length) {
        return { skippedNoop: true, writtenEntries: [], supersededCount: 0 };
      }
      const now = nowIso();
      const entries = request.signals.map((sig) => ({
        id: newId('tle'),
        assistantId: request.assistantId,
        track: 'session_cooldown' as const,
        category: sig.category,
        title: sig.title,
        summary: sig.summary,
        tags: sig.tags ?? [],
        itemId: null,
        status: 'active' as const,
        supersededBy: null,
        createdAt: now,
        updatedAt: now,
      }));
      writeLocalOverview({
        ...state,
        recentTimeline: [...entries, ...state.recentTimeline],
      });
      return { skippedNoop: false, writtenEntries: entries, supersededCount: 0 };
    });
  },

  updateProfile(request: UpdateAssistantProfileRequest): Promise<AssistantProfileCard> {
    return withFallback('flint_super_agent_update_profile', { request }, () => {
      const state = readLocalOverview();
      const now = nowIso();
      const existing = state.profiles.find((p) => p.assistantId === request.assistantId);
      const next: AssistantProfileCard = {
        assistantId: request.assistantId,
        displayName: request.displayName ?? existing?.displayName ?? request.assistantId,
        engine: request.engine ?? existing?.engine ?? DEFAULT_CHIEF_ENGINE,
        modelId: request.modelId !== undefined ? (request.modelId || null) : (existing?.modelId ?? null),
        personaSummary: existing?.personaSummary ?? '',
        specialties: request.specialties ?? existing?.specialties ?? [],
        activeFocus: request.activeFocus ?? existing?.activeFocus ?? [],
        preferredWorkerEngines: request.preferredWorkerEngines ?? existing?.preferredWorkerEngines ?? [],
        totalCompleted: existing?.totalCompleted ?? 0,
        totalFailed: existing?.totalFailed ?? 0,
        totalRejected: existing?.totalRejected ?? 0,
        recentPitfalls: existing?.recentPitfalls ?? [],
        notes: request.notes ?? existing?.notes ?? '',
        lastActiveAt: existing?.lastActiveAt ?? null,
        updatedAt: now,
      };
      const profiles = existing
        ? state.profiles.map((p) => (p.assistantId === next.assistantId ? next : p))
        : [...state.profiles, next];
      writeLocalOverview({ ...state, profiles });
      return next;
    });
  },

  upsertWorkflowDraft(request: UpsertWorkflowDraftRequest): Promise<WorkflowDraftRecord> {
    return withFallback('flint_super_agent_upsert_workflow_draft', { request }, () => {
      const state = readLocalOverview();
      const now = nowIso();
      const drafts = state.workflowDrafts ?? [];
      const existing = request.id ? drafts.find((d) => d.id === request.id) : undefined;
      const next: WorkflowDraftRecord = {
        id: existing?.id ?? request.id ?? newId('draft'),
        title: request.title.trim(),
        summary: (request.summary ?? '').trim(),
        source: request.source ?? existing?.source ?? 'user',
        // Editing a frozen draft must not silently unfreeze it; the explicit
        // freeze/unfreeze RPC owns that transition.
        status: existing?.status ?? 'draft',
        workspacePath: request.workspacePath ?? null,
        projectWorkspaceId: request.projectWorkspaceId ?? null,
        steps: request.steps.map((s, idx) => ({
          ...s,
          id: s.id?.trim() || `step_${idx + 1}`,
          title: s.title.trim(),
          summary: (s.summary ?? '').trim(),
          dependsOnStepIds: s.dependsOnStepIds ?? [],
        })),
        launchedWorkflowId: null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        maxRounds: request.maxRounds ?? existing?.maxRounds,
        frozenAt: existing?.frozenAt ?? null,
        planHash: existing?.planHash ?? null,
      };
      const updatedDrafts = existing
        ? drafts.map((d) => (d.id === next.id ? next : d))
        : [next, ...drafts];
      writeLocalOverview({ ...state, workflowDrafts: updatedDrafts });
      return next;
    });
  },

  discardWorkflowDraft(draftId: string): Promise<{ discarded: boolean }> {
    return withFallback('flint_super_agent_discard_workflow_draft', { request: { draftId } }, () => {
      const state = readLocalOverview();
      const drafts = state.workflowDrafts ?? [];
      const nextDrafts = drafts.filter((d) => d.id !== draftId);
      const discarded = nextDrafts.length !== drafts.length;
      if (discarded) {
        writeLocalOverview({ ...state, workflowDrafts: nextDrafts });
      }
      return { discarded };
    });
  },

  launchWorkflowDraft(draftId: string): Promise<LaunchWorkflowDraftResult> {
    return withFallback('flint_super_agent_launch_workflow_draft', { request: { draftId } }, () => {
      const state = readLocalOverview();
      const drafts = state.workflowDrafts ?? [];
      const draft = drafts.find((d) => d.id === draftId);
      if (!draft) throw new Error(`Workflow draft not found: ${draftId}`);
      const now = nowIso();
      const workflowId = newId('wf_plan');
      const stepToMission = new Map<string, string>();
      const missions: MissionRecord[] = [];
      for (const step of draft.steps) {
        const missionId = newId('msn');
        const deps = (step.dependsOnStepIds ?? [])
          .map((depId) => stepToMission.get(depId))
          .filter((id): id is string => Boolean(id));
        const mission: MissionRecord = {
          id: missionId,
          leadAssistantId: step.leadAssistantId,
          delegatedByChief: true,
          workflowId,
          dependsOnMissionIds: deps,
          artifacts: [],
          workspacePath: step.workspacePath ?? draft.workspacePath ?? null,
          title: step.title,
          summary: step.summary || draft.summary || '',
          kind: 'solo',
          status: deps.length > 0 ? 'planned' : 'running',
          retryCount: 0,
          maxRetries: state.chiefConfig.maxRetryRounds,
          createdAt: now,
          updatedAt: now,
          verifySpec: step.verifySpec ?? null,
          verifyRoundsUsed: 0,
          reviewOfMissionId: step.reviewOfStepId
            ? stepToMission.get(step.reviewOfStepId) ?? null
            : null,
          onRejectMissionId: step.onRejectStepId
            ? stepToMission.get(step.onRejectStepId) ?? null
            : null,
          sendBackLimit: step.sendBackLimit,
          sendBackCount: 0,
          workflowRound: 1,
          maxRounds: draft.maxRounds,
          scopeAudit: null,
        };
        stepToMission.set(step.id, missionId);
        missions.push(mission);
      }
      const launchedDraft: WorkflowDraftRecord = {
        ...draft,
        status: 'launched',
        launchedWorkflowId: workflowId,
        updatedAt: now,
      };
      writeLocalOverview({
        ...state,
        missions: [...missions, ...state.missions],
        workflowDrafts: drafts.filter((d) => d.id !== draftId),
      });
      return { draft: launchedDraft, workflowId, missions };
    });
  },

  freezeWorkflowDraft(request: FreezeWorkflowDraftRequest): Promise<WorkflowDraftRecord> {
    return withFallback('flint_super_agent_freeze_workflow_draft', { request }, () => {
      const state = readLocalOverview();
      const drafts = state.workflowDrafts ?? [];
      const draft = drafts.find((d) => d.id === request.draftId);
      if (!draft) throw new Error(`Workflow draft not found: ${request.draftId}`);
      const now = nowIso();
      const next: WorkflowDraftRecord = request.freeze
        ? {
          ...draft,
          status: 'frozen',
          frozenAt: now,
          planHash: `plan_${draft.id.slice(0, 8)}_${draft.steps.length}_${draft.updatedAt.replace(/[^0-9]/g, '').slice(0, 10)}`,
          updatedAt: now,
        }
        : { ...draft, status: 'draft', frozenAt: null, planHash: null, updatedAt: now };
      writeLocalOverview({
        ...state,
        workflowDrafts: drafts.map((d) => (d.id === next.id ? next : d)),
      });
      return next;
    });
  },

  redoMission(request: RedoMissionRequest): Promise<DispatchMissionResult> {
    return withFallback('flint_super_agent_redo_mission', { request }, () => {
      const state = readLocalOverview();
      const source = state.missions.find((m) => m.id === request.missionId);
      if (!source) throw new Error(`Mission not found: ${request.missionId}`);
      const reason = request.discardReason.trim();
      if (!reason) throw new Error('Discard reason is required.');
      const now = nowIso();
      const mission: MissionRecord = {
        ...source,
        id: newId('msn'),
        status: 'running',
        retryCount: 0,
        verifyRoundsUsed: request.resetVerifyRounds === false ? source.verifyRoundsUsed ?? 0 : 0,
        lastVerifyEvidence: request.resetVerifyRounds === false ? source.lastVerifyEvidence ?? null : null,
        sendBackCount: 0,
        workflowRound: 1,
        lastSendBackReason: null,
        discardReason: reason,
        redoneFromMissionId: source.id,
        scopeAudit: null,
        createdAt: now,
        updatedAt: now,
      };
      const workers = state.workers.filter((w) => w.missionId === source.id).map((w) => ({
        ...w,
        id: newId('wrk'),
        missionId: mission.id,
        status: 'running' as const,
        updatedAt: now,
        finishedAt: null,
      }));
      writeLocalOverview({
        ...state,
        missions: [mission, ...state.missions.map((m) =>
          m.id === source.id ? { ...m, status: 'cancelled' as const, discardReason: reason, updatedAt: now } : m)],
        workers: [...workers, ...state.workers],
      });
      return { mission, workers };
    });
  },

  sendBackMission(request: SendBackMissionRequest): Promise<SendBackMissionResult> {
    return withFallback('flint_super_agent_send_back_mission', { request }, () => {
      const state = readLocalOverview();
      const mission = state.missions.find((m) => m.id === request.missionId);
      if (!mission) throw new Error(`Mission not found: ${request.missionId}`);
      const reason = request.reason.trim();
      if (!reason) throw new Error('Send-back reason is required.');
      const targetId = mission.onRejectMissionId ?? mission.reviewOfMissionId ?? null;
      if (!targetId) throw new Error('This mission has no send-back target.');
      const now = nowIso();
      const sendBackCount = (mission.sendBackCount ?? 0) + 1;
      const workflowRound = (mission.workflowRound ?? 1) + 1;
      const circuitBroken = (mission.sendBackLimit !== undefined && sendBackCount >= mission.sendBackLimit)
        || (mission.maxRounds !== undefined && workflowRound > mission.maxRounds);
      writeLocalOverview({
        ...state,
        missions: state.missions.map((m) =>
          m.id === mission.id
            ? {
              ...m,
              status: circuitBroken ? 'interrupted' as const : 'planned' as const,
              sendBackCount,
              workflowRound,
              lastSendBackReason: reason,
              updatedAt: now,
            }
            : m.id === targetId
              ? { ...m, status: 'running' as const, updatedAt: now }
              : m),
      });
      return {
        bouncedToMissionId: targetId,
        sendBackCount,
        workflowRound,
        circuitBroken,
        message: circuitBroken ? `Circuit broken after ${sendBackCount} send-backs.` : `Sent back to ${targetId}.`,
      };
    });
  },

  getVectorConfig(): Promise<VectorModelConfig> {
    return withFallback('flint_super_agent_vector_config_get', { request: {} }, () => readLocalOverview().vectorConfig);
  },

  setVectorConfig(request: VectorModelConfigWrite): Promise<VectorModelConfig> {
    return withFallback('flint_super_agent_vector_config_set', { request }, () => {
      const state = readLocalOverview();
      const hasKey = Boolean(request.apiKey?.trim()) || state.vectorConfig.hasApiKey;
      const next: VectorModelConfig = {
        enabled: request.enabled,
        providerKind: request.providerKind,
        endpoint: request.endpoint.trim(),
        model: request.model.trim(),
        dimensions: request.dimensions ?? null,
        hasApiKey: hasKey,
        apiKeyMasked: hasKey ? '••••' : null,
      };
      writeLocalOverview({ ...state, vectorConfig: next });
      return next;
    });
  },

  steerWorker(workerId: string, content: string): Promise<boolean> {
    return withFallback('flint_worker_steer', { request: { workerId, content } }, () => false);
  },

  listenUpdated(callback: (payload?: unknown) => void): () => void {
    if (!isDesktopRuntime()) return () => {};
    try {
      return api.listen<unknown>(SUPER_AGENT_EVENTS.updated, callback);
    } catch (error) {
      log.warn('Failed to subscribe to super-agent updated event', { error });
      return () => {};
    }
  },

  listenChiefAlert(callback: () => void): () => void {
    if (!isDesktopRuntime()) return () => {};
    try {
      return api.listen(SUPER_AGENT_EVENTS.chiefAlert, (() => callback()) as never);
    } catch (error) {
      log.warn('Failed to subscribe to chief alert event', { error });
      return () => {};
    }
  },
};
