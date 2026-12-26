import { create } from 'zustand';
import { orchestrationApi } from '@/core/orchestration/orchestrationApi';
import {
  getActiveSurfaceScope,
  isLocalSurface,
  type SurfaceScope,
} from '@/infrastructure/peer-device/deviceSurface';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { isRemoteWorkspace } from '@/shared/types/global-state';
import { createLogger } from '@/shared/utils/logger';
import { superAgentApi } from './superAgentApi';
import { DraftSaveQueue } from './draftSaveQueue';
import type {
  AssistantProfileCard,
  BatchApprovalResult,
  ChiefConfig,
  ChiefConfigPatch,
  ChiefMemorySearchResponse,
  DelegationProgress,
  DelegationRecord,
  DispatchMissionRequest,
  DispatchMissionResult,
  FreezeWorkflowDraftRequest,
  LaunchWorkflowDraftResult,
  ProactiveAlert,
  RedoMissionRequest,
  ReinforceSquadRequest,
  ResolveApprovalsRequest,
  ResumeWorkerRequest,
  SendBackMissionRequest,
  SendBackMissionResult,
  SuperAgentOverview,
  UpdateAssistantProfileRequest,
  UpdateQueuedExecutionRequest,
  UpsertWorkflowDraftRequest,
  VectorModelConfig,
  VectorModelConfigWrite,
  WorkerRunRecord,
  WorkflowDraftRecord,
} from './types';

const log = createLogger('useSuperAgentStore');

export const SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR =
  'Flint Super-Agent orchestration is unsupported for remote workspaces';

function isLocalSurfaceOnRemoteWorkspace(scope: SurfaceScope): boolean {
  if (!isLocalSurface(scope.surfaceId)) return false;
  return isRemoteWorkspace(workspaceManager.getState().currentWorkspace);
}

/** Lifecycle bindings from the last authoritative overview, not streaming progress. */
export type ActiveDelegationBinding = Pick<DelegationRecord,
  'delegationId' | 'sessionId' | 'turnId' | 'targetAssistantId' | 'targetWorkspaceId' | 'status'>;
const NO_ACTIVE_DELEGATIONS: readonly ActiveDelegationBinding[] = [];

/** One streaming progress sample, keyed by delegation. Kept OUTSIDE `overview` so
 * high-frequency heartbeats never replace the overview identity that artifact
 * sniffing, canvas scope grouping and graph layout are derived from. */
export interface LiveDelegationProgress {
  progress: DelegationProgress;
  updatedAt: string;
}
export type ProgressByDelegation = Readonly<Record<string, LiveDelegationProgress>>;
const NO_PROGRESS: ProgressByDelegation = {};

function activeBindings(
  rows: readonly DelegationRecord[] | undefined, previous: readonly ActiveDelegationBinding[],
): readonly ActiveDelegationBinding[] {
  const active = rows?.filter(
    row => row.status === 'starting' || row.status === 'running' || row.status === 'waiting',
  );
  if (!active?.length) return NO_ACTIVE_DELEGATIONS;
  // Overview order is by activity. Progress reordering is not a lifecycle change.
  active.sort((a, b) => a.delegationId.localeCompare(b.delegationId));
  return active.length === previous.length && active.every((row, i) => {
    const prev = previous[i];
    return prev.delegationId === row.delegationId && prev.sessionId === row.sessionId && prev.turnId === row.turnId && prev.status === row.status
      && prev.targetWorkspaceId === row.targetWorkspaceId && prev.targetAssistantId === row.targetAssistantId;
  }) ? previous : active;
}

interface SuperAgentState {
  activeDelegations: readonly ActiveDelegationBinding[];
  overview: SuperAgentOverview | null;
  /** Streaming-only progress patches; authoritative snapshots rebuild it from `overview`. */
  progressByDelegation: ProgressByDelegation;
  loading: boolean;
  error: string | null;
  busyAction: string | null;
  /** 按动作键独立引用计数追踪并发忙态，避免巡检与 Chief 配置互相覆盖提前解锁。 */
  busyActions: Readonly<Record<string, number>>;
  lastBatchResult: BatchApprovalResult | null;
  searchResult: ChiefMemorySearchResponse | null;
  searching: boolean;
  subscribed: boolean;

