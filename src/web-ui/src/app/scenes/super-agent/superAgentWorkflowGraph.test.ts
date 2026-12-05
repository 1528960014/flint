import { describe, expect, it } from 'vitest';
import { buildWorkflowGraph } from './superAgentWorkflowGraph';
import type { AssistantViewItem } from './superAgentViewModel';
import type { SuperAgentOverview } from '@/core/super-agent';

const sampleAssistants: AssistantViewItem[] = [
  {
    id: 'alpha',
    name: 'Alpha',
    disambig: '',
    displayLabel: 'Alpha',
    engine: 'acp:antigravity',
    engineLabel: 'Antigravity',
    color: '#2563eb',
    specialty: 'Frontend',
    status: 'running',
    activeCount: 1,
    pendingApprovalCount: 1,
    currentTask: 'Ship UI',
  },
  {
    id: 'beta',
    name: 'Beta',
    disambig: '',
    displayLabel: 'Beta',
    engine: 'Standard',
    engineLabel: 'Standard',
    color: '#059669',
    specialty: 'QA',
    status: 'idle',
    activeCount: 0,
    pendingApprovalCount: 0,
    currentTask: '',
  },
];

describe('buildWorkflowGraph', () => {
  it('renders live assistant topology when there are no missions yet', () => {
    const graph = buildWorkflowGraph({
      chiefDisplayName: 'Super Agent',
      chiefEngineBadge: 'Antigravity',
      overview: null,
      assistants: sampleAssistants,
      assistantLookup: sampleAssistants,
    });

    expect(graph.nodes.map((n) => n.id)).toEqual([
      'chief:root',
      'assistant:alpha',
      'assistant:beta',
    ]);
    expect(graph.edges).toHaveLength(2);
    expect(graph.edges[0].from).toBe('chief:root');
    expect(graph.edges[0].to).toBe('assistant:alpha');
  });

  it('lays out multi-layer worker dependencies and attaches approval gates downstream', () => {
    const overview = {
      missions: [
        {
          id: 'm1',
          leadAssistantId: 'alpha',
          delegatedByChief: true,
          kind: 'squad',
          status: 'running',
          title: 'Ship Global Deck',
          summary: 'Build DAG + Preview',
          retryCount: 0,
          maxRetries: 2,
          createdAt: '',
          updatedAt: '2026-12-05T10:00:00Z',
        },
      ],
      delegations: [],
      workers: [
        {
          id: 'w1',
          missionId: 'm1',
          leadAssistantId: 'alpha',
          templateId: 'coder',
          roleName: 'coder',
          title: 'Implement core',
          engine: 'acp:antigravity',
          layer: 0,
          status: 'completed',
          usesWorktree: true,
          dependsOn: [],
          retryRound: 0,
          mandate: { goal: 'g1', allowedPaths: [], forbiddenPaths: [], doneMeans: 'd1', isolateWorktree: true, readonly: false },
          startedAt: '',
          updatedAt: '',
        },
        {
          id: 'w2',
          missionId: 'm1',
          leadAssistantId: 'alpha',
          templateId: 'verifier',
          roleName: 'qa-verifier',
          title: 'Run tests',
          engine: 'acp:claude-code',
          layer: 1,
          status: 'running',
          usesWorktree: true,
          dependsOn: ['w1'],
          retryRound: 0,
          mandate: { goal: 'g2', allowedPaths: [], forbiddenPaths: [], doneMeans: 'd2', isolateWorktree: true, readonly: false },
          startedAt: '',
          updatedAt: '',
        },
      ],
      pendingApprovals: [
        {
          id: 'a1',
          missionId: 'm1',
          workerId: 'w2',
          leadAssistantId: 'alpha',
          kind: 'merge_worktree',
          title: 'Merge branch',
          summary: 'Ready',
          status: 'pending',
          options: [],
          createdAt: '',
        },
      ],
    } as unknown as SuperAgentOverview;

    const graph = buildWorkflowGraph({
      chiefDisplayName: 'Super Agent',
      chiefEngineBadge: 'Antigravity',
      overview,
      assistants: sampleAssistants,
      assistantLookup: sampleAssistants,
    });

    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(nodeById.get('mission:m1')?.column).toBe(1);
    expect(nodeById.get('worker:w1')?.column).toBe(2);
    expect(nodeById.get('worker:w2')?.column).toBe(3);
    expect(nodeById.get('approval:a1')?.column).toBe(4);

    expect(graph.edges.some((e) => e.from === 'worker:w1' && e.to === 'worker:w2')).toBe(true);
    expect(graph.edges.some((e) => e.from === 'worker:w2' && e.to === 'approval:a1')).toBe(true);
  });

  it('chains cross-assistant missions across columns when dependsOnMissionIds is set', () => {
    const overview = {
      missions: [
        {
          id: 'm-upstream',
          leadAssistantId: 'alpha',
          delegatedByChief: true,
          workflowId: 'm-upstream',
          kind: 'solo',
          status: 'running',
          title: 'Build feature',
          summary: 'Step 1',
          retryCount: 0,
          maxRetries: 2,
          createdAt: '',
          updatedAt: '2026-12-05T10:00:00Z',
        },
        {
          id: 'm-downstream',
          leadAssistantId: 'beta',
          delegatedByChief: true,
          workflowId: 'm-upstream',
          dependsOnMissionIds: ['m-upstream'],
          kind: 'solo',
          status: 'planned',
          title: 'Verify & preview',
          summary: 'Step 2',
          retryCount: 0,
          maxRetries: 2,
          createdAt: '',
          updatedAt: '2026-12-05T10:00:05Z',
        },
      ],
      delegations: [
        {
          delegationId: 'd-down',
          missionId: 'm-downstream',
          targetAssistantId: 'beta',
          status: 'queued',
          title: 'Verify & preview',
          summary: 'Step 2',
          createdAt: '',
          updatedAt: '',
        },
      ],
      workers: [],
      pendingApprovals: [],
    } as unknown as SuperAgentOverview;

    const graph = buildWorkflowGraph({
      chiefDisplayName: 'Super Agent',
      chiefEngineBadge: 'Antigravity',
      overview,
      assistants: sampleAssistants,
      assistantLookup: sampleAssistants,
    });

    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(nodeById.get('mission:m-upstream')?.column).toBe(1);
    expect(nodeById.get('mission:m-downstream')?.column).toBe(2);
    expect(nodeById.get('mission:m-downstream')?.badge).toContain('待接力');
    expect(
      graph.edges.some((e) => e.from === 'mission:m-upstream' && e.to === 'mission:m-downstream'),
    ).toBe(true);
  });
});
