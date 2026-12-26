// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { orchestrationApi } from '@/core/orchestration/orchestrationApi';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import {
  activateSurface,
  getActiveSurfaceId,
  LOCAL_SURFACE_ID,
  onSurfaceActivated,
  SurfaceChangedError,
} from '@/infrastructure/peer-device/deviceSurface';
import { superAgentApi } from './superAgentApi';
import type { BatchApprovalResult, ChiefMemorySearchResponse, SuperAgentOverview, WorkflowDraftRecord } from './types';
import {
  SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR,
  useSuperAgentStore,
} from './useSuperAgentStore';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { WorkspaceKind } from '@/shared/types/global-state';

const store = useSuperAgentStore;
const batchResult: BatchApprovalResult = {
  results: [], approvedCount: 1, rejectedCount: 0, conflictCount: 0, failedCount: 0,
};
const searchResult: ChiefMemorySearchResponse = { query: 'old surface', hits: [], vectorEnabled: false };

function commitSurface(surfaceId: string, hydrate = true) {
  activateSurface(surfaceId, (scope) => store.getState().resetForSurface(scope, hydrate));
}

const emptyProjection = {
  overview: null,
  loading: false,
  error: null,
  busyAction: null,
  lastBatchResult: null,
  searchResult: null,
  searching: false,
};