  isActionBusy: (action: string) => boolean;

  /** Clear the outgoing projection inside the transport commit for this activation. */
  resetForSurface: (scope: SurfaceScope, hydrate: boolean) => void;
  refresh: () => Promise<SuperAgentOverview | null>;
  ensureSubscribed: () => () => void;
  updateChiefConfig: (patch: ChiefConfigPatch) => Promise<ChiefConfig>;
  updateVectorConfig: (config: VectorModelConfigWrite) => Promise<VectorModelConfig>;
  updateProfile: (request: UpdateAssistantProfileRequest) => Promise<AssistantProfileCard>;
  upsertWorkflowDraft: (request: UpsertWorkflowDraftRequest) => Promise<WorkflowDraftRecord>;
  freezeWorkflowDraft: (request: FreezeWorkflowDraftRequest) => Promise<WorkflowDraftRecord>;
  redoMission: (request: RedoMissionRequest) => Promise<DispatchMissionResult>;
  sendBackMission: (request: SendBackMissionRequest) => Promise<SendBackMissionResult>;
  discardWorkflowDraft: (draftId: string) => Promise<boolean>;
  launchWorkflowDraft: (draftId: string) => Promise<LaunchWorkflowDraftResult>;
  updateQueuedExecution: (request: UpdateQueuedExecutionRequest) => Promise<boolean>;
  dispatchMission: (request: DispatchMissionRequest) => Promise<DispatchMissionResult>;
  cancelMission: (missionId: string) => Promise<{ cancelledWorkerIds: string[] }>;
  reinforceSquad: (request: ReinforceSquadRequest) => Promise<WorkerRunRecord>;
  resolveApprovals: (request: ResolveApprovalsRequest) => Promise<BatchApprovalResult>;
  resumeWorker: (request: ResumeWorkerRequest) => Promise<WorkerRunRecord>;
  steerWorker: (workerId: string, content: string) => Promise<boolean>;
  runPatrol: () => Promise<ProactiveAlert[]>;
  dismissAlert: (alertId: string, snoozeSecs?: number) => Promise<boolean>;
  searchChiefMemory: (query: string, includeSuperseded?: boolean) => Promise<ChiefMemorySearchResponse>;
  clearSearch: () => void;
}

interface ProgressUpdate {
  kind: 'delegation_progress';
  delegationId: string;
  missionId: string;
  sessionId: string;
  turnId: string;
  updatedAt: string;
  clearedStall: boolean;
  progress: DelegationProgress;
}

function isProgressUpdate(payload: unknown): payload is ProgressUpdate {
  if (!payload || typeof payload !== 'object') return false;
  const e = payload as Partial<ProgressUpdate>;
  return e.kind === 'delegation_progress' && typeof e.delegationId === 'string' && typeof e.missionId === 'string'
    && typeof e.sessionId === 'string' && typeof e.turnId === 'string' && typeof e.updatedAt === 'string'
    && typeof e.clearedStall === 'boolean' && !!e.progress && typeof e.progress === 'object' && !Array.isArray(e.progress);
}

interface OverviewRefresh {
  scope: SurfaceScope;
  dirty: boolean;
  promise: Promise<SuperAgentOverview | null>;
}

let activeSubscribers = 0;
let unlistenUpdated: (() => void) | null = null;
let unlistenAlert: (() => void) | null = null;
let unlistenWorker: (() => void) | null = null;
let unlistenWorkspace: (() => void) | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

const noOverview = { overview: null, activeDelegations: NO_ACTIVE_DELEGATIONS, progressByDelegation: NO_PROGRESS };

const emptyProjection = {
  ...noOverview,
  loading: false,
  error: null,
  busyAction: null,
  busyActions: {} as Readonly<Record<string, number>>,
  lastBatchResult: null,
  searchResult: null,
  searching: false,
};

