// @vitest-environment jsdom

import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';

import type { BackgroundWorkerRow, FlintBackgroundWorker } from '@/core/orchestration/types';
import type { SuperAgentOverview } from '@/core/super-agent/types';
import type { FlowToolItem, ToolCardConfig } from '../types/flow-chat';
import {
  isOrchestrationWorkerToolName,
  matchOrchestrationWorkerTool,
  unwrapOrchestrationToolPayload,
} from './orchestrationWorkerTool';
import { OrchestrationWorkerToolCard } from './OrchestrationWorkerToolCard';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const storeState = vi.hoisted(() => ({
  workers: [] as FlintBackgroundWorker[],
  overview: null as SuperAgentOverview | null,
  assistantWorkspaces: [] as Array<{
    id: string;
    name: string;
    rootPath: string;
    workspaceKind: string;
    assistantId?: string;
    identity?: { name?: string; avatar?: string; emoji?: string };
  }>,
  loadWorkers: vi.fn(async () => {}),
  ensureSubscribed: vi.fn(() => () => {}),
  openBackgroundWorkerSession: vi.fn(async () => {}),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.name ? `${key}:${params.name}` : key,
    currentLanguage: 'zh-CN',
  }),
}));

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useOptionalWorkspaceContext: () => ({
    allAssistantWorkspacesList: storeState.assistantWorkspaces,
  }),
}));

vi.mock('@/app/components/AssistantAvatar', () => ({
  AssistantAvatar: ({
    presetId,
    emoji,
    name,
    status,
  }: {
    presetId?: string | null;
    emoji?: string | null;
    name?: string | null;
    status?: string;
  }) => (
    <span
      data-testid="mock-assistant-avatar"
      data-preset={presetId ?? ''}
      data-emoji={emoji ?? ''}
      data-name={name ?? ''}
      data-status={status ?? ''}
    />
  ),
}));

vi.mock('@/app/scenes/agents/components/SubagentCharacterTile', () => ({
  SubagentCharacterTile: ({ state, animate }: { state: string; animate?: boolean }) => (
    <span data-testid="mock-character-tile" data-character-state={state} data-animate={String(Boolean(animate))} />
  ),
}));

vi.mock('@/core/orchestration/useOrchestrationStore', () => ({
  useOrchestrationStore: (selector: (state: {
    workers: FlintBackgroundWorker[];
    loadWorkers: () => Promise<void>;
  }) => unknown) =>
    selector({
      workers: storeState.workers,
      loadWorkers: storeState.loadWorkers,
    }),
  projectBackgroundWorkers: (
    liveWorkers: readonly FlintBackgroundWorker[],
    workers: readonly NonNullable<SuperAgentOverview['workers']> = [],
    delegations: readonly NonNullable<SuperAgentOverview['delegations']> = [],
  ): BackgroundWorkerRow[] => {
    const rows = new Map<string, BackgroundWorkerRow>();
    const liveById = new Map(liveWorkers.map((w) => [w.id, w]));
    for (const live of liveWorkers) {
      rows.set(live.id, { ...live, canSteer: false, canStop: false });
    }
    for (const worker of workers) {
      const live = liveById.get(worker.id);
      rows.set(worker.id, {
        ...live,
        id: worker.id,
        title: worker.title,
        status: live?.status ?? (worker.status === 'running' ? 'working' : worker.status),
        engine: worker.engine || live?.engine,
        branch: worker.branch ?? live?.branch,
        lastReport: worker.handoff?.summary ?? live?.lastReport,
        startedAt: worker.startedAt,
        updatedAt: worker.updatedAt,
        canSteer: false,
        canStop: false,
      });
    }
    for (const delegation of delegations) {
      const live = liveById.get(delegation.delegationId);
      rows.set(delegation.delegationId, {
        ...live,
        id: delegation.delegationId,
        title: delegation.title,
        status: live?.status ?? (delegation.status === 'running' ? 'working' : delegation.status),
        sessionId: delegation.sessionId ?? live?.sessionId,
        workspaceId: delegation.targetWorkspaceId ?? live?.workspaceId,
        engine: delegation.engine ?? live?.engine,
        lastReport: delegation.lastReport ?? live?.lastReport ?? delegation.summary,
        startedAt: delegation.createdAt,
        updatedAt: delegation.updatedAt,
        canSteer: false,
        canStop: false,
      });
    }
    return [...rows.values()];
  },
}));

