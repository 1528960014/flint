import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import type { ContentRef } from '@/domains/contracts/layout';
import {
  useOrchestrationStore,
  type MissionNodeView,
  type WorkflowDraftView,
} from '@/domains/stores/orchestrationStore';
import { computeDraftDagLayout, computeMissionDagLayout, SuperAgentScene } from './index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('computeMissionDagLayout & computeDraftDagLayout', () => {
  it('computes topological layers and smooth cubic Bezier edges for a diamond DAG', () => {
    const missions: MissionNodeView[] = [
      { missionId: 'm1', title: 'Plan', summary: '', status: 'completed', leadAssistantId: 'a1', kind: 'solo', dependsOnMissionIds: [], artifacts: [] },
      { missionId: 'm2', title: 'Track D1', summary: '', status: 'running', leadAssistantId: 'a2', kind: 'solo', dependsOnMissionIds: ['m1'], artifacts: [] },
      { missionId: 'm3', title: 'Track D2', summary: '', status: 'running', leadAssistantId: 'a3', kind: 'squad', dependsOnMissionIds: ['m1'], artifacts: [{ title: 'store.ts', path: 'src/store.ts' }] },
      { missionId: 'm4', title: 'Integrate', summary: '', status: 'planned', leadAssistantId: 'a1', kind: 'solo', dependsOnMissionIds: ['m2', 'm3'], artifacts: [] },
    ];

    const graph = computeMissionDagLayout(missions);
    expect(graph.layerCount).toBe(3);
    expect(graph.nodes).toHaveLength(4);
    expect(graph.edges).toHaveLength(4);

    const byId = new Map(graph.nodes.map(n => [n.id, n]));
    expect(byId.get('m1')?.layer).toBe(0);
    expect(byId.get('m2')?.layer).toBe(1);
    expect(byId.get('m3')?.layer).toBe(1);
    expect(byId.get('m4')?.layer).toBe(2);
    expect(byId.get('m3')?.artifactCount).toBe(1);
    expect(graph.edges.every(e => e.pathD.startsWith('M ') && e.pathD.includes(' C '))).toBe(true);
    expect(graph.edges.some(e => e.active)).toBe(true);
  });

  it('handles cycles safely without hanging and lays out workflow draft steps', () => {
    const cyclic: MissionNodeView[] = [
      { missionId: 'a', title: 'A', summary: '', status: 'running', leadAssistantId: 'x', kind: 'solo', dependsOnMissionIds: ['b'], artifacts: [] },
      { missionId: 'b', title: 'B', summary: '', status: 'running', leadAssistantId: 'y', kind: 'solo', dependsOnMissionIds: ['a'], artifacts: [] },
    ];
    const cyclicGraph = computeMissionDagLayout(cyclic);
    expect(cyclicGraph.nodes).toHaveLength(2);
    expect(cyclicGraph.edges).toHaveLength(2);

    const draft: WorkflowDraftView = {
      draftId: 'd1',
      title: 'Release Flow',
      summary: '',
      source: 'chief',
      status: 'draft',
      steps: [
        { id: 's1', title: 'Lint', summary: '', leadAssistantId: 'coder', dependsOnStepIds: [] },
        { id: 's2', title: 'Build', summary: '', leadAssistantId: 'coder', dependsOnStepIds: ['s1'] },
      ],
    };
    const draftGraph = computeDraftDagLayout(draft);
    expect(draftGraph.layerCount).toBe(2);
    expect(draftGraph.edges).toHaveLength(1);
  });
});