let unsubscribe: (() => void) | undefined;

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  commitSurface(LOCAL_SURFACE_ID, false);
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe('Chief device projection', () => {
  it('clears atomically and reloads for the new device without moving stale results or listener timers', async () => {
    const localOverview = await superAgentApi.overview();
    const peerOverview = {
      ...localOverview,
      chiefConfig: { ...localOverview.chiefConfig, displayName: 'Peer Chief' },
    };
    const pendingOverview = Promise.withResolvers<SuperAgentOverview>();
    const pendingSearch = Promise.withResolvers<ChiefMemorySearchResponse>();
    const pendingBatch = Promise.withResolvers<BatchApprovalResult>();
    const pendingConfig = Promise.withResolvers<SuperAgentOverview['chiefConfig']>();
    const overview = vi.spyOn(superAgentApi, 'overview').mockImplementation(() =>
      getActiveSurfaceId() === LOCAL_SURFACE_ID ? pendingOverview.promise : Promise.resolve(peerOverview),
    );
    vi.spyOn(superAgentApi, 'chiefSearch').mockReturnValue(pendingSearch.promise);
    vi.spyOn(superAgentApi, 'resolveApprovals').mockReturnValue(pendingBatch.promise);
    vi.spyOn(superAgentApi, 'updateChiefConfig').mockReturnValue(pendingConfig.promise);
    const stopUpdated = vi.fn();
    const stopAlert = vi.fn();
    const listenUpdated = vi.spyOn(superAgentApi, 'listenUpdated').mockReturnValue(stopUpdated);
    const listenAlert = vi.spyOn(superAgentApi, 'listenChiefAlert').mockReturnValue(stopAlert);
    vi.useFakeTimers();
    store.setState({ overview: localOverview, searchResult, lastBatchResult: batchResult });
    unsubscribe = store.getState().ensureSubscribed();
    listenUpdated.mock.calls[0][0]();

    const oldRead = store.getState().refresh();
    await Promise.resolve();
    listenUpdated.mock.calls[0][0]();
    const oldSearch = expect(store.getState().searchChiefMemory('old surface')).rejects.toBeInstanceOf(SurfaceChangedError);
    const oldBatch = expect(store.getState().resolveApprovals({ approvalIds: ['old'], decision: 'approve' })).rejects.toBeInstanceOf(SurfaceChangedError);
    const oldConfig = expect(store.getState().updateChiefConfig({ displayName: 'Old name' })).rejects.toBeInstanceOf(SurfaceChangedError);
    store.setState({ error: 'Old error', loading: true });
    let projectionAtActivation: unknown;
    const unlistenSurface = onSurfaceActivated(() => { projectionAtActivation = store.getState(); });
    try {
      commitSurface('peer-chief');
    } finally {
      unlistenSurface();
    }
    expect(projectionAtActivation).toMatchObject({ ...emptyProjection, subscribed: true });
    expect(overview).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(overview).toHaveBeenCalledTimes(2);
    expect(store.getState().overview).toBe(peerOverview);

    pendingOverview.resolve(localOverview);
    pendingSearch.resolve(searchResult);
    pendingBatch.resolve(batchResult);
    pendingConfig.reject(new Error('old configuration failure'));
    expect(await oldRead).toBeNull();
    await Promise.all([oldSearch, oldBatch, oldConfig]);
    await vi.advanceTimersByTimeAsync(120);
    expect(overview).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ ...emptyProjection, overview: peerOverview, subscribed: true });
    expect(listenUpdated).toHaveBeenCalledTimes(1);
    expect(listenAlert).toHaveBeenCalledTimes(1);
    expect(stopUpdated).not.toHaveBeenCalled();
    expect(stopAlert).not.toHaveBeenCalled();

    listenAlert.mock.calls[0][0]();
    await vi.advanceTimersByTimeAsync(120);
    expect(overview).toHaveBeenCalledTimes(3);
  });

  it('invalidates an in-flight hydrate even when the device id is unchanged', async () => {
    const localOverview = await superAgentApi.overview();
    const pendingOverview = Promise.withResolvers<SuperAgentOverview>();
    const overview = vi.spyOn(superAgentApi, 'overview').mockReturnValue(pendingOverview.promise);
    const oldRead = store.getState().refresh();
    await Promise.resolve();
    commitSurface(LOCAL_SURFACE_ID, false);
    pendingOverview.resolve(localOverview);
    expect(await oldRead).toBeNull();
    expect(overview).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject(emptyProjection);
  });

  it('shares concurrent refreshes and publishes only the replay after invalidation', async () => {
    const stale = await superAgentApi.overview();
    const fresh = { ...stale, chiefConfig: { ...stale.chiefConfig, displayName: 'Fresh Chief' } };
    const first = Promise.withResolvers<SuperAgentOverview>();
    const replay = Promise.withResolvers<SuperAgentOverview>();
    const overview = vi.spyOn(superAgentApi, 'overview')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(replay.promise);

    const initialRead = store.getState().refresh();
    await Promise.resolve();
    expect(store.getState().refresh()).toBe(initialRead);
    expect(store.getState().refresh()).toBe(initialRead);
    expect(overview).toHaveBeenCalledTimes(1);

    first.resolve(stale);
    await Promise.resolve();
    expect(overview).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ overview: null, loading: true, error: null });

    replay.resolve(fresh);
    expect(await initialRead).toBe(fresh);
    expect(store.getState()).toMatchObject({ ...emptyProjection, overview: fresh });
  });

  it('does not let an in-flight overview overwrite a completed vector update', async () => {
    const stale = await superAgentApi.overview();
    const pending = Promise.withResolvers<SuperAgentOverview>();
    vi.spyOn(superAgentApi, 'overview').mockReturnValueOnce(pending.promise);
    store.setState({ overview: stale });

    const read = store.getState().refresh();
    await Promise.resolve();
    const vectorConfig = await store.getState().updateVectorConfig({
      enabled: true,
      providerKind: 'cloud_open_ai',
      endpoint: 'https://example.test',
      model: 'embedding',
    });

    pending.resolve(stale);
    expect(await read).toMatchObject({ vectorConfig });
    expect(store.getState().overview?.vectorConfig).toEqual(vectorConfig);
  });

  it('refreshes for worker updates, replays updates during a read, and stops on unsubscribe', async () => {
    vi.useFakeTimers();
    const current = await superAgentApi.overview();
    const fresh = { ...current, chiefConfig: { ...current.chiefConfig, displayName: 'Updated Chief' } };
    const pending = Promise.withResolvers<SuperAgentOverview>();
    const overview = vi.spyOn(superAgentApi, 'overview')
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(fresh);
    const stopWorker = vi.fn();
    const listenWorker = vi.spyOn(orchestrationApi, 'listenWorkerUpdated').mockReturnValue(stopWorker);
    store.setState({ overview: current });
    unsubscribe = store.getState().ensureSubscribed();
    const notify = listenWorker.mock.calls[0][0];
    const worker = { id: 'worker', title: 'Worker', status: 'working' as const, startedAt: '', updatedAt: '' };

    notify(worker);
    notify(worker);
    await vi.advanceTimersByTimeAsync(120);
    expect(overview).toHaveBeenCalledTimes(1);

    notify(worker);
    notify(worker);
    pending.reject(new Error('obsolete overview failure'));
    await vi.advanceTimersByTimeAsync(120);
    expect(overview).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ ...emptyProjection, overview: fresh, subscribed: true });

    notify(worker);
    unsubscribe();
    unsubscribe = undefined;
    await vi.advanceTimersByTimeAsync(120);
    expect(stopWorker).toHaveBeenCalledTimes(1);
    expect(overview).toHaveBeenCalledTimes(2);
  });

  it('does not replace a peer command failure with a controller preview', async () => {
    const localOverview = await superAgentApi.overview();
    store.setState({ overview: localOverview });
    const invoke = vi.spyOn(api, 'invoke').mockRejectedValue(new Error('Chief is unsupported on this peer'));

    commitSurface('peer-without-chief');
    expect(await store.getState().refresh()).toBeNull();
    expect(invoke).toHaveBeenCalledWith('flint_super_agent_overview', { request: {} });
    expect(store.getState()).toMatchObject({ overview: null, loading: false, error: 'Chief is unsupported on this peer' });
  });

  it('guards local-surface remote workspaces with an explicit unsupported error and reloads when switching back to local', async () => {
    const localOverview = await superAgentApi.overview();
    const overviewSpy = vi.spyOn(superAgentApi, 'overview').mockResolvedValue(localOverview);
    let currentWorkspace: { id: string; workspaceKind: WorkspaceKind } | null = {
      id: 'remote-ssh-1',
      workspaceKind: WorkspaceKind.Remote,
    };
    const workspaceListeners = new Set<() => void>();
    vi.spyOn(workspaceManager, 'getState').mockImplementation(() => ({
      currentWorkspace,
    }) as any);
    vi.spyOn(workspaceManager, 'addEventListener').mockImplementation((listener) => {
      workspaceListeners.add(listener as () => void);
      return () => { workspaceListeners.delete(listener as () => void); };
    });

    unsubscribe = store.getState().ensureSubscribed();
    expect(overviewSpy).not.toHaveBeenCalled();
    expect(store.getState()).toMatchObject({
      overview: null,
      loading: false,
      error: SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR,
    });

    // Explicit refresh on remote workspace still reports explicit unsupported state without IPC.
    expect(await store.getState().refresh()).toBeNull();
    expect(overviewSpy).not.toHaveBeenCalled();

    // Switching back to a local workspace triggers automatic overview hydration.
    currentWorkspace = { id: 'local-1', workspaceKind: WorkspaceKind.Assistant };
    workspaceListeners.forEach((fn) => fn());
    await vi.waitFor(() => expect(overviewSpy).toHaveBeenCalledTimes(1));
    expect(store.getState()).toMatchObject({
      overview: localOverview,
      loading: false,
      error: null,
    });

    // Switching back to remote clears overview and re-enters explicit unsupported state.
    currentWorkspace = { id: 'remote-ssh-1', workspaceKind: WorkspaceKind.Remote };
    workspaceListeners.forEach((fn) => fn());
    expect(store.getState()).toMatchObject({
      overview: null,
      loading: false,
      error: SUPER_AGENT_REMOTE_WORKSPACE_UNSUPPORTED_ERROR,
    });
    expect(overviewSpy).toHaveBeenCalledTimes(1);
  });

  it('does not block peer-device overview refresh when the local workspace state is remote', async () => {
    const peerOverview = await superAgentApi.overview();
    const overviewSpy = vi.spyOn(superAgentApi, 'overview').mockResolvedValue(peerOverview);
    vi.spyOn(workspaceManager, 'getState').mockReturnValue({
      currentWorkspace: { id: 'remote-ssh-1', workspaceKind: WorkspaceKind.Remote },
    } as any);

    commitSurface('peer-chief', false);
    expect(await store.getState().refresh()).toBe(peerOverview);
    expect(overviewSpy).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ overview: peerOverview, loading: false, error: null });
  });
});

