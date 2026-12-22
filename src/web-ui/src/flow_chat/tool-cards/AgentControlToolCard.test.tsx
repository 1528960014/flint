import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DialogTurn, FlowToolItem, ToolCardConfig } from '../types/flow-chat';
import { resolveSubagentElement } from '@/app/scenes/agents/components/elementIdentity';
import { AgentControlToolCard } from './AgentControlToolCard';

const mocks = vi.hoisted(() => ({
  openBtwSessionInAuxPane: vi.fn(),
  listeners: new Set<() => void>(),
  includeChildSession: true,
  includeChildTurn: true,
  childPersistedStatus: undefined as 'completed' | undefined,
  locale: 'en-US',
  modelName: 'Test model',
  childTurnStatus: 'processing' as DialogTurn['status'],
  childTurnFinishReason: undefined as string | undefined,
  childTurnStartTime: undefined as number | undefined,
  childTurnEndTime: undefined as number | undefined,
  parentTurns: [] as any[],
  needsUserAttention: false,
}));

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({
    currentLanguage: mocks.locale,
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'flowChatHeader.agentTreeStatus.running') return 'Running';
      if (key === 'flowChatHeader.agentTreeStatus.completed') return 'Completed';
      if (key === 'flowChatHeader.agentTreeStatus.cancelled') return 'Cancelled';
      if (key === 'flowChatHeader.agentTreeStatus.error') return 'Failed';
      if (key === 'toolCards.default.preparing') return 'Preparing';
      if (key === 'toolCards.agentOutcome.maxRounds') return 'Max turns reached';
      if (key === 'toolCards.agentOutcome.timedOut') return 'Timed out';
      if (key === 'toolCards.taskTool.defaultAgentKind') return 'Agent';
      if (key === 'toolCards.taskTool.openInPanel') return 'Open in side panel';
      if (typeof options?.defaultValue === 'string') return options.defaultValue;
      return key;
    },
  }),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    currentLanguage: mocks.locale,
    t: (key: string) => key,
  }),
}));

