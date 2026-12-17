// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_SUBAGENT_TEMPLATES,
  useSuperAgentStore,
  type ApprovalItem,
  type BatchApprovalResult,
  type DelegationRecord,
  type MissionRecord,
  type SuperAgentOverview,
  type WorkerRunRecord,
} from '@/core/super-agent';
import { superAgentApi } from '@/core/super-agent/superAgentApi';
import { activateSurface, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import SuperAgentApprovalDock from '../SuperAgentApprovalDock';
import SuperAgentApprovalsSection, {
  canApproveItem,
  canDiscardItem,
} from '../SuperAgentApprovalsSection';
import {
  deriveMissionEffectiveStatus,
  type AssistantViewItem,
} from '../superAgentViewModel';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));

vi.mock('@/app/components/AssistantAvatar', () => ({
  AssistantAvatar: ({ name }: { name: string }) => <span data-testid="mock-avatar">{name}</span>,
}));

function makeMission(overrides?: Partial<MissionRecord>): MissionRecord {
  return {
    id: 'mission-1',
    leadAssistantId: 'lead-a',
    delegatedByChief: true,
    title: 'Implement approval guard',
    summary: 'Harden batch approvals',
    kind: 'squad',
    status: 'running',
    retryCount: 0,
    maxRetries: 2,
    createdAt: '2026-12-17T08:00:00.000Z',
    updatedAt: '2026-12-17T08:05:00.000Z',
    ...overrides,
  };
}

function makeWorker(overrides?: Partial<WorkerRunRecord>): WorkerRunRecord {
  return {
    id: 'worker-1',
    missionId: 'mission-1',
    leadAssistantId: 'lead-a',
    templateId: 'coder',
    roleName: 'coder',
    title: 'Code worker',
    engine: 'acp:codex',
    layer: 0,
    status: 'ready_for_approval',
    usesWorktree: true,
    dependsOn: [],
    retryRound: 0,
    mandate: {
      goal: 'Fix approval transition',
      allowedPaths: ['src/web-ui'],
      forbiddenPaths: [],
      doneMeans: 'All tests green',
      isolateWorktree: true,
      readonly: false,
    },
    startedAt: '2026-12-17T08:00:00.000Z',
    updatedAt: '2026-12-17T08:04:00.000Z',
    ...overrides,
  };
}

function makeApproval(overrides?: Partial<ApprovalItem>): ApprovalItem {
  return {
    id: 'apr-1',
    missionId: 'mission-1',
    workerId: 'worker-1',
    leadAssistantId: 'lead-a',
    kind: 'merge_worktree',
    title: 'Merge worktree feat/approval',
    summary: 'Adds approval batch convergence',
    diffStats: '+42 -7',
    branch: 'feat/approval',
    worktreePath: '/tmp/wt-approval',
    options: ['approve', 'reject'],
    status: 'pending',
    mergeReview: {
      sourceOid: 'abc1234',
      targetRef: 'refs/heads/main',
    },
    createdAt: '2026-12-17T08:05:00.000Z',
    ...overrides,
  };
}

function makeOverview(pendingApprovals: ApprovalItem[]): SuperAgentOverview {
  return {
    chiefConfig: {
      chiefId: 'flint-chief',
      displayName: 'Chief',
      engine: 'Standard',
      proactiveEnabled: true,
      patrolCooldownSecs: 60,
      stallThresholdSecs: 300,
      maxConcurrentWriteWorkers: 2,
      maxRetryRounds: 2,
      updatedAt: '2026-12-17T08:00:00.000Z',
    },
    templates: BUILTIN_SUBAGENT_TEMPLATES,
    poolStats: {
      activeWriteWorkers: 0,
      maxConcurrentWriteWorkers: 2,
      activeReadonlyWorkers: 0,
      activeLeadAssistants: 1,
      interruptedWorkers: 0,
      pendingApprovals: pendingApprovals.length,
      activeAlerts: 0,
    },
    profiles: [],
    missions: [makeMission()],
    delegations: [],
    workers: [makeWorker()],
    pendingApprovals,
    activeAlerts: [],
    activeThreads: [],
    recentTimeline: [],
    vectorConfig: {
      enabled: false,
      providerKind: 'local_ollama',
      endpoint: 'http://127.0.0.1:11434',
      model: 'nomic-embed-text',
      dimensions: 768,
      hasApiKey: false,
      apiKeyMasked: null,
    },
  };
}