describe('streaming progress slices', () => {
  const mission = {
    id: 'msn-live', leadAssistantId: 'assistant-1', delegatedByChief: true, kind: 'solo' as const,
    status: 'running' as const, title: 'Live', summary: '', retryCount: 0, maxRetries: 2,
    createdAt: '2026-12-08T10:00:00Z', updatedAt: '2026-12-08T10:01:00Z',
  };
  const delegation = {
    delegationId: 'dlg-live', missionId: mission.id, targetAssistantId: mission.leadAssistantId,
    sessionId: 's-live', turnId: 't-live', status: 'running' as const, title: 'Live', summary: '',
    createdAt: mission.createdAt, updatedAt: mission.updatedAt,
  };
  const progressEvent = (updatedAt: string, roundIndex: number) => ({
    kind: 'delegation_progress', delegationId: delegation.delegationId, missionId: delegation.missionId,
    sessionId: delegation.sessionId, turnId: delegation.turnId, clearedStall: false, updatedAt,
    progress: { roundIndex, lastToolName: 'Read', phase: 'tool' as const },
  });

  it('patches streaming progress outside the overview identity without refetching', async () => {
    vi.useFakeTimers();
    const snapshot = await superAgentApi.overview();
    store.setState({ overview: { ...snapshot, missions: [mission], delegations: [delegation] } });
    const listenUpdated = vi.spyOn(superAgentApi, 'listenUpdated').mockReturnValue(() => {});
    const overviewSpy = vi.spyOn(superAgentApi, 'overview').mockResolvedValue(snapshot);
    unsubscribe = store.getState().ensureSubscribed();
    const notify = listenUpdated.mock.calls[0][0] as (event: unknown) => void;

    const before = store.getState().overview;
    notify(progressEvent('2026-12-08T10:02:00Z', 9));
    expect(store.getState().overview).toBe(before);
    expect(store.getState().overview!.delegations![0].progress).toBeUndefined();
    expect(store.getState().progressByDelegation['dlg-live']?.progress)
      .toEqual({ roundIndex: 9, lastToolName: 'Read', phase: 'tool' });
    expect(overviewSpy).not.toHaveBeenCalled();

    // An older heartbeat never wins.
    notify(progressEvent('2026-12-08T10:01:30Z', 4));
    expect(store.getState().progressByDelegation['dlg-live']?.progress.roundIndex).toBe(9);

    // Unknown delegations are structural → coalesced authoritative refresh.
    notify({ ...progressEvent('2026-12-08T10:03:00Z', 2), delegationId: 'dlg-unknown' });
    await vi.advanceTimersByTimeAsync(120);
    expect(overviewSpy).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the streaming slice from every authoritative snapshot', async () => {
    store.setState({
      progressByDelegation: {
        'dlg-stale': { progress: { roundIndex: 99 }, updatedAt: '2026-12-08T10:00:00Z' },
      },
    });
    const snapshot = await superAgentApi.overview();
    const withProgress = { ...delegation, progress: { roundIndex: 3 } };
    vi.spyOn(superAgentApi, 'overview')
      .mockResolvedValue({ ...snapshot, missions: [mission], delegations: [withProgress] });
    await store.getState().refresh();
    expect(store.getState().progressByDelegation).toEqual({
      'dlg-live': { progress: { roundIndex: 3 }, updatedAt: delegation.updatedAt },
    });
  });
});

