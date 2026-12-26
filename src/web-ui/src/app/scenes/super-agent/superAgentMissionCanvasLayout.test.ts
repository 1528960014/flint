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
  applyNodePositionOverrides,
  buildMissionCanvasGraph,
  canvasBounds,
  canvasGrid,
  collectCanvasScopes,
  fitCanvasView,
  findNearestSpliceEdge,
  spliceDraftStepOnEdge,
  viewportToWorld,
  wouldCreateStepCycle,
  zoomCanvasAt,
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

    const moved = applyNodePositionOverrides(graph, {
      'mission:m-race-1': { x: -2000, y: -1500 },
      'mission:m-race-2': { x: 5000, y: 3000 },
      [synth!.id]: { x: -9000, y: -8000 },
    });
    expect(moved.groups[0]).toMatchObject({
      x: -2016, y: -1530, width: 7000 + 256 + 32, height: 4500 + 108 + 46,
    });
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

  it('fits every corner and centers the true signed bounds, even below manual zoom for an overview', () => {
    const boxes = [{ x: -2000, y: -1500, width: 256, height: 108 }, { x: 5000, y: 3000, width: 256, height: 108 }];
    const c = fitCanvasView(boxes, 900, 600);
    expect(c.zoom).toBeGreaterThan(0);
    expect(c.zoom).toBeLessThan(0.25);
    for (const b of boxes) {
      expect(c.x + b.x * c.zoom).toBeGreaterThanOrEqual(48 - 1e-8);
      expect(c.x + (b.x + b.width) * c.zoom).toBeLessThanOrEqual(852 + 1e-8);
      expect(c.y + b.y * c.zoom).toBeGreaterThanOrEqual(32 - 1e-8);
      expect(c.y + (b.y + b.height) * c.zoom).toBeLessThanOrEqual(520 + 1e-8);
    }
    expect(c.x + (-2000 + 7256 / 2) * c.zoom).toBeCloseTo(450);
    expect(c.y + (-1500 + 4608 / 2) * c.zoom).toBeCloseTo((32 + 520) / 2);
    expect(zoomCanvasAt(c, { x: 10, y: 20 }, c.zoom / 2)).toBe(c);
    expect(zoomCanvasAt(c, { x: 10, y: 20 }, c.zoom * 1.1).zoom).toBe(0.25);
  });

  it('clamps manual zoom to 25–250% without moving the world point under the cursor', () => {
    const camera = { x: 5000.125, y: -1500.375, zoom: 1.1375 };
    const anchor = { x: 171.75, y: 83.25 };
    const world = viewportToWorld(camera, anchor);
    for (const [requested, expected] of [[0.01, 0.25], [1.613, 1.613], [10, 2.5]]) {
      const next = zoomCanvasAt(camera, anchor, requested);
      expect(next.zoom).toBe(expected);
      expect(next.x + world.x * next.zoom).toBeCloseTo(anchor.x, 9);
      expect(next.y + world.y * next.zoom).toBeCloseTo(anchor.y, 9);
    }
  });

  it('tiles fractional grid periods about the world origin in every quadrant', () => {
    for (const zoom of [0.09, 0.25, 0.793, 1, 2.5]) {
      const camera = { x: -1000000.375, y: 87654.25, zoom };
      const grid = canvasGrid(camera);
      expect(grid.size).toBeGreaterThanOrEqual(14);
      expect(grid.size).toBeLessThan(28);
      const tier = Math.log2(grid.size / (22 * zoom));
      expect(tier).toBeCloseTo(Math.round(tier));
      for (const [pan, phase] of [[camera.x, grid.x], [camera.y, grid.y]]) {
        expect(phase).toBeGreaterThanOrEqual(0);
        expect(phase).toBeLessThan(grid.size);
        const periods = (pan - phase - grid.size / 2) / grid.size;
        expect(periods).toBeCloseTo(Math.round(periods), 8);
      }
    }
  });

  it('strips raw markdown formatting tokens from mission summaries', () => {
    const cleaned = stripMarkdownSummary('### 一、核心改动\n1. **重构技能页** (`[mod.rs](file:///a/b/mod.rs)`)');
    expect(cleaned).not.toContain('###');
    expect(cleaned).not.toContain('**');
    expect(cleaned).toContain('核心改动');
    expect(cleaned).toContain('重构技能页');
  });

  it('applies user-dragged node position overrides, detects spliceable draft edges, and splices inline steps', () => {
    const steps: WorkflowDraftStep[] = [
      { id: 's1', title: '实现', summary: '', leadAssistantId: 'ast-a', dependsOnStepIds: [] },
      { id: 's2', title: '验收', summary: '', leadAssistantId: 'ast-b', dependsOnStepIds: ['s1'] },
    ];
    const draft: WorkflowDraftRecord = {
      id: 'draft_splice',
      title: '插队测试',
      summary: '',
      source: 'user',
      status: 'draft',
      steps,
      createdAt: '2026-12-07T00:00:00Z',
      updatedAt: '2026-12-07T00:00:00Z',
    };
    const scope = collectCanvasScopes({
      missions: [],
      workers: [],
      delegations: [],
      approvals: [],
      workflowDrafts: [draft],
      hiddenMissionIds: [],
      assistantLookup: ASSISTANTS,
    })[0];

    const base = buildMissionCanvasGraph({ scope, assistantLookup: ASSISTANTS });
    const moved = applyNodePositionOverrides(base, {
      'draft:s1': { x: -2000, y: -1500 }, 'draft:s2': { x: 5000, y: 3000 },
    });
    expect(canvasBounds(moved.nodes)).toEqual({ x: -2000, y: -1500, width: 7256, height: 4608 });

    const edge = moved.edges[0];
    expect(edge).toMatchObject({ midX: 1628, midY: 804 });
    expect(edge.path).toMatch(/^M -1744 -1446 C .* 5000 3054$/);
    // Hit the rendered cubic *between* the old fixed samples. On a long edge
    // those samples can be hundreds of pixels apart.
    const [ax, ay, bx, by, cx, cy, dx, dy] = edge.path.match(/-?[\d.]+/g)!.map(Number);
    const t = 0.341, u = 1 - t;
    const at = (a: number, b: number, c: number, d: number) => u ** 3 * a + 3 * u ** 2 * t * b + 3 * u * t ** 2 * c + t ** 3 * d;
    expect(findNearestSpliceEdge(moved.edges, moved.nodes, at(ax, bx, cx, dx), at(ay, by, cy, dy), 2)).toBe(edge);
    const hit = findNearestSpliceEdge(moved.edges, moved.nodes, edge.midX, edge.midY, 26);
    expect(hit?.id).toBe(edge.id);
    const miss = findNearestSpliceEdge(moved.edges, moved.nodes, 0, 0, 12);
    expect(miss).toBeNull();

    const spliced = spliceDraftStepOnEdge(steps, 's1', 's2', {
      id: 's_mid',
      title: '独立挑刺',
      summary: '',
      leadAssistantId: 'ast-b',
      dependsOnStepIds: [],
    });
    expect(spliced.find((s) => s.id === 's_mid')?.dependsOnStepIds).toEqual(['s1']);
    expect(spliced.find((s) => s.id === 's2')?.dependsOnStepIds).toEqual(['s_mid']);
  });
});

