// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SuperAgentScene from './SuperAgentScene';
import { useSuperAgentStore, type ApprovalItem } from '@/core/super-agent';
import { notificationService } from '@/shared/notification-system';
import { superAgentApi } from '@/core/super-agent/superAgentApi';
import { openBackgroundWorkerSession } from '@/flow_chat/services/openBackgroundWorkerSession';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import type { ChatInputRegistration } from '@/flow_chat/components/chatInputRegistration';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/infrastructure/i18n', () => ({ i18nService: { formatNumber: (n: number) => String(n) } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/app/scenes/session/ChatPane', () => ({
  default: ({
    viewId,
    sessionRef,
    emptyState,
    chatInputRegistration,
  }: {
    viewId?: string;
    sessionRef?: { sessionId: string; surfaceId: string };
    emptyState?: React.ReactNode;
    chatInputRegistration?: ChatInputRegistration;
  }) => {
    const [value, setValue] = React.useState('');
    const isDraft = !sessionRef?.sessionId || sessionRef.sessionId.startsWith('__super_agent_');
    return (
      <div
        data-testid={`mock-chat-pane-${viewId}`}
        data-session-id={sessionRef?.sessionId ?? ''}
      >
        {isDraft && emptyState}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!value.trim()) return;
            void chatInputRegistration?.onSubmit?.({
              text: value,
              displayText: value,
              contexts: [],
              composerPresentation: null,
              sessionId: sessionRef?.sessionId,
              workspacePath: chatInputRegistration?.workspacePath,
            });
            setValue('');
          }}
        >
          <input
            data-testid={`mock-chat-input-${viewId}`}
            placeholder={chatInputRegistration?.placeholder ?? ''}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <button type="submit" data-testid={`mock-chat-send-${viewId}`}>Send</button>
        </form>
      </div>
    );
  },
}));

vi.mock('@/flow_chat/services/FlowChatManager', () => ({
  flowChatManager: {
    createChatSession: vi.fn(async () => 'mock-session-1'),
    sendMessage: vi.fn(async () => {}),
    hydrateSessionHistoryForDetail: vi.fn(async () => {}),
  },
}));

const mockSessions = new Map<string, any>();

vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: {
    getState: () => ({ sessions: mockSessions, activeSessionId: null }),
    subscribe: () => () => {},
    ensurePersistedSessionMetadata: vi.fn(async () => false),
  },
}));

const workspace = vi.hoisted(() => ({ hasProject: true }));

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({
    openedWorkspacesList: [
      {
        id: 'ws-chief',
        assistantId: 'chief-1',
        name: '小影',
        rootPath: '/assistants/chief',
        workspaceKind: 'assistant',
        tags: ['flint-chief'],
        harnessType: 'antigravity',
      },
    ],
    allAssistantWorkspacesList: [
      {
        id: 'ws-chief',
        assistantId: 'chief-1',
        name: '小影',
        rootPath: '/assistants/chief',
        workspaceKind: 'assistant',
        tags: ['flint-chief'],
        harnessType: 'antigravity',
      },
      { id: 'ws-alpha', assistantId: 'alpha', name: 'Alpha', rootPath: '/assistants/alpha', workspaceKind: 'assistant', harnessType: 'antigravity' },
      { id: 'ws-beta-std', assistantId: 'beta-std', name: 'Beta', rootPath: '/assistants/beta-std', workspaceKind: 'assistant', harnessType: 'builtin' },
      { id: 'ws-beta-omp', assistantId: 'beta-omp', name: 'Beta', rootPath: '/assistants/beta-omp', workspaceKind: 'assistant', harnessType: 'omp' },
    ],
    normalWorkspacesList: workspace.hasProject ? [{ id: 'project', name: 'Project', rootPath: '/project' }] : [],
    setActiveWorkspace: vi.fn(async () => {}),
  }),
}));

vi.mock('@/flow_chat/services/openBackgroundWorkerSession', () => ({
  openBackgroundWorkerSession: vi.fn(async () => {}),
}));