describe('Chief command receipts', () => {
  it('does not claim Chief delegation or steer delivery in the local preview', async () => {
    const request = { leadAssistantId: 'assistant', title: 'Review', templateIds: ['verifier'] };
    await expect(store.getState().dispatchMission({ ...request, callerTier: 'chief' }))
      .rejects.toThrow('Chief delegation requires a running host.');
    expect(await superAgentApi.overview()).toMatchObject({ missions: [], workers: [] });

    const { mission, workers } = await store.getState().dispatchMission(request);
    expect(mission.delegatedByChief).toBe(false);
    expect(await store.getState().steerWorker(workers[0].id, 'continue')).toBe(false);
  });

  it('does not send queued edits to a host that never advertised the mutation', async () => {
    const overview = await superAgentApi.overview();
    const legacy = { ...overview };
    delete legacy.supportsQueuedExecutionEdits;
    store.setState({ overview: legacy });
    expect(store.getState().overview?.supportsQueuedExecutionEdits).toBeUndefined();
    const update = vi.spyOn(superAgentApi, 'updateQueuedExecution');
    await expect(store.getState().updateQueuedExecution({
      delegationId: 'd', expected: {}, execution: { fastMode: false },
    })).rejects.toThrow('does not support');
    expect(update).not.toHaveBeenCalled();
  });

  it('returns the host acknowledgments for steer and dismiss and propagates host errors', async () => {
    const overview = await superAgentApi.overview();
    commitSurface('peer-chief', false);
    vi.spyOn(superAgentApi, 'overview').mockResolvedValue(overview);
    const invoke = vi.spyOn(api, 'invoke')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ updated: false })
      .mockResolvedValueOnce({ updated: true })
      .mockRejectedValueOnce(new Error('Worker disconnected'));

    expect(await store.getState().steerWorker('worker', 'continue')).toBe(false);
    expect(await store.getState().steerWorker('worker', 'continue')).toBe(true);
    expect(await store.getState().dismissAlert('alert', 900)).toBe(false);
    expect(await store.getState().dismissAlert('alert', 900)).toBe(true);
    await expect(store.getState().steerWorker('worker', 'continue')).rejects.toThrow('Worker disconnected');
    expect(invoke).toHaveBeenCalledWith('flint_worker_steer', { request: { workerId: 'worker', content: 'continue' } });
    expect(invoke).toHaveBeenCalledWith('flint_super_agent_dismiss_alert', { request: { alertId: 'alert', snoozeSecs: 900 } });
    expect(store.getState()).toMatchObject({ busyAction: null, error: 'Worker disconnected' });
  });

  it('serializes rapid Chief config updates and prevents stale responses from overwriting the latest state (P1-06)', async () => {
    const overview = await superAgentApi.overview();
    store.setState({ overview });
    let latestChiefConfig = overview.chiefConfig;
    vi.spyOn(superAgentApi, 'overview').mockImplementation(async () => ({
      ...overview,
      chiefConfig: latestChiefConfig,
    }));
    const first = Promise.withResolvers<typeof overview.chiefConfig>();
    const second = Promise.withResolvers<typeof overview.chiefConfig>();
    const order: string[] = [];
    const updateSpy = vi.spyOn(superAgentApi, 'updateChiefConfig')
      .mockImplementationOnce((patch) => {
        order.push(`first:${patch.maxConcurrentWriteWorkers}`);
        return first.promise;
      })
      .mockImplementationOnce((patch) => {
        order.push(`second:${patch.maxRetryRounds}`);
        return second.promise;
      });

    const p1 = store.getState().updateChiefConfig({ maxConcurrentWriteWorkers: 16 });
    const p2 = store.getState().updateChiefConfig({ maxRetryRounds: 0 });

    // 第二次提交必须等待第一次落盘完成后才发起，期间 busyAction 保持 'chiefConfig'
    expect(order).toEqual(['first:16']);
    expect(store.getState().busyAction).toBe('chiefConfig');

    latestChiefConfig = { ...overview.chiefConfig, maxConcurrentWriteWorkers: 16, maxRetryRounds: 2 };
    first.resolve(latestChiefConfig);
    await p1;
    await Promise.resolve();
    // 第一次返回时仍有后续更新在途，不得过早覆盖或清空 busyAction
    expect(order).toEqual(['first:16', 'second:0']);
    expect(store.getState().busyAction).toBe('chiefConfig');

    latestChiefConfig = { ...overview.chiefConfig, maxConcurrentWriteWorkers: 16, maxRetryRounds: 0 };
    second.resolve(latestChiefConfig);
    await p2;
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(store.getState().busyAction).toBeNull();
    expect(store.getState().overview?.chiefConfig).toMatchObject({
      maxConcurrentWriteWorkers: 16,
      maxRetryRounds: 0,
    });
  });

  it('tracks concurrent patrol and chiefConfig busy actions independently without premature unlock (P2-02)', async () => {
    const overview = await superAgentApi.overview();
    store.setState({ overview });
    vi.spyOn(superAgentApi, 'overview').mockResolvedValue(overview);
    const pendingChief = Promise.withResolvers<typeof overview.chiefConfig>();
    const pendingPatrol = Promise.withResolvers<{ surfacedAlerts: [] }>();
    vi.spyOn(superAgentApi, 'updateChiefConfig').mockReturnValueOnce(pendingChief.promise);
    vi.spyOn(superAgentApi, 'runPatrol').mockReturnValueOnce(pendingPatrol.promise as never);

    const chiefPromise = store.getState().updateChiefConfig({ maxConcurrentWriteWorkers: 8 });
    const patrolPromise = store.getState().runPatrol();

    expect(store.getState().isActionBusy('chiefConfig')).toBe(true);
    expect(store.getState().isActionBusy('patrol')).toBe(true);

    // 巡检先结束，绝不可提前清掉仍在途的 chiefConfig 忙态
    pendingPatrol.resolve({ surfacedAlerts: [] });
    await patrolPromise;
    expect(store.getState().isActionBusy('patrol')).toBe(false);
    expect(store.getState().isActionBusy('chiefConfig')).toBe(true);
    expect(store.getState().busyAction).toBe('chiefConfig');

    // 等 chiefConfig 也结束后才彻底清空
    pendingChief.resolve({ ...overview.chiefConfig, maxConcurrentWriteWorkers: 8 });
    await chiefPromise;
    expect(store.getState().isActionBusy('chiefConfig')).toBe(false);
    expect(store.getState().busyAction).toBeNull();
  });
});

