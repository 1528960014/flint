import { describe, expect, it } from 'vitest';

import type { AnyFlowItem, DialogTurn, FlowToolItem, Session, TodoItem } from '../types/flow-chat';
import {
  deriveSessionTaskProgress,
  hasActiveAgentWaitTool,
  sessionTaskBaseToolName,
  type SessionTaskModeId,
} from './sessionTaskProgress';

function toolItem(
  toolName: string,
  input: unknown,
  overrides: Partial<FlowToolItem> = {},
): FlowToolItem {
  return {
    id: overrides.id ?? `tool-${Math.random().toString(36).slice(2)}`,
    type: 'tool',
    timestamp: 1000,
    status: 'completed',
    toolName,
    toolCall: { id: overrides.id ?? `call-${Math.random().toString(36).slice(2)}`, input },
    ...overrides,
  } as FlowToolItem;
}

function configureGoalInput(milestoneIds: string[], goal = 'Ship the lane') {
  return {
    goal,
    doneMeans: 'all milestones done',
    milestones: milestoneIds.map((id) => ({ id, title: `Milestone ${id}` })),
  };
}

function turn(
  overrides: Partial<DialogTurn> & { items?: AnyFlowItem[]; todos?: TodoItem[] },
): DialogTurn {
  const { items, todos, ...rest } = overrides;
  return {
    id: rest.id ?? `turn-${Math.random().toString(36).slice(2)}`,
    sessionId: 'session-1',
    userMessage: { id: 'u1', content: 'go', timestamp: 1000 },
    modelRounds: items ? [{ id: 'r1', index: 0, items, isStreaming: false, isComplete: true, status: 'completed', startTime: 1000 }] : [],
    status: 'completed',
    startTime: 1000,
    todos,
    ...rest,
  } as DialogTurn;
}

const NOW = 10_000;

function derive(
  mode: SessionTaskModeId,
  turns: DialogTurn[],
  runningBgJobCount = 0,
  nowMs = NOW,
) {
  return deriveSessionTaskProgress({ mode, turns, runningBgJobCount, nowMs });
}

describe('sessionTaskBaseToolName', () => {
  it('strips the mcp__server__ prefix and keeps native names', () => {
    expect(sessionTaskBaseToolName('mcp__flint-kernel__ConfigureAutopilotGoal')).toBe('ConfigureAutopilotGoal');
    expect(sessionTaskBaseToolName('ConfigureAutopilotGoal')).toBe('ConfigureAutopilotGoal');
    expect(sessionTaskBaseToolName('mcp__broken')).toBe('mcp__broken');
  });
});