vi.mock('@/infrastructure/markdown', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

vi.mock('../services/btwSessionPane', () => ({
  openBtwSessionInAuxPane: (...args: unknown[]) => mocks.openBtwSessionInAuxPane(...args),
}));

vi.mock('../store/FlowChatStore', () => ({
  flowChatStore: {
    subscribe: (listener: () => void) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
    getState: () => {
      const sessions = new Map<string, any>([
        ['parent-session', {
          sessionId: 'parent-session',
          workspacePath: 'D:\\workspace\\repo',
          remoteConnectionId: 'remote-1',
          remoteSshHost: 'host-1',
          config: { agentType: 'Ultimate' },
          dialogTurns: mocks.parentTurns,
        }],
      ]);
      if (mocks.includeChildSession) {
        sessions.set('child-session', {
          sessionId: 'child-session',
          sessionKind: 'subagent',
          parentSessionId: 'parent-session',
          parentToolCallId: 'agent-call',
          subagentType: 'Explore',
          mode: 'Explore',
          title: 'Explore: inspect parser',
          createdAt: 1000,
          status: 'active',
          persistedStatus: mocks.childPersistedStatus,
          needsUserAttention: mocks.needsUserAttention,
          config: { agentType: 'Explore', modelName: mocks.modelName },
          dialogTurns: mocks.includeChildTurn ? [{
            id: 'child-turn',
            status: mocks.childTurnStatus,
            finishReason: mocks.childTurnFinishReason,
            startTime: mocks.childTurnStartTime,
            endTime: mocks.childTurnEndTime,
            modelRounds: [],
          }] : [],
        });
      }
      return { sessions };
    },
  },
}));

let JSDOMCtor: (new (
  html?: string,
  options?: { pretendToBeVisual?: boolean; url?: string }
) => { window: Window & typeof globalThis }) | null = null;

try {
  const jsdom = await import('jsdom');
  JSDOMCtor = jsdom.JSDOM as typeof JSDOMCtor;
} catch {
  JSDOMCtor = null;
}

const describeWithJsdom = JSDOMCtor ? describe : describe.skip;

const config: ToolCardConfig = {
  toolName: 'AgentSpawn',
  displayName: 'Launch Agent',
  icon: '',
  requiresConfirmation: false,
  resultDisplayType: 'detailed',
};

function agentToolItem(
  toolName: 'AgentSpawn' | 'AgentFork' | 'AgentSendInput',
  overrides: Partial<FlowToolItem> = {},
): FlowToolItem {
  return {
    id: 'agent-tool',
    type: 'tool',
    toolName,
    timestamp: Date.now(),
    status: 'completed',
    subagentSessionId: 'child-session',
    subagentDialogTurnId: 'child-turn',
    toolCall: {
      id: 'agent-call',
      input: toolName === 'AgentSpawn'
        ? {
            agent_id: 'parser_review-worker_2',
            agent_type: 'Explore',
            prompt: 'Inspect the parser flow and report findings.',
          }
        : {
            agent_id: 'agent-1',
            prompt: 'Continue with the error recovery paths.',
          },
    },
    ...overrides,
  };
}

describeWithJsdom('AgentControlToolCard', () => {
  let dom: { window: Window & typeof globalThis };
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOMCtor!('<!doctype html><html><body></body></html>', {
      pretendToBeVisual: true,
      url: 'http://localhost',
    });
    const { window } = dom;
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', window.document);
    vi.stubGlobal('navigator', window.navigator);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('MutationObserver', window.MutationObserver);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    vi.stubGlobal('CustomEvent', window.CustomEvent);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    mocks.includeChildSession = true;
    mocks.includeChildTurn = true;
    mocks.childPersistedStatus = undefined;
    mocks.locale = 'en-US';
    mocks.modelName = 'Test model';
    mocks.childTurnStatus = 'processing';
    mocks.childTurnFinishReason = undefined;
    mocks.childTurnStartTime = undefined;
    mocks.childTurnEndTime = undefined;
    mocks.parentTurns = [];
    mocks.needsUserAttention = false;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    dom.window.close();
    mocks.listeners.clear();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['AgentSpawn', 'AgentFork'] as const)(
    'renders %s as a Flint SubagentElementDealStrip with zero jelly mascots and opens in aux pane',
    async (toolName) => {
      await act(async () => root.render(
        <AgentControlToolCard toolItem={agentToolItem(toolName)} config={{ ...config, toolName }} sessionId="parent-session" />,
      ));
      const strip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
      expect(strip).not.toBeNull();
      expect(strip.getAttribute('data-mode')).toBe('dealing');
      expect(strip.querySelector('.flint-agent-deal-strip__symbol')).toBeNull();
      // Zero legacy jelly mascot components or hatch eggs.
      expect(container.querySelector('[data-openbitfun-component="subagent-avatar"]')).toBeNull();
      expect(container.querySelector('[data-openbitfun-component="subagent-hatch"]')).toBeNull();
      expect(container.querySelector('[data-openbitfun-product-component="subagent-character-tile"]')).not.toBeNull();
      expect(strip.textContent).toContain('Explore');
      expect(strip.textContent).toContain('Test model');
      expect(strip.textContent).toContain('Running');

      // Expand details inline on summary click.
      const summaryBtn = strip.querySelector<HTMLButtonElement>('.flint-agent-deal-strip__summary')!;
      await act(async () => summaryBtn.click());
      expect(strip.querySelector('[data-openbitfun-part="details"]')?.textContent).toContain(
        toolName === 'AgentSpawn' ? 'Inspect the parser flow' : 'Continue with the error recovery paths',
      );

      // Open linked subagent in side pane via open button.
      const openBtn = container.querySelector<HTMLButtonElement>('[data-testid="subagent-deal-strip-open"]')!;
      await act(async () => openBtn.click());
      expect(mocks.openBtwSessionInAuxPane).toHaveBeenCalledWith(expect.objectContaining({
        childSessionId: 'child-session',
        parentSessionId: 'parent-session',
        parentToolCallId: 'agent-call',
        sessionKind: 'subagent',
        remoteConnectionId: 'remote-1',
        remoteSshHost: 'host-1',
        includeInternal: true,
      }));
    },
  );

  it('shows Preparing while spawn parameters stream, then settles to L1 on completion', async () => {
    mocks.includeChildSession = false;
    await act(async () => root.render(
      <AgentControlToolCard
        toolItem={agentToolItem('AgentSpawn', { status: 'preparing', isParamsStreaming: true, subagentSessionId: undefined })}
        config={config}
        sessionId="parent-session"
      />,
    ));
    expect(container.querySelector('.flint-agent-deal-strip__status')?.textContent).toContain('Preparing');
    expect(container.querySelector('[data-testid="subagent-deal-strip-open"]')).toBeNull();

    mocks.includeChildSession = true;
    mocks.childTurnStatus = 'completed';
    await act(async () => root.render(
      <AgentControlToolCard
        toolItem={agentToolItem('AgentSpawn', { status: 'completed', isParamsStreaming: false })}
        config={config}
        sessionId="parent-session"
      />,
    ));
    expect(container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')?.getAttribute('data-mode')).toBe('settled');
    expect(container.querySelector('[data-testid="subagent-deal-strip-open"]')).not.toBeNull();
  });

  it('renders AgentSendInput with ElementTile target chip and retains pane navigation', async () => {
    const item = agentToolItem('AgentSendInput');
    item.toolCall!.input = { agent_id: 'worker', prompt: 'Continue with the parser fix' };
    await act(async () => root.render(
      <AgentControlToolCard toolItem={item} config={config} sessionId="parent-session" />,
    ));
    const card = container.querySelector('[data-openbitfun-tool-card="session-message"]')!;
    expect(card.getAttribute('data-openbitfun-status')).toBe('completed');
    expect(card.getAttribute('data-operation')).toBe('send');
    expect(card.querySelector('[data-openbitfun-part="target"] [data-openbitfun-product-component="subagent-character-tile"]')).not.toBeNull();
    expect(card.querySelector('[data-openbitfun-component="subagent-avatar"]')).toBeNull();
    await act(async () => card.querySelector<HTMLButtonElement>('[data-openbitfun-part="target"]')!.click());
    expect(mocks.openBtwSessionInAuxPane).toHaveBeenCalledWith(expect.objectContaining({
      childSessionId: 'child-session',
      remoteConnectionId: 'remote-1',
      remoteSshHost: 'host-1',
    }));
  });

  it('recognizes flint-kernel AgentSpawn fields (`agent`, `status: running`, `child_session_id`)', async () => {
    mocks.includeChildSession = false;
    const item = agentToolItem('AgentSpawn', {
      status: 'completed',
      subagentSessionId: undefined,
      toolCall: {
        id: 'kernel-spawn-1',
        name: 'AgentSpawn',
        input: { agent: 'Verifier', prompt: 'Check final outputs', background: true },
      },
      toolResult: {
        success: true,
        result: {
          task_id: 'bg_1234',
          subagent: 'Verifier',
          child_session_id: 'flint-subagent-0123456789abcdef0123456789abcdef',
          status: 'running',
        },
      },
    });
    await act(async () => root.render(
      <AgentControlToolCard toolItem={item} config={config} sessionId="parent-session" />,
    ));
    const strip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(strip.textContent).toContain('Verifier');
    expect(strip.getAttribute('data-mode')).toBe('dealing');
    const openBtn = container.querySelector<HTMLButtonElement>('[data-testid="subagent-deal-strip-open"]')!;
    await act(async () => openBtn.click());
    expect(mocks.openBtwSessionInAuxPane).toHaveBeenCalledWith(expect.objectContaining({
      childSessionId: 'flint-subagent-0123456789abcdef0123456789abcdef',
      parentSessionId: 'parent-session',
    }));
  });

  it('distinguishes max_rounds and timed_out from cancelled using latestTurn.finishReason and keeps elapsed on completed', async () => {
    mocks.childTurnStatus = 'cancelled';
    mocks.childTurnFinishReason = 'max_rounds';
    mocks.childTurnStartTime = 1_000;
    mocks.childTurnEndTime = 13_000;
    await act(async () => root.render(
      <AgentControlToolCard toolItem={agentToolItem('AgentSpawn')} config={config} sessionId="parent-session" />,
    ));
    const maxRoundsStrip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(maxRoundsStrip.getAttribute('data-state')).toBe('failed');
    expect(maxRoundsStrip.textContent).toContain('Max turns reached');
    expect(maxRoundsStrip.textContent).not.toContain('Cancelled');
    expect(maxRoundsStrip.textContent).toContain('12s');

    mocks.childTurnStatus = 'cancelled';
    mocks.childTurnFinishReason = 'timed_out';
    await act(async () => root.render(
      <AgentControlToolCard toolItem={agentToolItem('AgentSpawn')} config={config} sessionId="parent-session" />,
    ));
    const timedOutStrip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(timedOutStrip.getAttribute('data-state')).toBe('failed');
    expect(timedOutStrip.textContent).toContain('Timed out');
    expect(timedOutStrip.textContent).not.toContain('Cancelled');

    mocks.childTurnStatus = 'cancelled';
    mocks.childTurnFinishReason = 'cancelled';
    await act(async () => root.render(
      <AgentControlToolCard toolItem={agentToolItem('AgentSpawn')} config={config} sessionId="parent-session" />,
    ));
    const cancelledStrip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(cancelledStrip.getAttribute('data-state')).toBe('cancelled');
    expect(cancelledStrip.textContent).toContain('Cancelled');

    mocks.childTurnStatus = 'completed';
    mocks.childTurnFinishReason = 'complete';
    await act(async () => root.render(
      <AgentControlToolCard toolItem={agentToolItem('AgentSpawn')} config={config} sessionId="parent-session" />,
    ));
    const completedStrip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(completedStrip.getAttribute('data-state')).toBe('completed');
    expect(completedStrip.textContent).toContain('12s');
  });

  it('calibrates terminal state from matching parent AgentWait receipt by bg_task_id and session_id', async () => {
    mocks.childTurnStatus = 'cancelled';
    mocks.childTurnFinishReason = undefined;
    mocks.parentTurns = [{
      id: 'p-turn-1',
      modelRounds: [{
        items: [{
          id: 'wait-1',
          type: 'tool',
          toolName: 'CallDeferredTool',
          status: 'completed',
          toolCall: { id: 'wait-1', input: { tool_name: 'AgentWait', args: { task_ids: ['bg-42'] } } },
          toolResult: {
            success: true,
            result: { results: [{ bg_task_id: 'bg-42', outcome: 'stopped_max_turns' }] },
          },
        }],
      }],
    }];
    const spawnWithBg = agentToolItem('AgentSpawn', {
      toolResult: { success: true, result: { bg_task_id: 'bg-42', status: 'running' } },
    });
    await act(async () => root.render(
      <AgentControlToolCard toolItem={spawnWithBg} config={config} sessionId="parent-session" />,
    ));
    const maxTurnsStrip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(maxTurnsStrip.getAttribute('data-state')).toBe('failed');
    expect(maxTurnsStrip.textContent).toContain('Max turns reached');

    // Also calibrate when child session is absent and only session_id matches
    mocks.includeChildSession = false;
    mocks.parentTurns = [{
      id: 'p-turn-2',
      modelRounds: [{
        items: [{
          id: 'wait-2',
          type: 'tool',
          toolName: 'AgentWait',
          status: 'completed',
          toolResult: {
            success: true,
            result: { results: [{ session_id: 'child-session', status: 'timed_out' }] },
          },
        }],
      }],
    }];
    await act(async () => root.render(
      <AgentControlToolCard toolItem={spawnWithBg} config={config} sessionId="parent-session" />,
    ));
    const missingChildStrip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(missingChildStrip.getAttribute('data-state')).toBe('failed');
    expect(missingChildStrip.textContent).toContain('Timed out');
  });
});