function incBusyActions(
  current: Readonly<Record<string, number>>,
  action: string,
): { busyActions: Readonly<Record<string, number>>; busyAction: string | null } {
  const next: Record<string, number> = {
    ...current,
    [action]: (current[action] ?? 0) + 1,
  };
  return { busyActions: next, busyAction: action };
}

function decBusyActions(
  current: Readonly<Record<string, number>>,
  action: string,
): { busyActions: Readonly<Record<string, number>>; busyAction: string | null } {
  const prev = current[action] ?? 0;
  const next: Record<string, number> = { ...current };
  if (prev <= 1) {
    delete next[action];
  } else {
    next[action] = prev - 1;
  }
  const remainingKeys = Object.keys(next);
  return {
    busyActions: next,
    busyAction: remainingKeys.length > 0 ? remainingKeys[remainingKeys.length - 1] : null,
  };
}

function cancelScheduledRefresh(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

export const useSuperAgentStore = create<SuperAgentState>((set, get) => {
  let refreshFlight: OverviewRefresh | null = null;
  const draftSaves = new Map<string, DraftSaveQueue<UpsertWorkflowDraftRequest>>();

  function draftQueue(id: string) {
    let queue = draftSaves.get(id);
    if (!queue) {
      queue = new DraftSaveQueue<UpsertWorkflowDraftRequest>();
      draftSaves.set(id, queue);
    }
    return queue;
  }

  function saveDraft(request: UpsertWorkflowDraftRequest, isLatest: () => boolean) {
    return mutate(
      `draft:${request.id ?? 'new'}`,
      () => superAgentApi.upsertWorkflowDraft(request),
      ({ overview }, draft) => {
        if (!overview || !isLatest()) return {};
        const existing = overview.workflowDrafts ?? [];
        const workflowDrafts = existing.some((d) => d.id === draft.id)
          ? existing.map((d) => (d.id === draft.id ? draft : d))
          : [draft, ...existing];
        return { overview: { ...overview, workflowDrafts } };
      },
    );
  }

  async function afterDraftSaves<T>(id: string, run: () => Promise<T>): Promise<T> {
    const scope = getActiveSurfaceScope();
    const queue = draftSaves.get(id);
    while (queue?.flight) {
      await queue.flight;
      scope.assertCurrent(`draft:${id}`);
    }
    return run();
  }

  /** Replay invalidated reads before publishing a snapshot for this activation. */
  async function refreshOverview(flight: OverviewRefresh): Promise<SuperAgentOverview | null> {
    const isCurrent = () => refreshFlight === flight && flight.scope.isCurrent();
    while (isCurrent()) {
      flight.dirty = false;
      if (isLocalSurfaceOnRemoteWorkspace(flight.scope)) {
        refreshFlight = null;
        set({
          ...noOverview,
          loading: false,
          error: SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR,
        });
        return null;
      }
      let overview: SuperAgentOverview;
      try {
        overview = await superAgentApi.overview();
      } catch (error) {
        if (!isCurrent()) return null;
        if (flight.dirty) continue;
        refreshFlight = null;
        const message = error instanceof Error ? error.message : String(error);
        log.warn('Failed to refresh Super-Agent overview', { error: message });
        set({ activeDelegations: NO_ACTIVE_DELEGATIONS, loading: false, error: message });
        return null;
      }
      if (!isCurrent()) return null;
      if (flight.dirty) continue;
      refreshFlight = null;
      // A read can observe an intermediate RPC in a coalesced save. Keep the
      // last published row until the latest receipt invalidates/replays reads.
      const saving = get().overview?.workflowDrafts?.filter((d) => draftSaves.get(d.id)?.flight);
      if (saving?.length) {
        const rows = new Map((overview.workflowDrafts ?? []).map((d) => [d.id, d]));
        for (const draft of saving) rows.set(draft.id, draft);
        overview = { ...overview, workflowDrafts: [...rows.values()] };
      }
      // Progress patches below cannot start/settle/rebind a run. Keep their hot
      // path independent of sidebar selectors (and of the size of mission history).
      const activeDelegations = activeBindings(overview.delegations, get().activeDelegations);
      // Rebuild the streaming slice from the authoritative snapshot so stale
      // heartbeats cannot outlive a structural refresh.
      const progressByDelegation: Record<string, LiveDelegationProgress> = {};
      for (const row of overview.delegations ?? []) {
        if (row.progress) progressByDelegation[row.delegationId] = { progress: row.progress, updatedAt: row.updatedAt };
      }
      set({ overview, activeDelegations, progressByDelegation, loading: false, error: null });
      return flight.scope.isCurrent() ? overview : null;
    }
    return null;
  }

  let chiefConfigQueue: Promise<void> | null = null;
  let chiefConfigSeq = 0;

  async function mutate<T>(
    action: string,
    invoke: () => Promise<T>,
    apply?: (state: SuperAgentState, result: T) => Partial<SuperAgentState>,
    reload?: 'background' | 'await',
  ): Promise<T> {
    const scope = getActiveSurfaceScope();
    set((state) => ({ ...incBusyActions(state.busyActions, action), error: null }));
    try {
      scope.assertCurrent(action);
      const result = await invoke();
      scope.assertCurrent(action);
      if ((apply || reload) && refreshFlight?.scope === scope) refreshFlight.dirty = true;
      set((state) => ({ ...decBusyActions(state.busyActions, action), ...apply?.(state, result) }));
      scope.assertCurrent(action);
      if (reload === 'background') {
        void get().refresh();
      } else if (reload === 'await') {
        await get().refresh();
        scope.assertCurrent(action);
      }
      return result;
    } catch (error) {
      scope.assertCurrent(action);
      set((state) => ({
        ...decBusyActions(state.busyActions, action),
        error: error instanceof Error ? error.message : String(error),
      }));
      throw error;
    }
  }

  const refreshIfSubscribed = () => {
    const { overview, error, loading, refresh } = get();
    if (activeSubscribers > 0 && (!overview || error !== null) && !loading) void refresh();
  };

  return {
    ...emptyProjection,
    subscribed: false,
    isActionBusy: (action) => {
      const state = get();
      return (state.busyActions[action] ?? 0) > 0 || state.busyAction === action;
    },

    resetForSurface: (scope, hydrate) => {
      cancelScheduledRefresh();
      refreshFlight = null;
      chiefConfigQueue = null;
      chiefConfigSeq += 1;
      for (const queue of draftSaves.values()) queue.clear();
      draftSaves.clear();
      set(emptyProjection);
      // Start network work only after the synchronous transport commit completes.
      if (hydrate && activeSubscribers > 0) {
        queueMicrotask(() => {
          if (scope.isCurrent()) refreshIfSubscribed();
        });
      }
    },

    refresh: () => {
      const scope = getActiveSurfaceScope();
      if (isLocalSurfaceOnRemoteWorkspace(scope)) {
        cancelScheduledRefresh();
        refreshFlight = null;
        set({
          ...noOverview,
          loading: false,
          error: SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR,
        });
        return Promise.resolve(null);
      }
      if (refreshFlight?.scope === scope) {
        refreshFlight.dirty = true;
        return refreshFlight.promise;
      }
      cancelScheduledRefresh();
      const flight: OverviewRefresh = {
        scope,
        dirty: false,
        promise: Promise.resolve().then(() => refreshOverview(flight)),
      };
      refreshFlight = flight;
      set((state) => ({ loading: state.overview === null, error: null }));
      return flight.promise;
    },

    ensureSubscribed: () => {
      activeSubscribers += 1;
      if (activeSubscribers === 1) {
        const isTestEnv = import.meta.env.MODE === 'test';
        let pendingHiddenRefresh = false;
        const scheduleRefreshWithDelay = (delayMs: number) => {
          const scope = getActiveSurfaceScope();
          if (isLocalSurfaceOnRemoteWorkspace(scope)) {
            cancelScheduledRefresh();
            refreshFlight = null;
            pendingHiddenRefresh = false;
            set({
              ...noOverview,
              loading: false,
              error: SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR,
            });
            return;
          }
          // Skip fetching the full Super-Agent overview over IPC while the window
          // is hidden/minimized; flush once when the window becomes visible again.
          if (!isTestEnv && typeof document !== 'undefined' && document.hidden) {
            pendingHiddenRefresh = true;
            cancelScheduledRefresh();
            return;
          }
          if (refreshFlight?.scope === scope) {
            refreshFlight.dirty = true;
            return;
          }
          // Coalesce, but don't postpone the read indefinitely under concurrent updates.
          if (refreshTimer !== null) return;
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            if (scope.isCurrent()) void get().refresh();
          }, delayMs);
        };
        const scheduleOverviewRefresh = () => scheduleRefreshWithDelay(isTestEnv ? 120 : 250);
        const scheduleWorkerRefresh = () => scheduleRefreshWithDelay(isTestEnv ? 120 : 650);
        const onVisibilityChange = () => {
          if (typeof document !== 'undefined' && !document.hidden && pendingHiddenRefresh) {
            pendingHiddenRefresh = false;
            scheduleOverviewRefresh();
          }
        };
        if (!isTestEnv && typeof document !== 'undefined') {
          document.addEventListener('visibilitychange', onVisibilityChange);
        }
        let lastKnownRemote = isLocalSurfaceOnRemoteWorkspace(getActiveSurfaceScope());
        unlistenWorkspace = workspaceManager.addEventListener(() => {
          const scope = getActiveSurfaceScope();
          if (!isLocalSurface(scope.surfaceId)) return;
          const nowRemote = isLocalSurfaceOnRemoteWorkspace(scope);
          if (nowRemote === lastKnownRemote) return;
          lastKnownRemote = nowRemote;
          if (nowRemote) {
            cancelScheduledRefresh();
            refreshFlight = null;
            pendingHiddenRefresh = false;
            set({
              ...noOverview,
              loading: false,
              error: SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR,
            });
          } else {
            void get().refresh();
          }
        });
        const listenerScope = getActiveSurfaceScope();
        unlistenUpdated = superAgentApi.listenUpdated((event) => {
          const { overview } = get();
          // Older hosts emit invalidations only. A switched surface, a hidden window,
          // an in-flight hydrate, or an alert change also needs an authoritative read.
          if (!isProgressUpdate(event) || event.clearedStall || !listenerScope.isCurrent()
            || isLocalSurfaceOnRemoteWorkspace(listenerScope) || refreshFlight || !overview?.delegations
            || (!isTestEnv && typeof document !== 'undefined' && document.hidden)) {
            scheduleOverviewRefresh();
            return;
          }
          const i = overview.delegations.findIndex((d) => d.delegationId === event.delegationId);
          const row = overview.delegations[i];
          if (!row || row.missionId !== event.missionId || row.sessionId !== event.sessionId || row.turnId !== event.turnId
            || row.status !== 'running' || !Number.isFinite(Date.parse(event.updatedAt))) {
            scheduleOverviewRefresh();
            return;
          }
          // Monotonic guard against out-of-order heartbeats: the newest streaming
          // sample wins, regardless of the authoritative snapshot's age.
          const knownAt = Math.max(
            Date.parse(row.updatedAt) || 0,
            Date.parse(get().progressByDelegation[event.delegationId]?.updatedAt ?? '') || 0,
          );
          if (Date.parse(event.updatedAt) < knownAt) return;
          set((state) => ({
            progressByDelegation: {
              ...state.progressByDelegation,
              [event.delegationId]: { progress: event.progress, updatedAt: event.updatedAt },
            },
          }));
        });
        unlistenAlert = superAgentApi.listenChiefAlert(scheduleOverviewRefresh);
        unlistenWorker = orchestrationApi.listenWorkerUpdated(scheduleWorkerRefresh);
        const prevUnlistenWorkspace = unlistenWorkspace;
        unlistenWorkspace = () => {
          prevUnlistenWorkspace?.();
          if (!isTestEnv && typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange);
          }
        };
        set({ subscribed: true });
      }
      refreshIfSubscribed();
      return () => {
        activeSubscribers = Math.max(0, activeSubscribers - 1);
        if (activeSubscribers === 0) {
          unlistenUpdated?.();
          unlistenAlert?.();
          unlistenWorker?.();
          unlistenWorkspace?.();
          unlistenUpdated = null;
          unlistenAlert = null;
          unlistenWorker = null;
          unlistenWorkspace = null;
          cancelScheduledRefresh();
          set({ subscribed: false });
        }
      };
    },

    updateChiefConfig: (patch) => {
      const seq = ++chiefConfigSeq;
      const scope = getActiveSurfaceScope();
      set((state) => ({ ...incBusyActions(state.busyActions, 'chiefConfig'), error: null }));

      const run = async (): Promise<ChiefConfig> => {
        try {
          scope.assertCurrent('chiefConfig');
          const chiefConfig = await superAgentApi.updateChiefConfig(patch);
          scope.assertCurrent('chiefConfig');
          if (refreshFlight?.scope === scope) refreshFlight.dirty = true;
          // 独立递减本次 chiefConfig 忙态计数；仅当仍为最新序号时应用回包防止过期覆盖
          set((state) => ({
            ...decBusyActions(state.busyActions, 'chiefConfig'),
            ...(seq === chiefConfigSeq
              ? { overview: state.overview ? { ...state.overview, chiefConfig } : null }
              : {}),
          }));
          if (seq === chiefConfigSeq) {
            void get().refresh();
          }
          return chiefConfig;
        } catch (error) {
          scope.assertCurrent('chiefConfig');
          set((state) => ({
            ...decBusyActions(state.busyActions, 'chiefConfig'),
            ...(seq === chiefConfigSeq
              ? { error: error instanceof Error ? error.message : String(error) }
              : {}),
          }));
          throw error;
        }
      };

      // 无在途请求时同步启动，确保同 tick 内即可挂载到目标 surface 的调用链路；
      // 有在途请求时严格串行排队，杜绝并发乱序覆盖。
      const previous = chiefConfigQueue;
      const task = previous ? previous.then(run) : run();
      const tail = task.then(
        () => undefined,
        () => undefined,
      );
      chiefConfigQueue = tail;
      void tail.then(() => {
        if (chiefConfigQueue === tail) {
          chiefConfigQueue = null;
        }
      });
      return task;
    },

    updateVectorConfig: (config) => mutate(
      'vectorConfig',
      () => superAgentApi.setVectorConfig(config),
      ({ overview }, vectorConfig) => ({ overview: overview ? { ...overview, vectorConfig } : null }),
    ),

    updateProfile: (request) => mutate(
      `profile:${request.assistantId}`,
      () => superAgentApi.updateProfile(request),
      ({ overview }, profile) => {
        if (!overview) return {};
        const exists = overview.profiles.some((p) => p.assistantId === profile.assistantId);
        const profiles = exists
          ? overview.profiles.map((p) => (p.assistantId === profile.assistantId ? profile : p))
          : [...overview.profiles, profile];
        return { overview: { ...overview, profiles } };
      },
    ),

    upsertWorkflowDraft: (request) => {
      // Creates have no shared identity; never coalesce two new plans.
      if (!request.id) return saveDraft(request, () => true);
      const queue = draftQueue(request.id);
      queue.stage(request);
      return queue.flush(saveDraft);
    },

    freezeWorkflowDraft: (request) => {
      const { draftId } = request;
      const run = async () => {
        const queue = draftQueue(draftId);
        const revision = queue.revision;
        const receipt = await mutate(
          `draft-freeze:${draftId}`,
          () => superAgentApi.freezeWorkflowDraft(request),
          ({ overview }, draft) => {
            if (!overview || revision !== queue.revision) return {};
            const workflowDrafts = (overview.workflowDrafts ?? []).map((d) => (d.id === draftId ? draft : d));
            return { overview: { ...overview, workflowDrafts } };
          },
          'await',
        );
        // Unfreeze publishes an editable row before its overview read finishes.
        if (revision !== queue.revision) {
          return get().overview?.workflowDrafts?.find((d) => d.id === draftId) ?? receipt;
        }
        return receipt;
      };
      return request.freeze ? afterDraftSaves(draftId, run) : run();
    },

    redoMission: (request) => mutate(
      `redo:${request.missionId}`, () => superAgentApi.redoMission(request), undefined, 'await',
    ),

    sendBackMission: (request) => mutate(
      `send-back:${request.missionId}`, () => superAgentApi.sendBackMission(request), undefined, 'await',
    ),

    discardWorkflowDraft: (draftId) => mutate(
      `draft-discard:${draftId}`,
      async () => (await superAgentApi.discardWorkflowDraft(draftId)).discarded,
      ({ overview }, discarded) => {
        if (discarded !== true) return {};
        draftSaves.get(draftId)?.clear();
        draftSaves.delete(draftId);
        if (!overview) return {};
        const workflowDrafts = (overview.workflowDrafts ?? []).filter((d) => d.id !== draftId);
        return { overview: { ...overview, workflowDrafts } };
      },
    ),

    launchWorkflowDraft: (draftId) => afterDraftSaves(draftId, () => mutate(
      `draft-launch:${draftId}`,
      () => superAgentApi.launchWorkflowDraft(draftId),
      undefined,
      'await',
    )),

    updateQueuedExecution: (request) => mutate(
      `execution:${request.delegationId}`,
      async () => {
        if (isLocalSurfaceOnRemoteWorkspace(getActiveSurfaceScope())) {
          throw new Error(SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR);
        }
        if (get().overview?.supportsQueuedExecutionEdits !== true) {
          throw new Error('This host does not support queued execution edits.');
        }
        return (await superAgentApi.updateQueuedExecution(request)).updated;
      },
      undefined,
      'await', // Rehydrate on conflict as well: the executor may have claimed the task.
    ),

    dispatchMission: (request) => mutate(
      'dispatch', () => superAgentApi.dispatchMission(request), undefined, 'await',
    ),

    cancelMission: (missionId) => mutate(
      `cancel:${missionId}`, () => superAgentApi.cancelMission(missionId), undefined, 'await',
    ),

    reinforceSquad: (request) => mutate(
      `reinforce:${request.missionId}`, () => superAgentApi.reinforceSquad(request), undefined, 'await',
    ),

    resolveApprovals: (request) => mutate(
      'resolveApprovals',
      () => superAgentApi.resolveApprovals(request),
      (_state, lastBatchResult) => ({ lastBatchResult }),
      'await',
    ),

    resumeWorker: (request) => mutate(
      `resume:${request.workerId}`, () => superAgentApi.resumeWorker(request), undefined, 'await',
    ),

    steerWorker: (workerId, content) => mutate(
      `steer:${workerId}`, () => superAgentApi.steerWorker(workerId, content),
    ),

    runPatrol: () => mutate(
      'patrol', async () => (await superAgentApi.runPatrol()).surfacedAlerts, undefined, 'await',
    ),

    dismissAlert: (alertId, snoozeSecs) => mutate(
      `alert:${alertId}`,
      async () => (await superAgentApi.dismissAlert({ alertId, snoozeSecs })).updated,
      undefined,
      'await',
    ),

    searchChiefMemory: async (query, includeSuperseded = false) => {
      const action = 'search Chief memory';
      const scope = getActiveSurfaceScope();
      set({ searching: true, error: null });
      try {
        scope.assertCurrent(action);
        const searchResult = await superAgentApi.chiefSearch({ query, includeSuperseded, limit: 16 });
        scope.assertCurrent(action);
        set({ searchResult, searching: false });
        scope.assertCurrent(action);
        return searchResult;
      } catch (error) {
        scope.assertCurrent(action);
        set({ searching: false, error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    },

    clearSearch: () => set({ searchResult: null }),
  };
});