describe('superAgentMissionCanvasLayout scope identity', () => {
  const base = {
    workers: [] as WorkerRunRecord[],
    delegations: [] as DelegationRecord[],
    approvals: [] as ApprovalItem[],
    workflowDrafts: [] as WorkflowDraftRecord[],
    hiddenMissionIds: [] as string[],
    assistantLookup: ASSISTANTS,
  };

  it('keeps live scope ids stable across overview activity reorders', () => {
    const a = makeMission({ id: 'm-a', title: 'Alpha task', createdAt: '2026-12-06T10:00:00Z', status: 'completed' });
    const b = makeMission({
      id: 'm-b', title: 'Beta relay', createdAt: '2026-12-06T11:00:00Z',
      dependsOnMissionIds: ['m-a'], status: 'running',
    });
    const first = collectCanvasScopes({ ...base, missions: [a, b] });
    const reordered = collectCanvasScopes({ ...base, missions: [b, a] });
    expect(reordered.map((s) => s.id)).toEqual(first.map((s) => s.id));
    expect(first.map((s) => s.id)).toEqual(['mission:m-a']);
  });

  it('keeps the scope id when a downstream relay joins instead of swapping identity', () => {
    const a = makeMission({ id: 'm-a', title: 'Alpha task', createdAt: '2026-12-06T10:00:00Z', status: 'completed' });
    const before = collectCanvasScopes({ ...base, missions: [a] });
    expect(before.map((s) => s.id)).toEqual(['mission:m-a']);

    const relay = makeMission({
      id: 'm-relay', title: 'Relay review', createdAt: '2026-12-06T12:00:00Z',
      workflowId: 'wf_relay_m-a', dependsOnMissionIds: ['m-a'], status: 'running',
    });
    const after = collectCanvasScopes({ ...base, missions: [a, relay] });
    expect(after.map((s) => s.id)).toEqual(['mission:m-a']);
    expect(after[0].workflowId).toBe('wf_relay_m-a');
  });

  it('renders draft reject-loop back-arrows below forward edges with scope/verify/review badges', () => {
    const steps: WorkflowDraftStep[] = [
      { id: 'impl', title: '实现', summary: '', leadAssistantId: 'ast-a', dependsOnStepIds: [], allowedPaths: ['src/**'], verifySpec: { checkCommands: ['npx tsc --noEmit'] } },
      { id: 'review', title: '审查', summary: '', leadAssistantId: 'ast-b', dependsOnStepIds: ['impl'], reviewOfStepId: 'impl', onRejectStepId: 'impl', sendBackLimit: 2 },
    ];
    const draft: WorkflowDraftRecord = {
      id: 'draft_wave1', title: 'Wave 1', summary: '', source: 'user', status: 'frozen',
      maxRounds: 4, frozenAt: '2026-12-26T00:00:00Z', planHash: 'plan_x',
      steps, createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z',
    };
    const scopes = collectCanvasScopes({ missions: [], workers: [], delegations: [], approvals: [], workflowDrafts: [draft], hiddenMissionIds: [], assistantLookup: ASSISTANTS });
    expect(scopes).toHaveLength(1);
    const graph = buildMissionCanvasGraph({ scope: scopes[0], assistantLookup: ASSISTANTS });
    const reject = graph.edges.find((e) => e.kind === 'reject_loop');
    expect(reject).toBeDefined();
    expect(reject!.from).toBe('draft:review');
    expect(reject!.to).toBe('draft:impl');
    expect(reject!.sendBackLimit).toBe(2);
    expect(reject!.dashed).toBe(true);
    // Back-arrow dips below both node bottoms, unlike forward right-side curves.
    const forward = graph.edges.find((e) => e.kind === 'dependency')!;
    const implNode = graph.nodes.find((n) => n.stepId === 'impl')!;
    expect(reject!.midY).toBeGreaterThan(implNode.y + implNode.height);
    expect(reject!.path).not.toBe(forward.path);
    const implBadges = graph.nodes.find((n) => n.stepId === 'impl')!.badges ?? [];
    expect(implBadges.map((b) => b.state)).toEqual(['frozen', 'scoped', 'pending']);
    const reviewBadges = graph.nodes.find((n) => n.stepId === 'review')!.badges ?? [];
    expect(reviewBadges.map((b) => b.state)).toContain('review');
    expect(reviewBadges).toContainEqual(expect.objectContaining({ state: 'limit', limit: 2 }));
  });

  it('projects live mission reject edges and scope/verify/round badges, including circuit break', () => {
    const missions: MissionRecord[] = [
      makeMission({ id: 'm-impl', title: '实现', status: 'completed', workflowId: 'wf_1', createdAt: '2026-12-26T10:00:00Z' }),
      makeMission({
        id: 'm-review', title: '审查', status: 'interrupted', workflowId: 'wf_1', dependsOnMissionIds: ['m-impl'],
        reviewOfMissionId: 'm-impl', onRejectMissionId: 'm-impl', sendBackLimit: 2, sendBackCount: 2,
        workflowRound: 3, maxRounds: 4, verifySpec: { checkCommands: ['npm test'], maxRepairRounds: 2 },
        verifyRoundsUsed: 1, lastVerifyEvidence: { command: 'npm test', exitCode: 1, passed: false, round: 1, verifiedAt: '2026-12-26T11:00:00Z' },
        scopeAudit: { passed: false, changedPaths: ['package.json'], violations: [{ path: 'package.json', kind: 'hit_forbidden_path' }] },
      }),
    ];
    const scopes = collectCanvasScopes({ missions, workers: [], delegations: [], approvals: [], workflowDrafts: [], hiddenMissionIds: [], assistantLookup: ASSISTANTS });
    const graph = buildMissionCanvasGraph({ scope: scopes[0], assistantLookup: ASSISTANTS });
    const reject = graph.edges.find((e) => e.kind === 'reject_loop');
    expect(reject).toMatchObject({ sendBackCount: 2, sendBackLimit: 2 });
    const badges = graph.nodes.find((n) => n.id === 'mission:m-review')!.badges;
    expect(badges).toMatchObject([
      { state: 'violation', current: 1 }, { state: 'failed', current: 1, limit: 2 },
      { state: 'review' }, { state: 'blocked' },
    ]);
    const moved = applyNodePositionOverrides(graph, { 'mission:m-review': { x: 0, y: 500 } });
    expect(moved.edges.find((e) => e.kind === 'reject_loop')!.midY).toBeGreaterThan(500);
  });
});
