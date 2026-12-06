import { describe, expect, it } from 'vitest';
import type {
  ApprovalItem,
  DelegationRecord,
  MissionRecord,
  WorkerRunRecord,
  WorkflowDraftRecord,
  WorkflowDraftStep,
} from '@/core/super-agent';
import {
  buildMissionCanvasGraph,
  collectCanvasScopes,
  wouldCreateStepCycle,
} from './superAgentMissionCanvasLayout';
import { stripMarkdownSummary, type AssistantViewItem } from './superAgentViewModel';

const ASSISTANTS: AssistantViewItem[] = [
  {
    id: 'ast-a',
    name: 'Alpha',
    disambig: '',
    displayLabel: 'Alpha',
    engine: 'acp:antigravity',
    engineLabel: 'Antigravity',
    color: '#2563eb',
    specialty: 'Architecture',
    status: 'idle',
    activeCount: 0,
    pendingApprovalCount: 0,
    currentTask: '',
  },
  {
    id: 'ast-b',
    name: 'Beta',
    disambig: '',
    displayLabel: 'Beta',
    engine: 'acp:codex',
    engineLabel: 'Codex',
    color: '#059669',
    specialty: 'Review',
    status: 'idle',
    activeCount: 0,
    pendingApprovalCount: 0,
    currentTask: '',
  },
];

function makeMission(overrides: Partial<MissionRecord> & { id: string; title: string }): MissionRecord {
  return {
    leadAssistantId: 'ast-a',
    delegatedByChief: true,
    summary: '',
    kind: 'solo',
    status: 'completed',
    retryCount: 0,
    maxRetries: 2,
    createdAt: '2026-12-06T10:00:00Z',
    updatedAt: '2026-12-06T10:00:00Z',
    ...overrides,
  };
}