vi.mock('@/core/super-agent/useSuperAgentStore', () => ({
  useSuperAgentStore: (selector: (state: {
    overview: SuperAgentOverview | null;
    ensureSubscribed: () => () => void;
  }) => unknown) =>
    selector({
      overview: storeState.overview,
      ensureSubscribed: storeState.ensureSubscribed,
    }),
}));

vi.mock('@/flow_chat/services/openBackgroundWorkerSession', () => ({
  openBackgroundWorkerSession: storeState.openBackgroundWorkerSession,
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

const baseConfig: ToolCardConfig = {
  toolName: 'mcp__flint-orchestration__super_agent_dispatch',
  displayName: 'super_agent_dispatch',
  icon: 'BOT',
  requiresConfirmation: false,
  resultDisplayType: 'summary',
  description: 'Flint background worker',
  displayMode: 'compact',
};

function makeToolItem(overrides: Partial<FlowToolItem> = {}): FlowToolItem {
  return {
    id: 'tool-orch-1',
    type: 'tool',
    toolName: 'mcp__flint-orchestration__super_agent_dispatch',
    status: 'completed',
    timestamp: Date.now(),
    toolCall: {
      id: 'call-orch-1',
      input: {},
    },
    ...overrides,
  };
}

describe('orchestrationWorkerTool matcher', () => {
  it('recognizes native MCP, ACP, colon, and bare orchestration worker tool names', () => {
    expect(matchOrchestrationWorkerTool('mcp__flint-orchestration__super_agent_dispatch')).toBe('super_agent_dispatch');
    expect(matchOrchestrationWorkerTool('mcp_flint-orchestration_super_agent_dispatch')).toBe('super_agent_dispatch');
    expect(matchOrchestrationWorkerTool('flint-orchestration:super_agent_reinforce')).toBe('super_agent_reinforce');
    expect(matchOrchestrationWorkerTool('mcp__flint-orchestration__worker_start')).toBe('worker_start');
    expect(matchOrchestrationWorkerTool('worker_start')).toBe('worker_start');
    expect(isOrchestrationWorkerToolName('mcp__flint-orchestration__super_agent_overview')).toBe(false);
    expect(isOrchestrationWorkerToolName('mcp__flint-orchestration__worker_read')).toBe(false);
    expect(isOrchestrationWorkerToolName('mcp__example__search')).toBe(false);
  });

  it('unwraps MCP CallToolResult content text blocks into JSON payloads', () => {
    const unwrapped = unwrapOrchestrationToolPayload({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            mission: { id: 'msn_1', title: 'Audit' },
            workers: [{ id: 'wrk_1', templateId: 'researcher', status: 'queued' }],
          }),
        },
      ],
    });
    expect(unwrapped?.workers).toHaveLength(1);
  });
});

describe('OrchestrationWorkerToolCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    storeState.workers = [];
    storeState.overview = null;
    storeState.assistantWorkspaces = [];
    storeState.loadWorkers.mockClear();
    storeState.ensureSubscribed.mockClear();
    storeState.openBackgroundWorkerSession.mockClear();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('renders a Squad deal strip per L0 worker synced with live store state and opens the worker session on click', () => {
    storeState.workers = [
      {
        id: 'wrk_coder_1',
        title: 'Refactor auth · Code Implementation',
        status: 'working',
        sessionId: 'sess-coder-1',
        workspaceId: 'ws-repo',
        engine: 'acp:antigravity',
        branch: 'flint/coder-1',
        startedAt: '2026-12-05T10:00:00.000Z',
        updatedAt: '2026-12-05T10:00:12.000Z',
      },
      {
        id: 'wrk_ver_2',
        title: 'Refactor auth · Independent Verification',
        status: 'completed',
        sessionId: 'sess-ver-2',
        workspaceId: 'ws-repo',
        engine: 'acp:claude-code',
        lastReport: 'All 42 tests passed',
        startedAt: '2026-12-05T10:00:00.000Z',
        updatedAt: '2026-12-05T10:00:25.000Z',
      },
    ];

    const item = makeToolItem({
      toolCall: {
        id: 'call-squad',
        input: {
          callerTier: 'assistant',
          leadAssistantId: 'hakimi',
          title: 'Refactor auth',
          templateIds: ['coder', 'verifier'],
        },
      },
      toolResult: {
        success: true,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                mission: { id: 'msn_1', title: 'Refactor auth' },
                workers: [
                  { id: 'wrk_coder_1', templateId: 'coder', title: 'Refactor auth · Code Implementation', status: 'queued' },
                  { id: 'wrk_ver_2', templateId: 'verifier', title: 'Refactor auth · Independent Verification', status: 'queued' },
                ],
                delegation: null,
              }),
            },
          ],
        },
      },
    });

    act(() => {
      root.render(<OrchestrationWorkerToolCard toolItem={item} config={baseConfig} />);
    });

    const strips = container.querySelectorAll('[data-openbitfun-component="subagent-element-deal-strip"][data-openbitfun-part="root"]');
    expect(strips).toHaveLength(2);
    expect(strips[0].getAttribute('data-mode')).toBe('dealing');
    expect(strips[0].getAttribute('data-state')).toBe('running');
    expect(strips[1].getAttribute('data-mode')).toBe('settled');
    expect(strips[1].getAttribute('data-state')).toBe('completed');
    expect(container.textContent).toContain('25s');

    const openButtons = container.querySelectorAll<HTMLButtonElement>('[data-testid="subagent-deal-strip-open"]');
    expect(openButtons).toHaveLength(2);

    act(() => {
      openButtons[0].click();
    });
    expect(storeState.openBackgroundWorkerSession).toHaveBeenCalledWith('sess-coder-1', 'ws-repo');
  });

  it('renders worker_start with live status and settles when completed', () => {
    storeState.workers = [
      {
        id: 'worker_99',
        title: 'Run cargo check',
        status: 'working',
        sessionId: 'sess-worker-99',
        workspaceId: 'ws-flint',
        engine: 'acp:codex',
        branch: 'feat/check',
        startedAt: '2026-12-05T10:00:00.000Z',
        updatedAt: '2026-12-05T10:00:05.000Z',
      },
    ];

    const item = makeToolItem({
      toolName: 'mcp_flint-orchestration_worker_start',
      toolCall: {
        id: 'call-ws-1',
        input: {
          title: 'Run cargo check',
          prompt: 'Verify rust compilation',
          isolate: true,
        },
      },
      toolResult: {
        success: true,
        result: {
          id: 'worker_99',
          title: 'Run cargo check',
          status: 'starting',
        },
      },
    });

    act(() => {
      root.render(<OrchestrationWorkerToolCard toolItem={item} config={baseConfig} />);
    });

    const strip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"][data-openbitfun-part="root"]');
    expect(strip?.getAttribute('data-mode')).toBe('dealing');
    expect(strip?.getAttribute('data-state')).toBe('running');
    expect(container.textContent).toContain('Run cargo check');
    expect(container.textContent).toContain('codex');
  });

  it('renders failed dispatch errors clearly in failed state', () => {
    const item = makeToolItem({
      status: 'error',
      toolCall: {
        id: 'call-err',
        input: {
          callerTier: 'assistant',
          leadAssistantId: 'hakimi',
          title: 'Edit repo',
          templateIds: ['coder'],
        },
      },
      toolResult: {
        success: false,
        error: 'Git repository is required for worktree worker',
        result: null,
      },
    });

    act(() => {
      root.render(<OrchestrationWorkerToolCard toolItem={item} config={baseConfig} />);
    });

    const strip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"][data-openbitfun-part="root"]');
    expect(strip?.getAttribute('data-state')).toBe('failed');
    expect(strip?.getAttribute('data-mode')).toBe('settled');
  });

  it('renders Scheme A delegation capsule with real assistant name, avatar, title, and integrated drawer', () => {
    storeState.assistantWorkspaces = [
      {
        id: 'local_4c298fb450da6118861732c5485ac0ad',
        name: '哈基米',
        rootPath: '/tmp/flint/personal_assistant/workspace-demo0001',
        workspaceKind: 'assistant',
        assistantId: 'demo0001',
        identity: {
          name: '哈基米',
          avatar: 'flint-char:v1:tufts:18',
          emoji: '🐾',
        },
      },
    ];
    storeState.overview = {
      chiefConfig: {} as SuperAgentOverview['chiefConfig'],
      profiles: [
        {
          assistantId: 'demo0001',
          displayName: '哈基米',
          engine: 'acp:antigravity',
          specialties: [],
          preferredWorkerEngines: [],
          totalCompleted: 1,
          totalFailed: 0,
          totalRejected: 0,
          recentPitfalls: [],
          notes: '',
          updatedAt: '2026-12-06T05:03:51.000Z',
        },
      ],
      templates: [],
      missions: [
        {
          id: 'msn_spark_1',
          leadAssistantId: 'demo0001',
          delegatedByChief: true,
          title: '简化 Spark 主页卡片：仅保留图标与名字',
          summary: '移除描述与版本号，只留图标与名字',
          kind: 'solo',
          status: 'completed',
          retryCount: 0,
          maxRetries: 2,
          artifacts: [
            {
              id: 'art_1',
              kind: 'code',
              title: 'MiniAppInstalledCard.tsx',
              path: 'src/web-ui/src/app/scenes/sparks/components/MiniAppInstalledCard.tsx',
              createdAt: '2026-12-06T05:05:00.000Z',
            },
          ],
          createdAt: '2026-12-06T05:03:51.000Z',
          updatedAt: '2026-12-06T05:05:19.000Z',
        },
      ],
      workers: [],
      delegations: [
        {
          delegationId: 'dlg_hakimi_1',
          missionId: 'msn_spark_1',
          targetAssistantId: 'demo0001',
          targetWorkspaceId: 'local_4c298fb450da6118861732c5485ac0ad',
          sessionId: 'sess-hakimi-1',
          engine: 'acp:antigravity',
          title: '简化 Spark 主页卡片：仅保留图标与名字',
          summary: '移除描述与版本号，只留图标与名字',
          status: 'completed',
          lastReport: '已完成极简改造，38/38 单测通过',
          createdAt: '2026-12-06T05:03:51.000Z',
          updatedAt: '2026-12-06T05:05:19.000Z',
        },
      ],
      pendingApprovals: [],
      activeAlerts: [],
      activeThreads: [],
    };

    const item = makeToolItem({
      toolCall: {
        id: 'call-dlg-1',
        input: {
          callerTier: 'chief',
          leadAssistantId: 'demo0001',
          title: '简化 Spark 主页卡片：仅保留图标与名字',
          summary: '移除描述与版本号，只留图标与名字',
          doneMeans: '相关 vitest 单测与 tsc --noEmit 全部通过',
        },
      },
      toolResult: {
        success: true,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                mission: { id: 'msn_spark_1', title: '简化 Spark 主页卡片：仅保留图标与名字' },
                delegation: {
                  delegationId: 'dlg_hakimi_1',
                  missionId: 'msn_spark_1',
                  targetAssistantId: 'demo0001',
                  targetWorkspaceId: 'local_4c298fb450da6118861732c5485ac0ad',
                  status: 'starting',
                },
              }),
            },
          ],
        },
      },
    });

    act(() => {
      root.render(<OrchestrationWorkerToolCard toolItem={item} config={baseConfig} />);
    });

    const capsule = container.querySelector('[data-delegation-capsule="true"][data-openbitfun-part="root"]');
    expect(capsule).not.toBeNull();
    expect(capsule?.getAttribute('data-state')).toBe('completed');
    // Must use real AssistantAvatar, never the goblin SubagentCharacterTile
    expect(container.querySelector('[data-testid="mock-character-tile"]')).toBeNull();
    const avatar = container.querySelector('[data-testid="mock-assistant-avatar"]');
    expect(avatar?.getAttribute('data-preset')).toBe('flint-char:v1:tufts:18');
    expect(avatar?.getAttribute('data-name')).toBe('哈基米');
    // Must show real assistant name & task title, never leak raw numeric ID
    expect(container.textContent).toContain('哈基米');
    expect(container.textContent).toContain('简化 Spark 主页卡片：仅保留图标与名字');
    expect(container.textContent).not.toContain('demo0001');
    expect(container.textContent).toContain('1m 28s');

    // Quick jump button opens target assistant session
    const jumpBtn = container.querySelector<HTMLButtonElement>('[data-testid="delegation-capsule-open"]');
    expect(jumpBtn).not.toBeNull();
    act(() => {
      jumpBtn?.click();
    });
    expect(storeState.openBackgroundWorkerSession).toHaveBeenCalledWith(
      'sess-hakimi-1',
      'local_4c298fb450da6118861732c5485ac0ad',
    );

    // Clicking summary opens integrated drawer with structured progress, goal, doneMeans, engine, artifacts
    const summaryBtn = container.querySelector<HTMLButtonElement>('[data-openbitfun-part="summary"]');
    act(() => {
      summaryBtn?.click();
    });
    const drawer = container.querySelector('[data-openbitfun-part="details"]');
    expect(drawer).not.toBeNull();
    expect(drawer?.textContent).toContain('已完成极简改造，38/38 单测通过');
    expect(drawer?.textContent).toContain('移除描述与版本号，只留图标与名字');
    expect(drawer?.textContent).toContain('相关 vitest 单测与 tsc --noEmit 全部通过');
    expect(drawer?.textContent).toContain('Antigravity');
    expect(drawer?.textContent).toContain('MiniAppInstalledCard.tsx');
    expect(drawer?.textContent).toContain('turnCheckpoint.dealStrip.openAssistantSession:哈基米');
  });

  it('falls back to Super-Agent profile displayName when assistant workspace list is empty', () => {
    storeState.overview = {
      chiefConfig: {} as SuperAgentOverview['chiefConfig'],
      profiles: [
        {
          assistantId: 'demo0001',
          displayName: '哈基米',
          engine: 'acp:antigravity',
          specialties: [],
          preferredWorkerEngines: [],
          totalCompleted: 0,
          totalFailed: 0,
          totalRejected: 0,
          recentPitfalls: [],
          notes: '',
          updatedAt: '2026-12-06T05:03:51.000Z',
        },
      ],
      templates: [],
      missions: [],
      workers: [],
      delegations: [],
      pendingApprovals: [],
      activeAlerts: [],
      activeThreads: [],
    };

    const item = makeToolItem({
      toolCall: {
        id: 'call-dlg-profile-fallback',
        input: {
          callerTier: 'chief',
          leadAssistantId: 'demo0001',
          title: '核对打包配置',
        },
      },
      toolResult: {
        success: true,
        result: {
          delegation: {
            delegationId: 'dlg_fallback_1',
            targetAssistantId: 'demo0001',
            status: 'running',
            title: '核对打包配置',
          },
        },
      },
    });

    act(() => {
      root.render(<OrchestrationWorkerToolCard toolItem={item} config={baseConfig} />);
    });

    const capsule = container.querySelector('[data-delegation-capsule="true"][data-openbitfun-part="root"]');
    expect(capsule?.getAttribute('data-state')).toBe('running');
    expect(container.textContent).toContain('哈基米');
    expect(container.textContent).not.toContain('demo0001');
  });

  it('re-links truncated delegation payloads from live store by targetAssistantId and title', () => {
    storeState.assistantWorkspaces = [
      {
        id: 'ws-hakimi',
        name: '哈基米',
        rootPath: '/tmp/flint/personal_assistant/workspace-demo0001',
        workspaceKind: 'assistant',
        assistantId: 'demo0001',
        identity: { name: '哈基米', emoji: '🐾' },
      },
    ];
    storeState.overview = {
      chiefConfig: {} as SuperAgentOverview['chiefConfig'],
      profiles: [],
      templates: [],
      missions: [
        {
          id: 'msn_wf_1',
          workflowId: 'wf_ppt_v2',
          leadAssistantId: 'demo0001',
          delegatedByChief: true,
          title: 'PPT v2 Lane B',
          summary: '重构 PPT 工作台',
          kind: 'solo',
          status: 'completed',
          retryCount: 0,
          maxRetries: 2,
          artifacts: [
            {
              id: 'art_b',
              kind: 'code',
              title: 'App.tsx',
              createdAt: '2026-12-23T01:00:00.000Z',
            },
          ],
          createdAt: '2026-12-23T00:50:00.000Z',
          updatedAt: '2026-12-23T01:00:00.000Z',
        },
        {
          id: 'msn_wf_other',
          workflowId: 'wf_other',
          leadAssistantId: 'demo0001',
          delegatedByChief: true,
          title: 'PPT v2 Lane B',
          summary: '旧工作流同名任务',
          kind: 'solo',
          status: 'running',
          retryCount: 0,
          maxRetries: 2,
          createdAt: '2026-12-23T01:01:00.000Z',
          updatedAt: '2026-12-23T01:02:00.000Z',
        },
      ],
      workers: [],
      delegations: [
        {
          delegationId: 'dlg_wf_1',
          missionId: 'msn_wf_1',
          targetAssistantId: 'demo0001',
          targetWorkspaceId: 'ws-hakimi',
          sessionId: 'sess-wf-1',
          engine: 'acp:antigravity',
          title: 'PPT v2 Lane B',
          summary: '重构 PPT 工作台',
          status: 'completed',
          lastReport: 'Lane B 完成并全绿',
          createdAt: '2026-12-23T00:50:00.000Z',
          updatedAt: '2026-12-23T01:00:00.000Z',
        },
        {
          delegationId: 'dlg_wf_other',
          missionId: 'msn_wf_other',
          targetAssistantId: 'demo0001',
          targetWorkspaceId: 'ws-hakimi',
          sessionId: 'sess-wf-other',
          engine: 'acp:antigravity',
          title: 'PPT v2 Lane B',
          summary: '旧工作流同名任务',
          status: 'running',
          createdAt: '2026-12-23T01:01:00.000Z',
          updatedAt: '2026-12-23T01:02:00.000Z',
        },
      ],
      pendingApprovals: [],
      activeAlerts: [],
      activeThreads: [],
    };

    const item = makeToolItem({
      toolCall: {
        id: 'call-dlg-truncated-relink',
        input: {
          callerTier: 'chief',
          leadAssistantId: 'demo0001',
          workflowId: 'wf_ppt_v2',
          title: 'PPT v2 Lane B',
          dependsOnMissionIds: ['msn_lane_a'],
        },
      },
      toolResult: {
        success: true,
        result: '[truncated output saved to disk]',
      },
    });

    act(() => {
      root.render(<OrchestrationWorkerToolCard toolItem={item} config={baseConfig} />);
    });

    const capsule = container.querySelector('[data-delegation-capsule="true"][data-openbitfun-part="root"]');
    expect(capsule?.getAttribute('data-state')).toBe('completed');
    const jumpBtn = container.querySelector<HTMLButtonElement>('[data-testid="delegation-capsule-open"]');
    expect(jumpBtn).not.toBeNull();
    act(() => {
      jumpBtn?.click();
    });
    expect(storeState.openBackgroundWorkerSession).toHaveBeenCalledWith('sess-wf-1', 'ws-hakimi');
  });

  it('falls back to waiting instead of running when truncated delegation has dependsOnMissionIds and no live match', () => {
    storeState.overview = {
      chiefConfig: {} as SuperAgentOverview['chiefConfig'],
      profiles: [],
      templates: [],
      missions: [],
      workers: [],
      delegations: [],
      pendingApprovals: [],
      activeAlerts: [],
      activeThreads: [],
    };

    const item = makeToolItem({
      toolCall: {
        id: 'call-dlg-waiting',
        input: {
          callerTier: 'chief',
          leadAssistantId: 'demo0001',
          title: '待上游完成后执行',
          dependsOnMissionIds: ['msn_upstream_1'],
        },
      },
      toolResult: {
        success: true,
        result: '[truncated output saved to disk]',
      },
    });

    act(() => {
      root.render(<OrchestrationWorkerToolCard toolItem={item} config={baseConfig} />);
    });

    const capsule = container.querySelector('[data-delegation-capsule="true"][data-openbitfun-part="root"]');
    expect(capsule?.getAttribute('data-state')).toBe('waiting');
    expect(container.textContent).toContain('turnCheckpoint.dealStrip.stateWaiting');
    expect(container.textContent).not.toContain('turnCheckpoint.dealStrip.stateRunning');
  });

  it('keeps running fallback when truncated delegation has no live match and no dependencies', () => {
    storeState.overview = {
      chiefConfig: {} as SuperAgentOverview['chiefConfig'],
      profiles: [],
      templates: [],
      missions: [],
      workers: [],
      delegations: [],
      pendingApprovals: [],
      activeAlerts: [],
      activeThreads: [],
    };

    const item = makeToolItem({
      toolCall: {
        id: 'call-dlg-running-fallback',
        input: {
          callerTier: 'chief',
          leadAssistantId: 'demo0001',
          title: '无依赖委派任务',
        },
      },
      toolResult: {
        success: true,
        result: '[truncated output saved to disk]',
      },
    });

    act(() => {
      root.render(<OrchestrationWorkerToolCard toolItem={item} config={baseConfig} />);
    });

    const capsule = container.querySelector('[data-delegation-capsule="true"][data-openbitfun-part="root"]');
    expect(capsule?.getAttribute('data-state')).toBe('running');
  });
});