describe('Wave 1 freeze / redo / send-back', () => {
  const draft: WorkflowDraftRecord = {
    id: 'plan', title: 'Original', status: 'draft', summary: '', source: 'user', createdAt: '', updatedAt: '',
    steps: [{ id: 's', title: 'Step', summary: '', leadAssistantId: 'a', dependsOnStepIds: [] }],
  };

  it('coalesces a slow A and queued edits into A then B without publishing A or delaying another draft', async () => {
    const overview = { ...await superAgentApi.overview(), workflowDrafts: [draft] };
    store.setState({ overview });
    const slow = Promise.withResolvers<WorkflowDraftRecord>();
    const writes = vi.spyOn(superAgentApi, 'upsertWorkflowDraft')
      .mockReturnValueOnce(slow.promise)
      .mockImplementation(async (req) => ({ ...draft, ...req }));
    const { upsertWorkflowDraft, freezeWorkflowDraft } = store.getState();
    const titles: string[] = [];
    unsubscribe = store.subscribe(({ overview }) => {
      const row = overview?.workflowDrafts?.find((d) => d.id === draft.id);
      if (row) titles.push(row.title);
    });
    const a = upsertWorkflowDraft({ id: draft.id, title: 'A', steps: draft.steps });
    const middle = upsertWorkflowDraft({ id: draft.id, title: 'intermediate', steps: draft.steps });
    const b = upsertWorkflowDraft({ id: draft.id, title: 'B', steps: draft.steps });
    const frozen = { ...draft, title: 'B', status: 'frozen' as const };
    const freeze = vi.spyOn(superAgentApi, 'freezeWorkflowDraft').mockResolvedValue(frozen);
    vi.spyOn(superAgentApi, 'overview').mockResolvedValue({ ...overview, workflowDrafts: [frozen] });
    const barrier = freezeWorkflowDraft({ draftId: draft.id, freeze: true });
    await upsertWorkflowDraft({ id: 'other', title: 'other', steps: draft.steps });
    expect(writes.mock.calls.map(([req]) => req.title)).toEqual(['A', 'other']);
    expect(freeze).not.toHaveBeenCalled();
    slow.resolve({ ...draft, title: 'A' });
    expect((await Promise.all([a, middle, b])).map((row) => row.title)).toEqual(['B', 'B', 'B']);
    await barrier;
    expect(writes.mock.calls.map(([req]) => req.title)).toEqual(['A', 'other', 'B']);
    expect(titles).not.toContain('A');
    expect(store.getState().overview?.workflowDrafts).toEqual([frozen]);
    expect(store.getState().busyActions).toEqual({});
  });

  it('does not return a stale thaw or publish its slow refresh over a newer command', async () => {
    const overview = { ...await superAgentApi.overview(), workflowDrafts: [draft] };
    const edited = { ...draft, steps: [{ ...draft.steps[0], verifySpec: { checkCommands: ['check B'] } }] };
    const slow = Promise.withResolvers<SuperAgentOverview>();
    const reading = Promise.withResolvers<void>();
    store.setState({ overview: { ...overview, workflowDrafts: [{ ...draft, status: 'frozen' }] } });
    vi.spyOn(superAgentApi, 'freezeWorkflowDraft').mockResolvedValue(draft);
    vi.spyOn(superAgentApi, 'upsertWorkflowDraft').mockResolvedValue(edited);
    const reads = vi.spyOn(superAgentApi, 'overview')
      .mockImplementationOnce(() => { reading.resolve(); return slow.promise; })
      .mockResolvedValue({ ...overview, workflowDrafts: [edited] });
    const thaw = store.getState().freezeWorkflowDraft({ draftId: draft.id, freeze: false });
    await reading.promise;
    expect(store.getState().overview?.workflowDrafts).toEqual([draft]);
    await store.getState().upsertWorkflowDraft({ id: draft.id, title: draft.title, steps: edited.steps });
    slow.resolve(overview);
    expect(await thaw).toEqual(edited);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(store.getState().overview?.workflowDrafts).toEqual([edited]);
  });

  it('keeps the overview row unless discard returns true', async () => {
    store.setState({ overview: { ...await superAgentApi.overview(), workflowDrafts: [draft] } });
    vi.spyOn(superAgentApi, 'discardWorkflowDraft')
      .mockResolvedValueOnce({ discarded: false }).mockResolvedValueOnce({ discarded: true });
    expect(await store.getState().discardWorkflowDraft(draft.id)).toBe(false);
    expect(store.getState().overview?.workflowDrafts).toEqual([draft]);
    expect(await store.getState().discardWorkflowDraft(draft.id)).toBe(true);
    expect(store.getState().overview?.workflowDrafts).toEqual([]);
  });

  it('freezes a draft, then unfreezes it, keeping planHash only while frozen', async () => {
    commitSurface(LOCAL_SURFACE_ID, false);
    const draft = await store.getState().upsertWorkflowDraft({
      title: 'Wave 1 plan', steps: [{ id: 's1', title: 'Step 1', summary: '', leadAssistantId: 'ast-a', dependsOnStepIds: [] }],
    });
    const frozen = await store.getState().freezeWorkflowDraft({ draftId: draft.id, freeze: true });
    expect(frozen.status).toBe('frozen');
    expect(frozen.planHash).toBeTruthy();
    expect(frozen.frozenAt).toBeTruthy();
    const thawed = await store.getState().freezeWorkflowDraft({ draftId: draft.id, freeze: false });
    expect(thawed.status).toBe('draft');
    expect(thawed.planHash).toBeNull();
  });

  it('redoes a mission with a discard reason and sends a review mission back', async () => {
    commitSurface(LOCAL_SURFACE_ID, false);
    const { mission } = await store.getState().dispatchMission({
      leadAssistantId: 'ast-a', title: 'Impl', templateIds: ['coder'], onRejectMissionId: 'upstream', sendBackLimit: 2,
    });
    const redone = await store.getState().redoMission({ missionId: mission.id, discardReason: '边界漏测', resetVerifyRounds: true });
    expect(redone.mission.id).not.toBe(mission.id);
    expect(redone.mission.redoneFromMissionId).toBe(mission.id);
    expect(redone.mission.discardReason).toBe('边界漏测');
    await expect(store.getState().redoMission({ missionId: mission.id, discardReason: '  ' })).rejects.toThrow();
    const sentBack = await store.getState().sendBackMission({ missionId: mission.id, reason: '补边界用例' });
    expect(sentBack.bouncedToMissionId).toBe('upstream');
    expect(sentBack.sendBackCount).toBe(1);
    expect(sentBack.workflowRound).toBe(2);
  });
});