describe('SuperAgentScene interactions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useOrchestrationStore.getState().reset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useOrchestrationStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('handles approvals, alerts dismiss/snooze, patrol, DAG node inspection, cancel, draft launch, and quick dispatch', async () => {
    const refreshSuperAgent = vi.fn().mockResolvedValue(undefined);
    const resolveApproval = vi.fn().mockResolvedValue(undefined);
    const dismissAlert = vi.fn().mockResolvedValue(undefined);
    const runPatrol = vi.fn().mockResolvedValue(undefined);
    const cancelMission = vi.fn().mockResolvedValue(undefined);
    const launchWorkflowDraft = vi.fn().mockResolvedValue(undefined);
    const discardWorkflowDraft = vi.fn().mockResolvedValue(undefined);
    const dispatchMission = vi.spyOn(daemonSdk.superAgent, 'dispatchMission').mockResolvedValue({
      missionId: 'm-new', title: 'Phase 3B 注册接线', status: 'planned', leadAssistantId: 'coder-1',
    });
    vi.spyOn(daemonSdk.chat, 'getModelConfigs').mockResolvedValue([]);
    vi.spyOn(daemonSdk.superAgent, 'getOverview').mockResolvedValue({
      missions: [], workers: [], alerts: [], approvals: [], delegations: [],
    });
    vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async <T,>(command: string) => {
      if (command !== 'flint_super_agent_overview') throw new Error(command);
      const { missions, workers } = useOrchestrationStore.getState();
      return { missions, workers, delegations: [] } as T;
    });
    const bindDaemonEvents = vi.fn().mockReturnValue(() => {});

    useOrchestrationStore.setState({
      chiefConfig: {
        chiefId: 'chief',
        displayName: 'Flint Chief',
        engine: 'acp:antigravity',
        modelId: 'gemini-pro',
        proactiveEnabled: true,
        maxConcurrentWriteWorkers: 2,
        patrolCooldownSecs: 300,
      },
      profiles: [
        {
          assistantId: 'coder-1',
          displayName: 'Coder',
          engine: 'Standard',
          personaSummary: 'Frontend & Rust',
          specialties: ['react', 'rust'],
          activeFocus: ['web-ui-next'],
          totalCompleted: 9,
          totalFailed: 1,
          totalRejected: 0,
          status: 'busy',
        },
      ],
      missions: [
        {
          missionId: 'm1',
          title: 'Track D2',
          summary: 'Build Super Agent workbench',
          status: 'running',
          leadAssistantId: 'coder-1',
          kind: 'squad',
          dependsOnMissionIds: [],
          workspacePath: 'C:/repo/flint',
          artifacts: [{ title: 'SuperAgentScene.tsx', path: 'src/scenes/super-agent/SuperAgentScene.tsx' }],
        },
      ],
      workers: [
        { workerId: 'w1', title: 'Verifier L0', status: 'running', missionId: 'm1', templateId: 'verifier' },
      ],
      approvals: [
        {
          approvalId: 'apr-1',
          missionId: 'm1',
          leadAssistantId: 'coder-1',
          kind: 'worker_handoff',
          title: '合入 Track D2 变更',
          summary: '包含 orchestrationStore 与场景组件',
          diffStats: '+1200 -0',
          branch: 'feat/track-d2',
          status: 'pending',
        },
      ],
      alerts: [
        {
          alertId: 'alt-1',
          kind: 'stalled_worker',
          title: 'Verifier 心跳超时',
          detail: '超过 10 分钟无新日志',
          severity: 'warning',
          status: 'active',
          relatedAssistantIds: ['coder-1'],
        },
      ],
      workflowDrafts: [
        {
          draftId: 'draft-1',
          title: 'Phase 3B Wiring',
          summary: 'Register scenes',
          source: 'chief',
          status: 'draft',
          steps: [{ id: 's1', title: 'Update registry', summary: '', leadAssistantId: 'coder-1', dependsOnStepIds: [] }],
        },
      ],
      refreshSuperAgent,
      resolveApproval,
      dismissAlert,
      runPatrol,
      cancelMission,
      launchWorkflowDraft,
      discardWorkflowDraft,
      bindDaemonEvents,
    });

    const openedPreviews: ContentRef[] = [];
    await act(async () => {
      root.render(
        <SuperAgentScene
          sessionId="sess-1"
          workspaceId="ws-1"
          workspacePath="C:/repo/flint"
          onOpenPreview={ref => openedPreviews.push(ref)}
        />,
      );
    });

    expect(refreshSuperAgent).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Flint Chief');
    expect(container.textContent).toContain('Coder');
    const switchTab = async (label: string) => {
      await act(async () => {
        Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(b => b.textContent?.includes(label))!.click();
      });
    };
    await switchTab('审批与告警中心');
    expect(container.textContent).toContain('合入 Track D2 变更');
    expect(container.textContent).toContain('Verifier 心跳超时');

    // 1. Snooze alert (900s) & Dismiss alert
    const alertsBar = container.querySelector('[data-testid="proactive-alerts-bar"]')!;
    const snoozeBtn = Array.from(alertsBar.querySelectorAll('button')).find(b => b.textContent?.includes('稍后提醒'));
    const dismissBtn = Array.from(alertsBar.querySelectorAll('button')).find(b => b.textContent?.includes('忽略'));
    const patrolBtn = Array.from(alertsBar.querySelectorAll('button')).find(b => b.textContent?.includes('重新巡检'));

    await act(async () => {
      snoozeBtn?.click();
    });
    await act(async () => {
      dismissBtn?.click();
      patrolBtn?.click();
    });
    expect(dismissAlert).toHaveBeenCalledWith('alt-1', 900);
    expect(dismissAlert).toHaveBeenCalledWith('alt-1', undefined);
    expect(runPatrol).toHaveBeenCalledTimes(1);

    // 2. Open Approval detail dialog and reject with reason
    const approvalBar = container.querySelector('[data-testid="unified-approval-bar"]')!;
    const detailBtn = Array.from(approvalBar.querySelectorAll('button')).find(b => b.textContent?.includes('详情'));
    await act(async () => {
      detailBtn?.click();
    });
    const noteInput = document.body.querySelector<HTMLInputElement>('#approval-decision-note');
    expect(noteInput).toBeTruthy();
    await act(async () => {
      if (noteInput) setNativeInputValue(noteInput, '请补充单测');
    });
    const rejectWithNoteBtn = Array.from(document.body.querySelectorAll('button')).find(b =>
      b.textContent?.includes('附理由驳回'),
    );
    await act(async () => {
      rejectWithNoteBtn?.click();
    });
    expect(resolveApproval).toHaveBeenCalledWith('apr-1', 'reject', '请补充单测');

    // 3. Click DAG node -> inspect -> click artifact preview & cancel mission
    await switchTab('作战画布');
    const dagNode = container.querySelector<HTMLButtonElement>('[data-dag-node="m1"]');
    await act(async () => {
      dagNode?.click();
    });
    const inspector = container.querySelector('[data-testid="mission-inspector"]')!;
    expect(inspector.textContent).toContain('Verifier L0');

    const artifactBtn = Array.from(inspector.querySelectorAll('button')).find(b =>
      b.textContent?.includes('SuperAgentScene.tsx'),
    );
    const cancelBtn = Array.from(inspector.querySelectorAll('button')).find(b =>
      b.textContent?.includes('取消任务'),
    );
    await act(async () => {
      artifactBtn?.click();
      cancelBtn?.click();
    });
    expect(openedPreviews[0]).toEqual({
      kind: 'file-preview',
      workspaceId: 'ws-1',
      path: 'src/scenes/super-agent/SuperAgentScene.tsx',
    });
    expect(cancelMission).toHaveBeenCalledWith('m1');

    // 4. Launch workflow draft
    const draftsBar = container.querySelector('[data-testid="workflow-drafts-bar"]')!;
    const launchBtn = Array.from(draftsBar.querySelectorAll('button')).find(b => b.textContent?.includes('启动'));
    await act(async () => {
      launchBtn?.click();
    });
    expect(launchWorkflowDraft).toHaveBeenCalledWith('draft-1');

    // 5. Open quick dispatch dialog & submit
    const dispatchOpenBtn = Array.from(container.querySelectorAll('button')).find(b =>
      b.textContent?.includes('快捷派单'),
    );
    await act(async () => {
      dispatchOpenBtn?.click();
    });
    const titleInput = document.body.querySelector<HTMLInputElement>('#dispatch-title');
    const doneInput = document.body.querySelector<HTMLInputElement>('#dispatch-done-means');
    await act(async () => {
      if (titleInput) setNativeInputValue(titleInput, 'Phase 3B 注册接线');
      if (doneInput) setNativeInputValue(doneInput, '全量测试通过');
    });
    const submitBtn = Array.from(document.body.querySelectorAll('button')).find(b =>
      b.textContent?.includes('确认派发'),
    );
    await act(async () => {
      submitBtn?.click();
    });
    expect(dispatchMission).toHaveBeenCalledWith(
      expect.objectContaining({
        leadAssistantId: 'coder-1',
        title: 'Phase 3B 注册接线',
        doneMeans: '全量测试通过',
        sessionPolicy: 'auto',
        workspacePath: 'C:/repo/flint',
        projectWorkspaceId: 'ws-1',
      }),
    );
  });
});