describe('superAgentMissionCanvasLayout', () => {
  it('groups parallel race missions sharing workflowId with a group box and synthesis node', () => {
    const missions: MissionRecord[] = [
      makeMission({
        id: 'm-race-1',
        title: '[赛马 · Alpha] 检索架构优化',
        leadAssistantId: 'ast-a',
        workflowId: 'wf_race_1',
        status: 'completed',
      }),
      makeMission({
        id: 'm-race-2',
        title: '[赛马 · Beta] 检索架构优化',
        leadAssistantId: 'ast-b',
        workflowId: 'wf_race_1',
        status: 'running',
      }),
    ];

    const scopes = collectCanvasScopes({
      missions,
      workers: [],
      delegations: [],
      approvals: [],
      workflowDrafts: [],
      hiddenMissionIds: [],
      assistantLookup: ASSISTANTS,
    });

    expect(scopes).toHaveLength(1);
    expect(scopes[0].isParallelRace).toBe(true);
    expect(scopes[0].title).toContain('检索架构优化');

    const graph = buildMissionCanvasGraph({
      scope: scopes[0],
      assistantLookup: ASSISTANTS,
    });
    expect(graph.groups).toHaveLength(1);
    expect(graph.groups[0].label).toContain('2 路');
    const synth = graph.nodes.find((n) => n.kind === 'synthesis');
    expect(synth).toBeDefined();
    expect(graph.edges.filter((e) => e.to === synth!.id)).toHaveLength(2);
  });

  it('lays out fork-and-join draft DAG across columns and detects dependency cycles', () => {
    const steps: WorkflowDraftStep[] = [
      { id: 's1', title: '调研现状', summary: '', leadAssistantId: 'ast-a', dependsOnStepIds: [] },
      { id: 's2', title: '前端实现', summary: '', leadAssistantId: 'ast-a', dependsOnStepIds: ['s1'] },
      { id: 's3', title: '后端实现', summary: '', leadAssistantId: 'ast-b', dependsOnStepIds: ['s1'] },
      { id: 's4', title: '联调验收', summary: '', leadAssistantId: 'ast-b', dependsOnStepIds: ['s2', 's3'] },
    ];
    const draft: WorkflowDraftRecord = {
      id: 'draft_1',
      title: '全栈重构规划',
      summary: '先调研，再并行实现，最后汇合验收',
      source: 'chief',
      status: 'draft',
      steps,
      createdAt: '2026-12-06T11:00:00Z',
      updatedAt: '2026-12-06T11:00:00Z',
    };

    const scopes = collectCanvasScopes({
      missions: [],
      workers: [],
      delegations: [],
      approvals: [],
      workflowDrafts: [draft],
      hiddenMissionIds: [],
      assistantLookup: ASSISTANTS,
    });

    expect(scopes).toHaveLength(1);
    expect(scopes[0].kind).toBe('draft');

    const graph = buildMissionCanvasGraph({
      scope: scopes[0],
      assistantLookup: ASSISTANTS,
    });
    const byStep = new Map(graph.nodes.map((n) => [n.stepId, n]));
    expect(byStep.get('s1')?.column).toBe(0);
    expect(byStep.get('s2')?.column).toBe(1);
    expect(byStep.get('s3')?.column).toBe(1);
    expect(byStep.get('s4')?.column).toBe(2);
    expect(graph.edges).toHaveLength(4);

    // Cycle detection
    expect(wouldCreateStepCycle(steps, 's4', 's1')).toBe(true);
    expect(wouldCreateStepCycle(steps, 's2', 's1')).toBe(true);
    expect(wouldCreateStepCycle(steps, 's2', 's3')).toBe(false);
  });

  it('progressively discloses L0 workers only when expanded while keeping pending approvals visible', () => {
    const missions: MissionRecord[] = [
      makeMission({
        id: 'm-1',
        title: '修复工作区快照',
        status: 'needs_approval',
      }),
    ];
    const workers: WorkerRunRecord[] = [
      {
        id: 'w-1',
        missionId: 'm-1',
        leadAssistantId: 'ast-a',
        templateId: 'coder',
        roleName: 'coder-1',
        title: '核心修复',
        engine: 'acp:antigravity',
        layer: 0,
        status: 'ready_for_approval',
        usesWorktree: true,
        dependsOn: [],
        retryRound: 0,
        mandate: {
          goal: 'fix snapshot',
          allowedPaths: [],
          forbiddenPaths: [],
          doneMeans: 'tests pass',
          isolateWorktree: true,
          readonly: false,
        },
        startedAt: '2026-12-06T10:00:00Z',
        updatedAt: '2026-12-06T10:01:00Z',
      },
    ];
    const approvals: ApprovalItem[] = [
      {
        id: 'apr-1',
        missionId: 'm-1',
        workerId: 'w-1',
        leadAssistantId: 'ast-a',
        kind: 'merge_worktree',
        title: '合并修复分支',
        summary: '2 files changed',
        options: ['approve', 'reject'],
        status: 'pending',
        createdAt: '2026-12-06T10:02:00Z',
      },
    ];
    const delegations: DelegationRecord[] = [];

    const scopes = collectCanvasScopes({
      missions,
      workers,
      delegations,
      approvals,
      workflowDrafts: [],
      hiddenMissionIds: [],
      assistantLookup: ASSISTANTS,
    });

    const collapsed = buildMissionCanvasGraph({
      scope: scopes[0],
      assistantLookup: ASSISTANTS,
    });
    expect(collapsed.nodes.some((n) => n.kind === 'worker')).toBe(false);
    expect(collapsed.nodes.some((n) => n.kind === 'approval')).toBe(true);

    const expanded = buildMissionCanvasGraph({
      scope: scopes[0],
      assistantLookup: ASSISTANTS,
      expandedWorkerMissionIds: new Set(['m-1']),
    });
    expect(expanded.nodes.some((n) => n.kind === 'worker')).toBe(true);
    expect(expanded.edges.some((e) => e.from === 'worker:w-1' && e.to === 'approval:apr-1')).toBe(true);
  });

  it('strips raw markdown formatting tokens from mission summaries', () => {
    const cleaned = stripMarkdownSummary('### 一、核心改动\n1. **重构技能页** (`[mod.rs](file:///a/b/mod.rs)`)');
    expect(cleaned).not.toContain('###');
    expect(cleaned).not.toContain('**');
    expect(cleaned).toContain('核心改动');
    expect(cleaned).toContain('重构技能页');
  });
});
