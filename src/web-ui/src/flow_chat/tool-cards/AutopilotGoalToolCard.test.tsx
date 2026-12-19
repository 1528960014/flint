/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ToolCardProps } from '../types/flow-chat';
import { AutopilotGoalToolCard, isAutopilotMilestoneCardToolName } from './AutopilotGoalToolCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

function makeProps(overrides: Partial<ToolCardProps> & { toolName: string; input: unknown }): ToolCardProps {
  return {
    toolItem: {
      id: 'tool-1',
      type: 'tool',
      timestamp: 1000,
      status: 'completed',
      toolName: overrides.toolName,
      toolCall: { id: 'call-1', input: overrides.input },
      ...(overrides.toolResult ? { toolResult: overrides.toolResult } : {}),
    } as ToolCardProps['toolItem'],
  } as ToolCardProps;
}

function renderCard(props: ToolCardProps) {
  const container = document.createElement('div');
  document.body.append(container);
  const root: Root = createRoot(container);
  return {
    container,
    mounted: async () => {
      await act(async () => root.render(<AutopilotGoalToolCard {...props} />));
    },
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('isAutopilotMilestoneCardToolName', () => {
  it('matches native and mcp-prefixed milestone tools only', () => {
    expect(isAutopilotMilestoneCardToolName('ConfigureAutopilotGoal')).toBe(true);
    expect(isAutopilotMilestoneCardToolName('mcp__flint-kernel__UpdateAutopilotMilestone')).toBe(true);
    expect(isAutopilotMilestoneCardToolName('mcp__flint-kernel__ReadFile')).toBe(false);
    expect(isAutopilotMilestoneCardToolName('TodoWrite')).toBe(false);
  });
});

describe('AutopilotGoalToolCard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the configure goal call as one collapsed line with milestone count', async () => {
    const card = renderCard(makeProps({
      toolName: 'mcp__flint-kernel__ConfigureAutopilotGoal',
      input: {
        goal: 'Ship lane 4',
        doneMeans: 'all done',
        milestones: [
          { id: 'm1', title: 'Projection core' },
          { id: 'm2', title: 'Dock mount' },
        ],
      },
    }));
    await card.mounted();
    const root = card.container.querySelector('[data-testid="autopilot-goal-card-ConfigureAutopilotGoal"]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.getAttribute('data-openbitfun-state')).toBe('collapsed');
    expect(root.textContent).toContain('toolCards.autopilotGoal.goalLocked');
    expect(root.textContent).toContain('"goal":"Ship lane 4"');
    expect(card.container.querySelector('[data-testid="autopilot-goal-card-detail"]')).toBeNull();
    await card.unmount();
  });

  it('expands to the exact milestone snapshot, including notes and evidence', async () => {
    const card = renderCard(makeProps({
      toolName: 'ConfigureAutopilotGoal',
      input: {
        goal: 'Ship lane 4',
        milestones: [
          { id: 'm1', title: 'Projection core', status: 'done', evidence: 'exit 0' },
          { id: 'm2', title: 'Dock mount', status: 'blocked', note: 'needs QR login' },
        ],
      },
    }));
    await card.mounted();
    await act(async () => {
      (card.container.querySelector('button.flint-autopilot-card__row') as HTMLButtonElement).click();
    });
    const detail = card.container.querySelector('[data-testid="autopilot-goal-card-detail"]') as HTMLElement;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain('Projection core');
    expect(detail.textContent).toContain('needs QR login');
    expect(detail.querySelector('[data-openbitfun-status="done"]')).not.toBeNull();
    expect(detail.querySelector('[data-openbitfun-status="blocked"]')).not.toBeNull();
    await card.unmount();
  });

  it('renders the milestone update as a single status line; failed calls stay collapsed', async () => {
    const update = renderCard(makeProps({
      toolName: 'mcp__flint-kernel__UpdateAutopilotMilestone',
      input: { id: 'm2', status: 'in_progress', note: 'syncing to remote host' },
    }));
    await update.mounted();
    const root = update.container.querySelector('[data-testid="autopilot-goal-card-UpdateAutopilotMilestone"]') as HTMLElement;
    expect(root.textContent).toContain('"id":"m2"');
    expect(root.textContent).toContain('in_progress');
    await update.unmount();

    const failed = renderCard(makeProps({
      toolName: 'UpdateAutopilotMilestone',
      input: { id: 'm2', status: 'done' },
      toolResult: { result: 'boom', success: false },
    }));
    await failed.mounted();
    const failedRoot = failed.container.querySelector('[data-testid="autopilot-goal-card-UpdateAutopilotMilestone"]') as HTMLElement;
    expect(failedRoot.textContent).toContain('callFailed');
    expect(failed.container.querySelector('button.flint-autopilot-card__row')?.hasAttribute('aria-expanded')).toBe(true);
    expect(failedRoot.getAttribute('data-openbitfun-state')).toBe('collapsed');
    await failed.unmount();
  });
});
