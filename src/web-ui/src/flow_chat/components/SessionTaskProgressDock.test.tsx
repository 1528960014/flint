/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionTaskProgress } from '../services/sessionTaskProgress';
import { SessionTaskProgressDock } from './SessionTaskProgressDock';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));

const mockProgress = vi.fn<() => SessionTaskProgress | null>();

vi.mock('../hooks/useSessionTaskProgress', () => ({
  useSessionTaskProgress: () => mockProgress(),
}));

function baseProgress(overrides: Partial<SessionTaskProgress>): SessionTaskProgress {
  return {
    mode: 'standard',
    visible: true,
    autopilot: null,
    todo: null,
    plan: null,
    review: null,
    research: null,
    heartbeat: { runningBgJobCount: 0, turnInProgress: false },
    pulse: { active: false, stepCount: 0 },
    ...overrides,
  };
}

function renderDock(sessionId = 'sess-1', onExpandToPanel?: () => void) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const mounted = async () => {
    await act(async () => root.render(
      <SessionTaskProgressDock sessionId={sessionId} onExpandToPanel={onExpandToPanel} />
    ));
  };
  return {
    container,
    mounted,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe('SessionTaskProgressDock', () => {
  afterEach(() => {
    mockProgress.mockReset();
  });

  it('renders nothing (zero space) when the projection is invisible or absent', async () => {
    mockProgress.mockReturnValue(null);
    const dock = await renderDock();
    await dock.mounted();
    expect(dock.container.querySelector('[data-testid="session-task-dock"]')).toBeNull();
    await dock.unmount();

    mockProgress.mockReturnValue(baseProgress({ visible: false, pulse: { active: false, stepCount: 0 } }));
    const dock2 = await renderDock();
    await dock2.mounted();
    expect(dock2.container.querySelector('[data-testid="session-task-dock"]')).toBeNull();
    await dock2.unmount();
  });

  it('collapses to one row with mode badge, todo progress, heartbeat and expander', async () => {
    mockProgress.mockReturnValue(baseProgress({
      mode: 'standard',
      todo: {
        items: [
          { id: 't1', content: 'Install deps', status: 'completed' },
          { id: 't2', content: 'Wire the dock', status: 'in_progress' },
          { id: 't3', content: 'Gate check', status: 'pending' },
        ],
        effectiveTotal: 3,
        completed: 1,
        inProgress: 1,
      },
      heartbeat: {
        activeToolName: 'ExecCommand',
        runningBgJobCount: 2,
        elapsedMs: 95_000,
        turnInProgress: true,
      },
    }));
    const dock = await renderDock();
    await dock.mounted();

    const root = dock.container.querySelector('[data-testid="session-task-dock"]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.getAttribute('data-openbitfun-mode')).toBe('standard');
    expect(root.getAttribute('data-openbitfun-state')).toBe('collapsed');
    expect(root.textContent).toContain('sessionTaskDock.modeLabel.standard');
    expect(root.textContent).toContain('"completed":1,"total":3');
    expect(root.textContent).toContain('Wire the dock');
    expect(root.textContent).toContain('ExecCommand');
    expect(root.textContent).toContain('"count":2');
    expect(root.textContent).toContain('1:35');
    await dock.unmount();
  });

  it('autopilot: shows milestone progress, goal panel expands, blocked flips to attention state', async () => {
    mockProgress.mockReturnValue(baseProgress({
      mode: 'autopilot',
      autopilot: {
        goal: 'Ship lane 4',
        milestones: [
          { id: 'm1', title: 'Projection core', status: 'done' },
          { id: 'm2', title: 'Dock mount', status: 'in_progress' },
          { id: 'm3', title: 'Remote gate', status: 'blocked', note: 'needs credentials' },
        ],
        doneCount: 1,
        totalCount: 3,
        blocked: true,
      },
      heartbeat: { runningBgJobCount: 0, turnInProgress: false },
    }));
    const dock = await renderDock();
    await dock.mounted();

    const root = dock.container.querySelector('[data-testid="session-task-dock"]') as HTMLElement;
    expect(root.className).toContain('flint-task-dock--attention');
    expect(root.textContent).toContain('"completed":1,"total":3');
    expect(root.textContent).toContain('Dock mount');
    expect(dock.container.querySelector('[data-testid="session-task-dock-attention"]')).toBeNull();

    await act(async () => {
      (dock.container.querySelector('[data-testid="session-task-dock-toggle"]') as HTMLButtonElement).click();
    });
    expect(root.getAttribute('data-openbitfun-state')).toBe('expanded');
    const panel = dock.container.querySelector('[data-testid="session-task-dock-panel"]') as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain('Ship lane 4');
    expect(panel.textContent).toContain('Remote gate');
    expect(dock.container.querySelector('[data-testid="session-task-dock-attention"]')).not.toBeNull();
    await dock.unmount();
  });

  it('freehand pulse renders a bare row without an expander', async () => {
    mockProgress.mockReturnValue(baseProgress({
      mode: 'freehand',
      heartbeat: { runningBgJobCount: 0, turnInProgress: true },
      pulse: { active: true, stepCount: 6 },
    }));
    const dock = await renderDock();
    await dock.mounted();
    const root = dock.container.querySelector('[data-testid="session-task-dock"]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.className).toContain('flint-task-dock--pulse');
    expect(dock.container.querySelector('.flint-task-dock__chevron')).toBeNull();
    await dock.unmount();
  });

  it('review mode shows inspected files and severity findings; panel link is reserved', async () => {
    const onExpandToPanel = vi.fn();
    mockProgress.mockReturnValue(baseProgress({
      mode: 'review',
      review: {
        inspectedFileCount: 12,
        searchCallCount: 5,
        findings: { p0: 0, p1: 1, p2: 3 },
        verdict: null,
      },
    }));
    const dock = await renderDock('sess-1', onExpandToPanel);
    await dock.mounted();
    const root = dock.container.querySelector('[data-testid="session-task-dock"]') as HTMLElement;
    expect(root.textContent).toContain('"count":12');
    expect(root.textContent).toContain('"p0":0,"p1":1,"p2":3');
    const panelLink = dock.container.querySelector('[data-testid="session-task-dock-panel-link"]') as HTMLElement;
    expect(panelLink).not.toBeNull();
    await act(async () => panelLink.click());
    expect(onExpandToPanel).toHaveBeenCalledTimes(1);
    await dock.unmount();
  });

  it('research mode displays rolling draft round, counter-check badge, and saved report path when expanded', async () => {
    mockProgress.mockReturnValue(baseProgress({
      mode: 'research',
      research: {
        sourceCount: 5,
        subagentCount: 2,
        evidenceCardCount: 4,
        draftRound: 2,
        counterChecked: true,
        savedReportPath: '.flint/reports/wisp-bench.md',
      },
    }));
    const dock = await renderDock();
    await dock.mounted();
    await act(async () => {
      (dock.container.querySelector('[data-testid="session-task-dock-toggle"]') as HTMLButtonElement).click();
    });
    const panel = dock.container.querySelector('[data-testid="session-task-dock-panel"]') as HTMLElement;
    expect(panel.textContent).toContain('sessionTaskDock.researchDraftRound:{"count":2}');
    expect(panel.textContent).toContain('sessionTaskDock.researchCounterChecked');
    expect(panel.textContent).toContain('.flint/reports/wisp-bench.md');
    await dock.unmount();
  });

  it('maps AgentWait heartbeat to human-readable subagent wait summary and never shows CallDeferredTool', async () => {
    mockProgress.mockReturnValue(baseProgress({
      mode: 'research',
      research: { sourceCount: 1, subagentCount: 5, evidenceCardCount: 0, draftRound: 0, counterChecked: false },
      heartbeat: {
        activeToolName: 'AgentWait',
        agentWait: { completedCount: 3, totalCount: 5 },
        runningBgJobCount: 0,
        elapsedMs: 12_000,
        turnInProgress: true,
      },
    }));
    const dock = await renderDock();
    await dock.mounted();
    const hb = dock.container.querySelector('.flint-task-dock__heartbeat') as HTMLElement;
    expect(hb.textContent).toContain('sessionTaskDock.waitingSubagentsProgress:{"completed":3,"total":5}');
    expect(hb.textContent).not.toContain('CallDeferredTool');
    await dock.unmount();

    mockProgress.mockReturnValue(baseProgress({
      mode: 'research',
      research: { sourceCount: 1, subagentCount: 1, evidenceCardCount: 0, draftRound: 0, counterChecked: false },
      heartbeat: {
        activeToolName: 'AgentWait',
        agentWait: { completedCount: 0, totalCount: 1 },
        runningBgJobCount: 0,
        turnInProgress: true,
      },
    }));
    const dock2 = await renderDock();
    await dock2.mounted();
    const hb2 = dock2.container.querySelector('.flint-task-dock__heartbeat') as HTMLElement;
    expect(hb2.textContent).toContain('sessionTaskDock.waitingSubagents');
    expect(hb2.textContent).not.toContain('waitingSubagentsProgress');
    await dock2.unmount();

    mockProgress.mockReturnValue(baseProgress({
      mode: 'research',
      research: { sourceCount: 1, subagentCount: 1, evidenceCardCount: 0, draftRound: 0, counterChecked: false },
      heartbeat: {
        activeToolName: 'CallDeferredTool',
        runningBgJobCount: 0,
        elapsedMs: 5_000,
        turnInProgress: true,
      },
    }));
    const dock3 = await renderDock();
    await dock3.mounted();
    const hb3 = dock3.container.querySelector('.flint-task-dock__heartbeat') as HTMLElement;
    expect(hb3.textContent).not.toContain('CallDeferredTool');
    expect(hb3.textContent).toContain('0:05');
    await dock3.unmount();
  });
});