describe('autopilot milestone projection', () => {
  it('replays ConfigureAutopilotGoal then cross-turn UpdateAutopilotMilestone transitions', () => {
    const turns = [
      turn({
        items: [
          toolItem('ConfigureAutopilotGoal', configureGoalInput(['m1', 'm2', 'm3'])),
        ],
      }),
      turn({
        items: [
          toolItem('UpdateAutopilotMilestone', { id: 'm1', status: 'in_progress' }),
          toolItem('UpdateAutopilotMilestone', { id: 'm1', status: 'done', evidence: 'exit 0' }),
        ],
      }),
    ];
    const progress = derive('autopilot', turns);
    expect(progress.autopilot).not.toBeNull();
    expect(progress.autopilot?.goal).toBe('Ship the lane');
    expect(progress.autopilot?.totalCount).toBe(3);
    expect(progress.autopilot?.doneCount).toBe(1);
    expect(progress.autopilot?.milestones[0]).toMatchObject({ id: 'm1', status: 'done', evidence: 'exit 0' });
    expect(progress.autopilot?.milestones[1]).toMatchObject({ id: 'm2', status: 'pending' });
  });

  it('accepts mcp-prefixed tool names and snake_case inputs', () => {
    const turns = [
      turn({
        items: [
          toolItem('mcp__flint-kernel__ConfigureAutopilotGoal', configureGoalInput(['a', 'b'])),
          toolItem('mcp__flint-kernel__UpdateAutopilotMilestone', { id: 'a', status: 'blocked', note: 'need QR login' }),
        ],
      }),
    ];
    const progress = derive('autopilot', turns);
    expect(progress.autopilot?.milestones[0]).toMatchObject({ id: 'a', status: 'blocked', note: 'need QR login' });
    expect(progress.autopilot?.blocked).toBe(true);
  });

  it('ignores failed configure/update calls so rejected calls never reset state', () => {
    const turns = [
      turn({
        items: [
          toolItem('ConfigureAutopilotGoal', configureGoalInput(['m1', 'm2'])),
          toolItem('UpdateAutopilotMilestone', { id: 'm1', status: 'done' }),
          toolItem('ConfigureAutopilotGoal', configureGoalInput(['x']), { status: 'error', toolResult: { result: 'boom', success: false } }),
          toolItem('UpdateAutopilotMilestone', { id: 'm2', status: 'in_progress' }, { status: 'error', toolResult: { result: 'boom', success: false } }),
        ],
      }),
    ];
    const progress = derive('autopilot', turns);
    expect(progress.autopilot?.totalCount).toBe(2);
    expect(progress.autopilot?.milestones[0].status).toBe('done');
    expect(progress.autopilot?.milestones[1].status).toBe('pending');
  });

  it('a later successful configure call re-binds the full milestone list', () => {
    const turns = [
      turn({ items: [toolItem('ConfigureAutopilotGoal', configureGoalInput(['m1', 'm2', 'm3']))] }),
      turn({ items: [toolItem('ConfigureAutopilotGoal', configureGoalInput(['m4'], 'New goal'))] }),
    ];
    const progress = derive('autopilot', turns);
    expect(progress.autopilot?.goal).toBe('New goal');
    expect(progress.autopilot?.milestones.map((m) => m.id)).toEqual(['m4']);
  });

  it('autopilot dual-track dedup: milestone ledger demotes TodoWrite entirely', () => {
    const todos: TodoItem[] = [
      { id: 't1', content: 'stale step', status: 'in_progress' },
      { id: 't2', content: 'stale other', status: 'pending' },
    ];
    const turns = [
      turn({
        items: [toolItem('ConfigureAutopilotGoal', configureGoalInput(['m1']))],
        todos,
      }),
    ];
    const progress = derive('autopilot', turns);
    expect(progress.autopilot?.totalCount).toBe(1);
    expect(progress.todo).toBeNull();
  });

  it('autopilot without milestones but with a running turn stays visible (no todo fallback)', () => {
    const turns = [
      turn({
        status: 'processing',
        items: [toolItem('ExecCommand', { command: 'ls' }, { status: 'running' })],
      }),
    ];
    const progress = derive('autopilot', turns, 0, 5_000);
    expect(progress.autopilot).toBeNull();
    expect(progress.todo).toBeNull();
    expect(progress.visible).toBe(true);
    expect(progress.heartbeat.turnInProgress).toBe(true);
    expect(progress.heartbeat.elapsedMs).toBe(4_000);
    expect(progress.heartbeat.activeToolName).toBe('ExecCommand');
  });
});

describe('todo projection and terminal-state sweep', () => {
  const todos: TodoItem[] = [
    { id: 't1', content: 'done step', status: 'completed' },
    { id: 't2', content: 'active step', status: 'in_progress' },
    { id: 't3', content: 'queued step', status: 'pending' },
  ];

  it('keeps in_progress spinning while the turn is still processing', () => {
    const progress = derive('standard', [turn({ status: 'processing', todos })]);
    expect(progress.todo?.inProgress).toBe(1);
    expect(progress.todo?.completed).toBe(1);
    expect(progress.todo?.effectiveTotal).toBe(3);
  });

  it('sweeps in_progress items to failed once the turn completes; no fake 0/7 spinners', () => {
    const progress = derive('standard', [turn({ status: 'completed', todos })]);
    expect(progress.todo?.items.find((item) => item.id === 't2')?.status).toBe('failed');
    expect(progress.todo?.inProgress).toBe(0);
  });

  it('cancelled turns mark items cancelled and cancelled items leave the denominator', () => {
    const progress = derive('standard', [turn({ status: 'cancelled', todos })]);
    expect(progress.todo?.items.find((item) => item.id === 't2')?.status).toBe('cancelled');
    expect(progress.todo?.items.find((item) => item.id === 't3')?.status).toBe('cancelled');
    expect(progress.todo?.effectiveTotal).toBe(1);
    expect(progress.todo?.completed).toBe(1);
  });

  it('errored turns mark items failed', () => {
    const progress = derive('standard', [turn({ status: 'error', todos })]);
    expect(progress.todo?.items.find((item) => item.id === 't2')?.status).toBe('failed');
  });

  it('uses the latest non-empty todo snapshot across turns', () => {
    const older: TodoItem[] = [{ id: 'old', content: 'old', status: 'in_progress' }];
    const newer: TodoItem[] = [{ id: 'new', content: 'new', status: 'pending' }];
    const progress = derive('standard', [
      turn({ todos: older }),
      turn({ todos: [] }),
      turn({ todos: newer }),
    ]);
    expect(progress.todo?.items.map((item) => item.id)).toEqual(['new']);
  });
});