vi.mock('@/app/components/AssistantAvatar', () => ({
  AssistantAvatar: ({ name, presetId, stableKey }: { name?: string; presetId?: string; stableKey?: string }) => (
    <span data-testid={`mock-assistant-avatar-${stableKey ?? ''}`} data-preset={presetId ?? ''}>
      {name ?? ''}
    </span>
  ),
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

describe('SuperAgentScene (v2 A+C Workbench)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    mockSessions.clear();
    workspace.hasProject = true;
    vi.clearAllMocks();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    useSuperAgentStore.setState({
      overview: null,
      loading: false,
      error: null,
      busyAction: null,
      lastBatchResult: null,
      searchResult: null,
      searching: false,
      subscribed: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function typeText(input: HTMLInputElement, text: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  it('renders A+C dual-pane layout, disambiguates duplicate assistant names, and routes Chief chat without unintended dispatch', async () => {
    workspace.hasProject = false;
    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        profiles: [
          {
            assistantId: 'alpha', displayName: 'Alpha', engine: 'acp:antigravity',
            specialties: ['Flint 开发'], preferredWorkerEngines: [], totalCompleted: 1,
            totalFailed: 0, totalRejected: 0, recentPitfalls: [], notes: '', updatedAt: '',
          },
          {
            assistantId: 'beta-std', displayName: 'Beta', engine: 'Standard',
            specialties: [], preferredWorkerEngines: [], totalCompleted: 0,
            totalFailed: 0, totalRejected: 0, recentPitfalls: [], notes: '', updatedAt: '',
          },
          {
            assistantId: 'beta-omp', displayName: 'Beta', engine: 'acp:omp',
            specialties: [], preferredWorkerEngines: [], totalCompleted: 0,
            totalFailed: 0, totalRejected: 0, recentPitfalls: [], notes: '', updatedAt: '',
          },
        ],
      },
    });

    const dispatch = vi.spyOn(useSuperAgentStore.getState(), 'dispatchMission');
    await act(async () => root.render(<SuperAgentScene />));

    // Left Chief ChatPane & right OpsPanel are both present
    expect(container.querySelector('[data-testid="mock-chat-pane-super-agent-chief"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-ops-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-chief-empty-state"]')).not.toBeNull();

    // Topbar no longer renders duplicate peer member strip; right-side team list disambiguates duplicate names & excludes Chief
    expect(container.querySelector('[data-testid="sa-lead-tab-chief-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-team-row-chief-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-team-row-beta-std"]')?.textContent).toContain('Standard');
    expect(container.querySelector('[data-testid="sa-team-row-beta-omp"]')?.textContent).toContain('OMP');

    // Sending a Chief discussion prompt creates a persisted Chief session bound to ws-chief (not a peer assistant)
    const chiefInput = container.querySelector<HTMLInputElement>('[data-testid="mock-chat-input-super-agent-chief"]')!;
    act(() => typeText(chiefInput, '汇总一下当前各助理进展'));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="mock-chat-send-super-agent-chief"]')!.click();
    });
    expect(flowChatManager.createChatSession).toHaveBeenCalledWith({
      workspaceId: 'ws-chief',
      workspacePath: '/assistants/chief',
    });
    expect(flowChatManager.sendMessage).toHaveBeenCalledWith(
      expect.stringContaining('汇总一下当前各助理进展'),
      'mock-session-1',
      '汇总一下当前各助理进展',
    );
    expect(dispatch).not.toHaveBeenCalled();

    // L2 Chief delegation works immediately even when no Git project is open!
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-open-dispatch-btn"]')!.click());
    const delegateTitle = document.querySelector<HTMLInputElement>('[data-testid="sa-dispatch-title-input"]')!;
    act(() => typeText(delegateTitle, 'Polish standalone prototype'));
    const delegatePath = document.querySelector<HTMLInputElement>('[data-testid="sa-dispatch-path-input"]')!;
    act(() => typeText(delegatePath, 'E:\\Desk\\prototype'));
    const delegateSubmit = document.querySelector<HTMLButtonElement>('[data-testid="sa-dispatch-submit-btn"]')!;
    expect(delegateSubmit.disabled).toBe(false);
    dispatch.mockResolvedValueOnce({
      mission: {
        id: 'msn-chief-dlg', leadAssistantId: 'alpha', delegatedByChief: true, kind: 'solo',
        status: 'running', title: 'Polish standalone prototype', summary: '', retryCount: 0, maxRetries: 2,
        createdAt: '', updatedAt: '',
      },
      workers: [],
    });
    await act(async () => delegateSubmit.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        callerTier: 'chief',
        title: 'Polish standalone prototype',
        workspacePath: 'E:\\Desk\\prototype',
        templateIds: [],
      }),
    );

    // Explicit L1->L0 dispatch modal still blocks write templates when no Git project is open, but allows readonly researcher
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')?.click());
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-team-row-alpha"]')!.click());
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-open-dispatch-btn"]')!.click());
    const title = document.querySelector<HTMLInputElement>('[data-testid="sa-dispatch-title-input"]')!;
    act(() => typeText(title, 'Review the architecture'));
    const submit = document.querySelector<HTMLButtonElement>('[data-testid="sa-dispatch-submit-btn"]')!;
    expect(submit.disabled).toBe(true);
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="sa-template-researcher"]')!.click());
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ templateIds: ['researcher'], workspacePath: undefined }),
    );
  });

  it('supports retrying, cancelling, and clearing failed missions in the ops panel', async () => {
    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        missions: [
          {
            id: 'msn-failed', leadAssistantId: 'alpha', delegatedByChief: true, kind: 'solo',
            status: 'failed', title: 'Failed prototype task', summary: 'Fix layout details',
            workspacePath: 'E:\\Desk\\prototype', retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '2026-12-05T07:32:00Z',
          },
          {
            id: 'msn-running', leadAssistantId: 'beta-omp', delegatedByChief: true, kind: 'solo',
            status: 'running', title: 'Running audit', summary: 'Audit routes',
            retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '2026-12-05T08:00:00Z',
          },
        ],
        delegations: [
          {
            delegationId: 'dlg-failed', missionId: 'msn-failed', targetAssistantId: 'alpha',
            status: 'failed', title: 'Failed prototype task', summary: 'Fix layout details',
            lastReport: 'Delegation requires a registered project workspace', createdAt: '', updatedAt: '2026-12-05T07:32:00Z',
          },
          {
            delegationId: 'dlg-running', missionId: 'msn-running', targetAssistantId: 'beta-omp',
            status: 'running', title: 'Running audit', summary: 'Audit routes',
            createdAt: '', updatedAt: '2026-12-05T08:00:00Z',
          },
        ],
      },
    });

    const cancelSpy = vi.spyOn(useSuperAgentStore.getState(), 'cancelMission').mockResolvedValueOnce({
      cancelledWorkerIds: ['dlg-running'],
    });
    const dispatchSpy = vi.spyOn(useSuperAgentStore.getState(), 'dispatchMission').mockResolvedValueOnce({
      mission: {
        id: 'msn-retried', leadAssistantId: 'alpha', delegatedByChief: true, kind: 'solo',
        status: 'running', title: 'Failed prototype task', summary: 'Fix layout details',
        retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '',
      },
      workers: [],
    });

    await act(async () => root.render(<SuperAgentScene />));

    // Cancel running mission directly from card
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-cancel-msn-running"]')!.click();
    });
    expect(cancelSpy).toHaveBeenCalledWith('msn-running');

    // Retry failed mission directly from card
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-retry-msn-failed"]')!.click();
    });
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        callerTier: 'chief',
        leadAssistantId: 'alpha',
        title: 'Failed prototype task',
        workspacePath: 'E:\\Desk\\prototype',
      }),
    );

    // Back to ops panel, then clear failed history & restore
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')!.click());
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-clear-failed-btn"]')!.click());
    expect(container.querySelector('[data-testid="sa-mission-card-msn-failed"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-restore-hidden-btn"]')).not.toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-restore-hidden-btn"]')!.click());
    expect(container.querySelector('[data-testid="sa-mission-card-msn-failed"]')).not.toBeNull();
  });

  it('switches right pane smoothly between OpsPanel and C-mode Live Inspection for delegation sessions', async () => {
    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        missions: [{
          id: 'msn-live', leadAssistantId: 'beta-omp', delegatedByChief: true, kind: 'solo',
          status: 'running', title: 'Review routes', summary: 'Inspect route ownership',
          retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '',
        }],
        delegations: [{
          delegationId: 'del-1', missionId: 'msn-live', targetAssistantId: 'beta-omp',
          targetWorkspaceId: 'ws-beta-omp', sessionId: 'receiving-session-42', turnId: 'turn-1',
          engine: 'acp:omp', status: 'running', title: 'Review routes',
          summary: 'Inspect route ownership', createdAt: '', updatedAt: '',
        }],
      },
    });

    await act(async () => root.render(<SuperAgentScene />));
    expect(container.querySelector('[data-testid="sa-ops-panel"]')).not.toBeNull();

    // Click "看现场" on mission card -> right pane mounts live ChatPane bound to receiving-session-42
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-live-msn-live"]')!.click());
    const livePane = container.querySelector('[data-testid="mock-chat-pane-super-agent-live"]');
    expect(livePane).not.toBeNull();
    expect(livePane?.getAttribute('data-session-id')).toBe('receiving-session-42');

    // Quoting live inspection injects quote banner in Chief left pane
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-quote-btn"]')!.click());
    expect(container.querySelector('[data-testid="sa-quote-banner"]')?.textContent).toContain('Review routes');

    // Full-screen button opens exact receiving session
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="在主会话区全屏打开"]')!.click();
    });
    expect(openBackgroundWorkerSession).toHaveBeenCalledWith('receiving-session-42', 'ws-beta-omp');

    // Back button returns to OpsPanel
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')!.click());
    expect(container.querySelector('[data-testid="sa-ops-panel"]')).not.toBeNull();
  });

  it('handles approval actions and isolates rejected worker steer drafts per worker', async () => {
    const store = useSuperAgentStore.getState();
    const first = await store.dispatchMission({ leadAssistantId: 'alpha', title: 'First task', templateIds: ['researcher'] });
    const second = await store.dispatchMission({ leadAssistantId: 'alpha', title: 'Second task', templateIds: ['researcher'] });
    const overview = useSuperAgentStore.getState().overview!;
    const approval: ApprovalItem = {
      id: 'apr-1', missionId: first.mission.id, workerId: first.workers[0].id,
      leadAssistantId: 'alpha', kind: 'accept_readonly', title: 'Accept research report',
      summary: 'Ready for confirmation', status: 'pending', options: [], createdAt: '',
    };
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        workers: overview.workers.map((w) => ({ ...w, status: 'running' })),
        pendingApprovals: [approval],
      },
    });

    const resolve = vi.spyOn(useSuperAgentStore.getState(), 'resolveApprovals').mockResolvedValueOnce({
      approvedCount: 1, rejectedCount: 0, conflictCount: 0, failedCount: 0, results: [],
    });
    const steer = vi.spyOn(useSuperAgentStore.getState(), 'steerWorker')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await act(async () => root.render(<SuperAgentScene />));

    // Approve single item
    const approvalCard = container.querySelector<HTMLElement>('[data-testid="sa-approval-card-apr-1"]')!;
    expect(approvalCard).not.toBeNull();
    const approveBtn = [...approvalCard.querySelectorAll('button')].find(
      (b) => b.textContent === 'superAgent.mc.acceptNow',
    )!;
    await act(async () => approveBtn.click());
    expect(resolve).toHaveBeenCalledWith({ approvalIds: ['apr-1'], decision: 'approve' });

    // Open worker live pane and verify steer draft isolation on rejected delivery
    act(() => container.querySelector<HTMLButtonElement>(`[data-testid="sa-mission-live-${first.mission.id}"]`)!.click());
    const steerInput = () => container.querySelector<HTMLInputElement>('[data-testid="sa-worker-steer-input"]')!;
    act(() => typeText(steerInput(), 'keep worker one draft'));
    await act(async () => {
      steerInput().form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(notificationService.error).toHaveBeenLastCalledWith('superAgent.mc.steerNotDelivered');
    expect(steerInput().value).toBe('keep worker one draft');

    // Switch to second mission -> draft is isolated
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')!.click());
    act(() => container.querySelector<HTMLButtonElement>(`[data-testid="sa-mission-live-${second.mission.id}"]`)!.click());
    expect(steerInput().value).toBe('');

    // Switch back to first -> draft preserved, cleared once accepted
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')!.click());
    act(() => container.querySelector<HTMLButtonElement>(`[data-testid="sa-mission-live-${first.mission.id}"]`)!.click());
    expect(steerInput().value).toBe('keep worker one draft');
    await act(async () => {
      steerInput().form!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(steer).toHaveBeenNthCalledWith(2, first.workers[0].id, 'keep worker one draft');
    expect(steerInput().value).toBe('');
  });
});
