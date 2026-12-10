// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSuperAgentStore, type SuperAgentOverview } from '@/core/super-agent';
import { useSceneStore } from '@/app/stores/sceneStore';
import { SuperAgentShellCapsule } from './SuperAgentShellCapsule';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeOverview(overrides: Partial<SuperAgentOverview> = {}): SuperAgentOverview {
  const now = new Date().toISOString();
  return {
    chiefConfig: {
      chiefId: 'chief',
      displayName: 'Super Agent',
      engine: 'Standard',
      modelId: null,
      proactiveEnabled: true,
      patrolCooldownSecs: 900,
      stallThresholdSecs: 1800,
      maxConcurrentWriteWorkers: 4,
      maxRetryRounds: 2,
      updatedAt: now,
    },
    templates: [],
    poolStats: {
      activeWriteWorkers: 0,
      maxConcurrentWriteWorkers: 4,
      activeReadonlyWorkers: 0,
      activeLeadAssistants: 0,
      interruptedWorkers: 0,
      pendingApprovals: 0,
      activeAlerts: 0,
    },
    profiles: [
      {
        assistantId: 'hakimi',
        displayName: '哈基米',
        engine: 'acp:antigravity',
        specialties: ['Rust'],
        preferredWorkerEngines: [],
        totalCompleted: 2,
        totalFailed: 0,
        totalRejected: 0,
        recentPitfalls: [],
        notes: '',
        updatedAt: now,
      },
    ],
    missions: [],
    delegations: [],
    workers: [],
    pendingApprovals: [],
    activeAlerts: [],
    activeThreads: [],
    recentTimeline: [],
    vectorConfig: {
      enabled: false,
      providerKind: 'cloud_open_ai',
      endpoint: '',
      model: '',
      dimensions: null,
      hasApiKey: false,
      apiKeyMasked: null,
    },
    ...overrides,
  };
}

describe('SuperAgentShellCapsule', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useSceneStore.setState({ activeTabId: 'session:test' });
    useSuperAgentStore.setState({ overview: makeOverview(), busyAction: null });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('stays hidden when Super Agent is idle or already on the super-agent scene', async () => {
    await act(async () => root.render(<SuperAgentShellCapsule />));
    expect(container.querySelector('[data-testid="sa-shell-capsule-btn"]')).toBeNull();
  });

  it('keeps a lone completed delivery unread while its inbox is open and marks it read on close', async () => {
    const now = new Date().toISOString();
    const title = 'Completed review';
    useSuperAgentStore.setState({
      overview: makeOverview({
        delegations: [{
          delegationId: 'dlg_completed',
          missionId: 'msn_completed',
          targetAssistantId: 'assistant',
          status: 'completed',
          title,
          summary: 'Review finished',
          createdAt: now,
          updatedAt: now,
        }],
      }),
    });
    await act(async () => root.render(<SuperAgentShellCapsule />));

    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="sa-shell-capsule-btn"]');
    expect(button()?.textContent).toContain('1 新交付');
    act(() => button()!.click());
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(title);
    expect(button()?.textContent).toContain('1 新交付');

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(button()).toBeNull();
  });

  it('surfaces active delegations, pending approvals, and opens the delivery inbox popover', async () => {
    const now = new Date().toISOString();
    useSuperAgentStore.setState({
      overview: makeOverview({
        delegations: [
          {
            delegationId: 'dlg_1',
            missionId: 'msn_1',
            targetAssistantId: 'hakimi',
            status: 'running',
            title: '修复导航栏卡顿',
            summary: '处理中',
            createdAt: now,
            updatedAt: now,
          },
        ],
        pendingApprovals: [
          {
            id: 'apr_1',
            missionId: 'msn_2',
            leadAssistantId: 'hakimi',
            kind: 'accept_readonly',
            title: '验收架构调研报告',
            summary: '已完成 3 项关键结论',
            options: [],
            status: 'pending',
            createdAt: now,
          },
        ],
      }),
    });

    await act(async () => root.render(<SuperAgentShellCapsule />));

    const btn = container.querySelector<HTMLButtonElement>('[data-testid="sa-shell-capsule-btn"]');
    expect(btn).not.toBeNull();
    expect(btn!.textContent).toContain('1 进行中');
    expect(btn!.textContent).toContain('1 待拍板');

    act(() => btn!.click());
    const popover = container.querySelector('[data-testid="sa-shell-inbox-popover"]');
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain('修复导航栏卡顿');
    expect(popover!.textContent).toContain('验收架构调研报告');
    expect(popover!.textContent).toContain('哈基米');
  });
});