describe('plan mode stages', () => {
  it('moves research → weighing → persisted and records the saved plan path', () => {
    const research = derive('plan', [turn({ items: [
      toolItem('Read', { file_path: 'a.ts' }),
      toolItem('Grep', { pattern: 'x' }),
    ] })]);
    expect(research.plan?.stage).toBe('research');
    expect(research.plan?.researchedFileCount).toBe(1);
    expect(research.plan?.searchQueryCount).toBe(1);

    const weighing = derive('plan', [turn({ items: [toolItem('AskUserQuestion', {})] })]);
    expect(weighing.plan?.stage).toBe('weighing');
    expect(weighing.plan?.questionCount).toBe(1);

    const persisted = derive('plan', [turn({ items: [
      toolItem('Read', { file_path: 'a.ts' }),
      toolItem('SavePlan', { slug: 'dock-plan', title: 'Dock plan', goal: 'g', steps: ['s1'] }),
    ] })]);
    expect(persisted.plan?.stage).toBe('persisted');
    expect(persisted.plan?.savedPlanPath).toBe('.flint/plans/dock-plan.md');
    expect(persisted.plan?.savedPlanTitle).toBe('Dock plan');
  });

  it('a failed SavePlan does not count as persisted', () => {
    const progress = derive('plan', [turn({ items: [
      toolItem('SavePlan', { slug: 'x', title: 't', goal: 'g', steps: ['s'] }, { status: 'error', toolResult: { result: 'bad', success: false } }),
    ] })]);
    expect(progress.plan?.stage).not.toBe('persisted');
  });
});

describe('review mode counters', () => {
  it('counts unique inspected files, search calls and severity findings with verdict', () => {
    const turns = [
      turn({ items: [
        toolItem('Read', { file_path: 'a.ts' }),
        toolItem('Read', { file_path: 'a.ts' }),
        toolItem('Read', { file_path: 'b.ts' }),
        toolItem('Grep', { pattern: 'x' }),
        toolItem('GitInspect', { subcommand: 'diff' }),
      ] }),
      turn({ items: [
        toolItem('submit_code_review', {}, {
          toolResult: {
            success: true,
            result: JSON.stringify({
              summary: 'ok',
              issues: [{ severity: 'critical' }, { severity: 'high' }, { severity: 'medium' }, { severity: 'low' }],
            }),
          },
        }),
      ] }),
    ];
    const progress = derive('review', turns);
    expect(progress.review?.inspectedFileCount).toBe(2);
    expect(progress.review?.searchCallCount).toBe(2);
    expect(progress.review?.findings).toEqual({ p0: 1, p1: 1, p2: 1 });
    expect(progress.review?.verdict).toBe('blocked');

    const clean = derive('review', [turn({ items: [
      toolItem('submit_code_review', {}, {
        toolResult: { success: true, result: { summary: 'ok', issues: [{ severity: 'info' }] } },
      }),
    ] })]);
    expect(clean.review?.verdict).toBe('pass');
  });

  it('tracks SaveReviewVerdict findings, verdict, and saved report path', () => {
    const progress = derive('review', [turn({ items: [
      toolItem('SaveReviewVerdict', { slug: 'api-audit', verdict: 'blocked' }, {
        toolResult: {
          success: true,
          result: {
            slug: 'api-audit',
            path: '.flint/reviews/api-audit.md',
            verdict: 'blocked',
            p0: 1,
            p1: 2,
            p2: 0,
          },
        },
      }),
    ] })]);
    expect(progress.review?.findings).toEqual({ p0: 1, p1: 2, p2: 0 });
    expect(progress.review?.verdict).toBe('blocked');
    expect(progress.review?.savedReportPath).toBe('.flint/reviews/api-audit.md');
  });
});

