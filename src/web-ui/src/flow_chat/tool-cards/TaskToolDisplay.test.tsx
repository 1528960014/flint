import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskToolDisplay } from './TaskToolDisplay';
import type { FlowToolItem, ToolCardConfig } from '../types/flow-chat';

const mocks = vi.hoisted(() => ({
  openBtwSessionInAuxPane: vi.fn(),
  flowChatListeners: new Set<() => void>(),
  childParentToolCallId: undefined as string | undefined,
  dynamicReviewTurn: {
    status: 'processing',
    startTime: 1000,
    endTime: undefined as number | undefined,
    error: undefined as string | undefined,
  },
}));

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => {
  const t = (key: string, options?: Record<string, unknown>) => {
    if (key === 'toolCards.taskTool.headerLine') return `${options?.agentType} agent: ${options?.description}`;
    if (key === 'toolCards.taskTool.defaultAgentKind') return 'Sub-agent';
    if (key === 'toolCards.taskTool.reviewCoverageLabel') return 'Additional check';
    if (key === 'toolCards.taskTool.reviewCoverageDescription') return 'Checking review coverage';
    if (key === 'toolCards.taskTool.reviewFocusedDescription') return 'Checking a specific concern';
    if (key === 'toolCards.taskTool.reviewPartialTimeout') return 'Timed out after returning partial details';
    if (key === 'toolCards.taskTool.reviewTimedOut') return 'Timed out';
    if (key === 'toolCards.taskTool.reviewStopped') return 'Stopped';
    if (key === 'toolCards.taskTool.openInPanel') return 'Open in side panel';
    if (key === 'toolCards.taskTool.failed') return 'Failed';
    if (key === 'flowChatHeader.agentTreeStatus.running') return 'Running';
    if (key === 'flowChatHeader.agentTreeStatus.cancelled') return 'Cancelled';
    if (typeof options?.defaultValue === 'string') return options.defaultValue;
    return key;
  };
  return { useI18n: () => ({ t, currentLanguage: 'en-US' }) };
});

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, currentLanguage: 'en-US' }),
}));

vi.mock('@/shared/services/reviewTeamService', () => ({
  getReviewerContextBySubagentId: () => null,
}));

vi.mock('../services/btwSessionPane', () => ({
  openBtwSessionInAuxPane: (...args: unknown[]) => mocks.openBtwSessionInAuxPane(...args),
}));