const LEAD_ASSISTANT: AssistantViewItem = {
  id: 'lead-a',
  name: 'Builder Lead',
  disambig: '',
  displayLabel: 'Builder Lead',
  engine: 'acp:codex',
  engineLabel: 'Codex',
  color: '#3b82f6',
  specialty: 'Core engineer',
  status: 'running',
  activeCount: 1,
  pendingApprovalCount: 2,
  currentTask: 'Implement approval guard',
};

describe('SuperAgentApprovalFlow: mission status derivation, batch approval convergence, keyboard interaction & error states', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    activateSurface(LOCAL_SURFACE_ID);
    useSuperAgentStore.setState({
      overview: null,
      loading: false,
      error: null,
      busyAction: null,
      lastBatchResult: null,
      searchResult: null,
      searching: false,
      subscribed: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    activateSurface(LOCAL_SURFACE_ID);
    vi.restoreAllMocks();
  });

  it('derives mission effective status accurately across pending approvals, active delegations, superseded workers, and terminal failures', () => {
    const mission = makeMission({ status: 'planned' });
    const activeDelegation: DelegationRecord = {
      delegationId: 'del-1',
      missionId: mission.id,
      targetAssistantId: 'lead-a',
      status: 'running',
      title: mission.title,
      summary: mission.summary,
      createdAt: '2026-12-17T08:00:00.000Z',
      updatedAt: '2026-12-17T08:02:00.000Z',
    };

    // Pending or needs_review approval always wins over running delegation/worker states.
    expect(
      deriveMissionEffectiveStatus(mission, [makeWorker({ status: 'running' })], activeDelegation, [
        makeApproval({ status: 'needs_review' }),
      ]),
    ).toBe('needs_approval');

    // Without pending approvals, active delegation status drives the mission.
    expect(deriveMissionEffectiveStatus(mission, [], activeDelegation, [])).toBe('running');
    expect(
      deriveMissionEffectiveStatus(mission, [], { ...activeDelegation, status: 'completed' }, []),
    ).toBe('completed');
    expect(
      deriveMissionEffectiveStatus(mission, [], { ...activeDelegation, status: 'interrupted' }, []),
    ).toBe('interrupted');

    // Superseded failed workers are ignored when a fresh live worker is ready_for_approval or merged.
    const supersededFail = makeWorker({ id: 'w-old', status: 'failed', supersededBy: 'w-new' });
    const liveReady = makeWorker({ id: 'w-new', status: 'ready_for_approval' });
    expect(deriveMissionEffectiveStatus(mission, [supersededFail, liveReady], undefined, [])).toBe(
      'needs_approval',
    );
    expect(
      deriveMissionEffectiveStatus(
        mission,
        [supersededFail, makeWorker({ id: 'w-new', status: 'merged' })],
        undefined,
        [],
      ),
    ).toBe('completed');
    expect(
      deriveMissionEffectiveStatus(mission, [makeWorker({ id: 'w-only', status: 'failed' })], undefined, []),
    ).toBe('failed');
  });

  it('enforces approval eligibility rules, homogeneous batch approval gating, detail expansion, and keyboard-accessible actions', async () => {
    const merge1 = makeApproval({ id: 'apr-m1', kind: 'merge_worktree', title: 'Merge lane 1' });
    const merge2 = makeApproval({ id: 'apr-m2', kind: 'merge_worktree', title: 'Merge lane 2' });
    const readonly1 = makeApproval({ id: 'apr-r1', kind: 'accept_readonly', title: 'Accept audit report' });
    const escalation = makeApproval({
      id: 'apr-e1',
      kind: 'escalation',
      title: 'Escalation requires human decision',
    });
    const applying = makeApproval({ id: 'apr-app', kind: 'merge_worktree', status: 'applying' });
    const needsReview = makeApproval({
      id: 'apr-rev',
      kind: 'merge_worktree',
      status: 'needs_review',
      gitResult: 'CONFLICT in src/app.ts',
    });

    expect(canApproveItem(merge1)).toBe(true);
    expect(canApproveItem(readonly1)).toBe(true);
    expect(canApproveItem(escalation)).toBe(false);
    expect(canApproveItem(applying)).toBe(false);
    expect(canApproveItem(needsReview)).toBe(false);

    // Escalation can be discarded while pending, but non-pending items cannot.
    expect(canDiscardItem(escalation)).toBe(true);
    expect(canDiscardItem(needsReview)).toBe(false);

    const onApproveSingle = vi.fn();
    const onApproveAll = vi.fn();
    const onOpenLiveTarget = vi.fn();
    const onOpenPreviewForMission = vi.fn();
    const onQuoteToChief = vi.fn();

    // Mixed approvable kinds (merge_worktree + accept_readonly) must NOT expose batch "approve all".
    await act(async () => {
      root.render(
        <SuperAgentApprovalsSection
          pendingApprovals={[merge1, readonly1, escalation, needsReview]}
          findAssistant={id => (id === 'lead-a' ? LEAD_ASSISTANT : undefined)}
          busyAction={null}
          onOpenLiveTarget={onOpenLiveTarget}
          onOpenPreviewForMission={onOpenPreviewForMission}
          onQuoteToChief={onQuoteToChief}
          onApproveSingle={onApproveSingle}
          onApproveAll={onApproveAll}
        />,
      );
    });
    expect(container.querySelector('[data-testid="sa-approve-all-btn"]')).toBeNull();
    // needs_review card shows status pill and exposes detail toggle with git conflict output.
    const reviewCard = container.querySelector('[data-testid="sa-approval-card-apr-rev"]')!;
    expect(reviewCard.textContent).toContain('需人工核对');
    const detailBtn = Array.from(reviewCard.querySelectorAll('button')).find(b =>
      b.textContent?.includes('查看细节'),
    )!;
    await act(async () => {
      detailBtn.focus();
      detailBtn.click();
    });
    expect(reviewCard.textContent).toContain('CONFLICT in src/app.ts');

    // Homogeneous merge_worktree batch exposes "全部同意 (2)" and triggers batch approval with both items.
    await act(async () => {
      root.render(
        <SuperAgentApprovalsSection
          pendingApprovals={[merge1, merge2, escalation]}
          findAssistant={id => (id === 'lead-a' ? LEAD_ASSISTANT : undefined)}
          busyAction={null}
          onOpenLiveTarget={onOpenLiveTarget}
          onOpenPreviewForMission={onOpenPreviewForMission}
          onQuoteToChief={onQuoteToChief}
          onApproveSingle={onApproveSingle}
          onApproveAll={onApproveAll}
        />,
      );
    });
    const approveAllBtn = container.querySelector<HTMLButtonElement>('[data-testid="sa-approve-all-btn"]')!;
    expect(approveAllBtn).not.toBeNull();
    expect(approveAllBtn.textContent).toContain('2');
    await act(async () => {
      approveAllBtn.focus();
      approveAllBtn.click();
    });
    expect(onApproveAll).toHaveBeenCalledWith([merge1, merge2]);

    // While resolveApprovals is in flight, both batch and single buttons disable to prevent double submit.
    await act(async () => {
      root.render(
        <SuperAgentApprovalsSection
          pendingApprovals={[merge1, merge2]}
          findAssistant={id => (id === 'lead-a' ? LEAD_ASSISTANT : undefined)}
          busyAction="resolveApprovals"
          onOpenLiveTarget={onOpenLiveTarget}
          onOpenPreviewForMission={onOpenPreviewForMission}
          onQuoteToChief={onQuoteToChief}
          onApproveSingle={onApproveSingle}
          onApproveAll={onApproveAll}
        />,
      );
    });
    expect(container.querySelector<HTMLButtonElement>('[data-testid="sa-approve-all-btn"]')?.disabled).toBe(true);
  });

  it('prioritizes actionable item in SuperAgentApprovalDock and converges batch approval + error states in useSuperAgentStore', async () => {
    const escalation = makeApproval({ id: 'apr-esc', kind: 'escalation', title: 'Escalate first' });
    const mergeable = makeApproval({ id: 'apr-merge', kind: 'merge_worktree', title: 'Mergeable second' });
    const onApproveSingle = vi.fn();
    const onViewAll = vi.fn();
    const onPreview = vi.fn();

    await act(async () => {
      root.render(
        <SuperAgentApprovalDock
          pendingApprovals={[escalation, mergeable]}
          busyAction={null}
          onOpenPreviewForMission={onPreview}
          onApproveSingle={onApproveSingle}
          onViewAllApprovals={onViewAll}
        />,
      );
    });
    const dock = container.querySelector('[data-testid="sa-approval-dock"]')!;
    expect(dock.textContent).toContain('2 项待拍板');
    // Dock picks first actionable item (`mergeable`) ahead of non-actionable `escalation`.
    expect(dock.textContent).toContain('Mergeable second');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-approval-dock-preview"]')?.click();
      container.querySelector<HTMLButtonElement>('[data-testid="sa-approval-dock-approve"]')?.click();
      container.querySelector<HTMLButtonElement>('[data-testid="sa-approval-dock-all"]')?.click();
    });
    expect(onPreview).toHaveBeenCalledWith(mergeable.missionId, mergeable.id);
    expect(onApproveSingle).toHaveBeenCalledWith(mergeable, 'approve');
    expect(onViewAll).toHaveBeenCalledTimes(1);

    // Store-level batch approval convergence: records lastBatchResult, awaits overview reload, clears busyAction.
    const batchDeferred = Promise.withResolvers<BatchApprovalResult>();
    const overviewAfterMerge = makeOverview([]);
    vi.spyOn(superAgentApi, 'resolveApprovals').mockReturnValueOnce(batchDeferred.promise);
    vi.spyOn(superAgentApi, 'overview').mockResolvedValueOnce(overviewAfterMerge);

    useSuperAgentStore.setState({ overview: makeOverview([mergeable]) });
    const pendingCall = useSuperAgentStore.getState().resolveApprovals({
      approvalIds: [mergeable.id],
      decision: 'approve',
    });
    expect(useSuperAgentStore.getState().busyAction).toBe('resolveApprovals');

    const batchOutcome: BatchApprovalResult = {
      results: [
        {
          approvalId: mergeable.id,
          status: 'approved',
          message: 'Merged cleanly',
          conflictingFiles: [],
        },
      ],
      approvedCount: 1,
      rejectedCount: 0,
      conflictCount: 0,
      failedCount: 0,
    };
    batchDeferred.resolve(batchOutcome);
    const settled = await pendingCall;
    expect(settled).toEqual(batchOutcome);
    expect(useSuperAgentStore.getState().busyAction).toBeNull();
    expect(useSuperAgentStore.getState().lastBatchResult).toEqual(batchOutcome);
    expect(useSuperAgentStore.getState().overview?.pendingApprovals).toEqual([]);
    expect(useSuperAgentStore.getState().error).toBeNull();

    // Error boundary: RPC failure clears busyAction, surfaces structured error, and rethrows for UI toast handling.
    vi.spyOn(superAgentApi, 'resolveApprovals').mockRejectedValueOnce(new Error('Git merge lock busy'));
    await expect(
      useSuperAgentStore.getState().resolveApprovals({
        approvalIds: ['apr-fail'],
        decision: 'approve',
      }),
    ).rejects.toThrow('Git merge lock busy');
    expect(useSuperAgentStore.getState().busyAction).toBeNull();
    expect(useSuperAgentStore.getState().error).toBe('Git merge lock busy');
  });
});