describe('research mode counters', () => {
  it('counts sources, subagents, completed child-result waits, and ResearchNotebook progress', () => {
    const progress = derive('research', [turn({ items: [
      toolItem('WebSearch', { query: 'flint' }),
      toolItem('WebFetch', { url: 'https://example.com' }),
      toolItem('AgentSpawn', {}),
      toolItem('AgentWait', {}, { status: 'completed', toolResult: { result: 'ok', success: true } }),
      toolItem('AgentWait', {}, { status: 'error', toolResult: { result: 'x', success: false } }),
    ] })]);
    expect(progress.research).toEqual({
      sourceCount: 2,
      subagentCount: 1,
      evidenceCardCount: 1,
      draftRound: 0,
      counterChecked: false,
      savedReportPath: undefined,
    });

    const deep = derive('research', [turn({ items: [
      toolItem('ReadPdf', { source: 'paper.pdf' }),
      toolItem('InspectImage', { source: 'chart.png' }),
      toolItem('ResearchNotebook', { action: 'add_evidence', cards: [{}, {}, {}] }, {
        toolResult: { success: true, result: { total: 3 } },
      }),
      toolItem('ResearchNotebook', { action: 'fold_draft' }, {
        toolResult: { success: true, result: { iteration: 2, counterChecked: true } },
      }),
      toolItem('ResearchNotebook', { action: 'export_report', filename: 'bench' }, {
        toolResult: { success: true, result: { reportPath: '.flint/reports/bench.md', counterChecked: true } },
      }),
    ] })]);
    expect(deep.research).toEqual({
      sourceCount: 2,
      subagentCount: 0,
      evidenceCardCount: 3,
      draftRound: 2,
      counterChecked: true,
      savedReportPath: '.flint/reports/bench.md',
    });
  });

  it('replays Autopilot milestones imported via planPath from toolResult', () => {
    const progress = derive('autopilot', [turn({ items: [
      toolItem('ConfigureAutopilotGoal', { planPath: '.flint/plans/auth.md' }, {
        toolResult: {
          success: true,
          result: {
            goal: 'Migrate auth',
            planPath: '.flint/plans/auth.md',
            verificationMode: 'command',
            milestones: [
              { id: 'm1', title: 'Step 1', status: 'pending' },
              { id: 'm2', title: 'Step 2', status: 'pending' },
            ],
          },
        },
      }),
    ] })]);
    expect(progress.autopilot?.goal).toBe('Migrate auth');
    expect(progress.autopilot?.planPath).toBe('.flint/plans/auth.md');
    expect(progress.autopilot?.verificationMode).toBe('command');
    expect(progress.autopilot?.totalCount).toBe(2);
  });
});

describe('standard/freehand pulse and visibility', () => {
  it('standard hides for short Q&A turns and shows a pulse from 3 tool steps', () => {
    const quiet = derive('standard', [turn({ status: 'processing', items: [toolItem('Read', { file_path: 'a.ts' })] })]);
    expect(quiet.visible).toBe(false);

    const busy = derive('standard', [turn({ status: 'processing', items: [
      toolItem('Read', { file_path: 'a.ts' }),
      toolItem('Grep', { pattern: 'x' }),
      toolItem('Read', { file_path: 'b.ts' }),
    ] })], 0, 9_000);
    expect(busy.visible).toBe(true);
    expect(busy.pulse.active).toBe(true);
    expect(busy.pulse.stepCount).toBe(3);
  });

  it('freehand hides by default and pulses only for 5+ steps or running bg jobs', () => {
    const idle = derive('freehand', [turn({ status: 'processing', items: [toolItem('Read', { file_path: 'a.ts' })] })]);
    expect(idle.visible).toBe(false);

    const longChain = derive('freehand', [turn({ status: 'processing', items: [
      toolItem('Read', { file_path: 'a.ts' }),
      toolItem('Read', { file_path: 'b.ts' }),
      toolItem('Read', { file_path: 'c.ts' }),
      toolItem('Read', { file_path: 'd.ts' }),
      toolItem('Read', { file_path: 'e.ts' }),
    ] })]);
    expect(longChain.visible).toBe(true);
    expect(longChain.pulse.active).toBe(true);

    const bgJobPulse = derive('freehand', [turn({ status: 'processing', items: [toolItem('Read', { file_path: 'a.ts' })] })], 1);
    expect(bgJobPulse.visible).toBe(true);
    expect(bgJobPulse.heartbeat.runningBgJobCount).toBe(1);
  });

  it('freehand with a todo-free finished turn renders nothing', () => {
    const progress = derive('freehand', [turn({ items: [toolItem('Read', { file_path: 'a.ts' })] })]);
    expect(progress.visible).toBe(false);
  });
});