vi.mock('../store/FlowChatStore', () => ({
  flowChatStore: {
    subscribe: (listener: () => void) => {
      mocks.flowChatListeners.add(listener);
      return () => mocks.flowChatListeners.delete(listener);
    },
    getState: () => ({
      sessions: new Map([
        ['parent-session', {
          sessionId: 'parent-session',
          workspacePath: 'D:\\workspace\\repo',
          remoteConnectionId: 'remote-1',
          remoteSshHost: 'host-1',
          config: { agentType: 'Standard' },
        }],
        ['deep-review-parent-session', {
          sessionId: 'deep-review-parent-session',
          workspacePath: 'D:\\workspace\\repo',
          remoteConnectionId: 'remote-1',
          remoteSshHost: 'host-1',
          config: { agentType: 'DeepReview' },
        }],
        ['subagent-session-1', {
          sessionId: 'subagent-session-1',
          sessionKind: 'subagent',
          parentSessionId: 'parent-session',
          parentToolCallId: mocks.childParentToolCallId,
          createdAt: 1000,
          status: 'completed',
          mode: 'Explore',
          config: { agentType: 'Explore', modelName: 'fast' },
          dialogTurns: [],
        }],
        ['review-session-dynamic', {
          sessionId: 'review-session-dynamic',
          mode: 'CodeReview',
          config: { agentType: 'CodeReview', modelName: 'fast' },
          dialogTurns: [{
            id: 'review-turn-dynamic',
            modelRounds: [],
            ...mocks.dynamicReviewTurn,
          }],
        }],
      ]),
    }),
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
  toolName: 'Task',
  displayName: 'Task',
  icon: 'task',
  requiresConfirmation: false,
  resultDisplayType: 'summary',
};

describeWithJsdom('TaskToolDisplay', () => {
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
    vi.stubGlobal('CustomEvent', window.CustomEvent);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    mocks.childParentToolCallId = undefined;
    mocks.dynamicReviewTurn = { status: 'processing', startTime: 1000, endTime: undefined, error: undefined };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    dom.window.close();
    mocks.flowChatListeners.clear();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders Task launches strictly as Flint SubagentElementDealStrip with zero jelly mascots', async () => {
    mocks.childParentToolCallId = 'task-call-1';
    const item: FlowToolItem = {
      id: 'task-tool-1',
      type: 'tool',
      toolName: 'Task',
      timestamp: Date.now(),
      status: 'running',
      toolCall: {
        id: 'task-call-1',
        input: {
          description: 'Explore workspace structure',
          prompt: 'Map all entrypoints',
          subagent_type: 'Explore',
        },
      },
    };
    await act(async () => root.render(
      <TaskToolDisplay toolItem={item} config={config} sessionId="parent-session" />,
    ));

    const strip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(strip).not.toBeNull();
    expect(strip.getAttribute('data-mode')).toBe('dealing');
    expect(strip.getAttribute('data-character-pack')).toBe('heroes');
    expect(container.querySelector('[data-openbitfun-component="subagent-avatar"]')).toBeNull();
    expect(container.querySelector('[data-openbitfun-component="subagent-hatch"]')).toBeNull();
    expect(strip.querySelector('.flint-agent-deal-strip__symbol')).toBeNull();
    expect(strip.textContent).toContain('Explore');
    expect(strip.textContent).toContain('fast');

    // Expand details on click.
    await act(async () => strip.querySelector<HTMLButtonElement>('.flint-agent-deal-strip__summary')!.click());
    expect(strip.querySelector('[data-openbitfun-part="details"]')?.textContent).toContain('Explore workspace structure');

    // Open aux pane via open button.
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="subagent-deal-strip-open"]')!.click());
    expect(mocks.openBtwSessionInAuxPane).toHaveBeenCalledWith(expect.objectContaining({
      childSessionId: 'subagent-session-1',
      parentSessionId: 'parent-session',
      sessionKind: 'subagent',
    }));
  });

  it('renders failed and cancelled Task results with settled state and status label', async () => {
    const failed: FlowToolItem = {
      id: 'task-fail',
      type: 'tool',
      toolName: 'Task',
      timestamp: Date.now(),
      status: 'error',
      toolCall: { id: 'task-fail', input: { description: 'Review frontend', subagent_type: 'ReviewFrontend' } },
      toolResult: { success: false, result: null, error: 'Subagent failed' },
    };
    await act(async () => root.render(
      <TaskToolDisplay toolItem={failed} config={config} sessionId="parent-session" />,
    ));
    const strip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(strip.getAttribute('data-state')).toBe('failed');
    expect(strip.getAttribute('data-openbitfun-state')).toBe('settled failed');
    expect(strip.textContent).toContain('Failed');

    const cancelled: FlowToolItem = {
      ...failed,
      id: 'task-cancel',
      status: 'cancelled',
      toolResult: { success: false, result: { status: 'cancelled' }, error: 'Cancelled' },
    };
    await act(async () => root.render(
      <TaskToolDisplay toolItem={cancelled} config={config} sessionId="parent-session" />,
    ));
    const cancelledStrip = container.querySelector('[data-openbitfun-component="subagent-element-deal-strip"]')!;
    expect(cancelledStrip.getAttribute('data-state')).toBe('cancelled');
    expect(cancelledStrip.textContent).toContain('Cancelled');
  });

  it('renders send_input tasks with ElementTile target instead of jelly avatar', async () => {
    const item: FlowToolItem = {
      id: 'task-send',
      type: 'tool',
      toolName: 'Task',
      timestamp: Date.now(),
      status: 'completed',
      subagentSessionId: 'subagent-session-1',
      toolCall: { id: 'task-send', input: { action: 'send_input', prompt: 'Continue investigation' } },
    };
    await act(async () => root.render(
      <TaskToolDisplay toolItem={item} config={config} sessionId="parent-session" />,
    ));
    const card = container.querySelector('[data-openbitfun-tool-card="session-message"]')!;
    expect(card.getAttribute('data-operation')).toBe('send');
    expect(card.querySelector('[data-openbitfun-part="target"]')?.textContent).toContain('Explore');
    expect(card.querySelector('[data-openbitfun-product-component="subagent-character-tile"]')?.getAttribute('data-character-pack')).toBe('heroes');
    expect(card.querySelector('[data-openbitfun-component="subagent-avatar"]')).toBeNull();
  });
});
