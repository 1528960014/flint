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
  loadWorkers: vi.fn(async () => {}),
  ensureSubscribed: vi.fn(() => () => {}),
  openBackgroundWorkerSession: vi.fn(async () => {}),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    currentLanguage: 'zh-CN',
  }),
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
});