describe('CallDeferredTool unwrapping and AgentWait progress', () => {
  function subagentSession(id: string, status: DialogTurn['status']): Session {
    return {
      sessionId: id,
      sessionKind: 'subagent',
      parentSessionId: 'session-1',
      status: status === 'error' ? 'error' : 'active',
      config: {},
      createdAt: 1000,
      lastActiveAt: 1000,
      error: null,
      dialogTurns: [{
        id: `t-${id}`,
        sessionId: id,
        userMessage: { id: `u-${id}`, content: 'go', timestamp: 1000 },
        modelRounds: [],
        status,
        startTime: 1000,
      } as DialogTurn],
    } as Session;
  }

  it('unwraps CallDeferredTool for running activeToolName and research counters', () => {
    const progress = derive('research', [turn({
      status: 'processing',
      items: [
        toolItem('CallDeferredTool', {
          tool_name: 'WebSearch',
          args: { query: 'flint research' },
        }),
        toolItem('mcp__flint-kernel__CallDeferredTool', {
          tool_name: 'AgentSpawn',
          args: { agent: 'Scout', prompt: 'check' },
        }),
        toolItem('CallDeferredTool', {
          tool_name: 'ResearchNotebook',
          args: { action: 'add_evidence', cards: [{}, {}] },
        }, {
          toolResult: { success: true, result: { total: 2 } },
        }),
        toolItem('CallDeferredTool', {
          tool_name: 'AgentWait',
          args: { task_ids: ['bg-1', 'bg-2'] },
        }, {
          status: 'running',
        }),
      ],
    })]);

    expect(progress.heartbeat.activeToolName).toBe('AgentWait');
    expect(progress.research).toEqual({
      sourceCount: 1,
      subagentCount: 1,
      evidenceCardCount: 2,
      draftRound: 0,
      counterChecked: false,
      savedReportPath: undefined,
    });
  });

  it('never exposes raw CallDeferredTool when tool_name is not yet available, and reads partialParams', () => {
    const streamingUnknown = derive('standard', [turn({
      status: 'processing',
      items: [
        toolItem('CallDeferredTool', {}, { status: 'streaming' }),
      ],
    })]);
    expect(streamingUnknown.heartbeat.activeToolName).toBeUndefined();

    const streamingKnown = derive('standard', [turn({
      status: 'processing',
      items: [
        toolItem('CallDeferredTool', {}, {
          status: 'streaming',
          partialParams: { tool_name: 'AgentWait', args: { task_ids: ['bg-1', 'bg-2'] } },
        }),
      ],
    })]);
    expect(streamingKnown.heartbeat.activeToolName).toBe('AgentWait');
    expect(hasActiveAgentWaitTool([turn({
      status: 'processing',
      items: [
        toolItem('CallDeferredTool', { tool_name: 'AgentWait', args: { task_ids: ['bg-1'] } }, { status: 'running' }),
      ],
    })])).toBe(true);
  });

  it('computes AgentWait completed/total counts from linked child sessions and result receipts', () => {
    const spawns = [1, 2, 3, 4, 5].map((i) => toolItem('AgentSpawn', { agent: 'Scout' }, {
      id: `spawn-${i}`,
      subagentSessionId: `child-${i}`,
      toolResult: { success: true, result: { bg_task_id: `bg-${i}`, status: 'running' } },
    }));
    const sessions = new Map<string, Session>([
      ['child-1', subagentSession('child-1', 'completed')],
      ['child-2', subagentSession('child-2', 'cancelled')],
      ['child-3', subagentSession('child-3', 'error')],
      ['child-4', subagentSession('child-4', 'processing')],
      ['child-5', subagentSession('child-5', 'processing')],
    ]);

    const turns = [turn({
      status: 'processing',
      items: [
        ...spawns,
        toolItem('CallDeferredTool', {
          tool_name: 'AgentWait',
          args: { task_ids: ['bg-1', 'bg-2', 'bg-3', 'bg-4', 'bg-5'] },
        }, {
          status: 'running',
        }),
      ],
    })];

    const progress = deriveSessionTaskProgress({
      mode: 'research',
      turns,
      runningBgJobCount: 0,
      nowMs: NOW,
      sessions,
      parentSessionId: 'session-1',
    });

    expect(progress.heartbeat.activeToolName).toBe('AgentWait');
    expect(progress.heartbeat.agentWait).toEqual({ completedCount: 3, totalCount: 5 });

    const fromPartialReceipt = derive('research', [turn({
      status: 'processing',
      items: [
        toolItem('AgentWait', { task_ids: ['bg-a', 'bg-b', 'bg-c'] }, {
          status: 'running',
          toolResult: {
            success: true,
            result: { results: [{ bg_task_id: 'bg-a' }], pending_bg_task_ids: ['bg-b', 'bg-c'] },
          },
        }),
      ],
    })]);
    expect(fromPartialReceipt.heartbeat.agentWait).toEqual({ completedCount: 1, totalCount: 3 });
  });
});
