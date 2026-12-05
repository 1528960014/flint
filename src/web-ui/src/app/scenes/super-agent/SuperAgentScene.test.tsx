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

vi.mock('@/app/components/panels/base/FlexiblePanel', () => ({
  default: ({ content }: { content: { type?: string; title?: string; data?: any } }) => (
    <div
      data-testid="mock-flexible-panel"
      data-panel-type={content?.type ?? ''}
      data-panel-title={content?.title ?? ''}
    >
      {content?.data?.url ?? content?.data?.filePath ?? (typeof content?.data === 'string' ? content.data : '')}
    </div>
  ),
}));

const registeredChatInputs = new Map<string, ChatInputRegistration>();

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
    if (viewId && chatInputRegistration) {
      registeredChatInputs.set(viewId, chatInputRegistration);
    }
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
    registeredChatInputs.clear();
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
      undefined,
      undefined,
      expect.objectContaining({
        foregroundSubmission: true,
      }),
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

  it('keeps minimalist 4-tab layout with unified artifact preview and inline dependency hints', async () => {
    const store = useSuperAgentStore.getState();
    const upstream = await store.dispatchMission({
      leadAssistantId: 'alpha',
      title: 'Build prototype',
      templateIds: ['researcher'],
    });
    const downstream = await store.dispatchMission({
      leadAssistantId: 'beta-std',
      title: 'Verify prototype',
      templateIds: ['researcher'],
    });
    const overview = useSuperAgentStore.getState().overview!;
    const approval: ApprovalItem = {
      id: 'apr-preview',
      missionId: upstream.mission.id,
      workerId: upstream.workers[0].id,
      leadAssistantId: 'alpha',
      kind: 'accept_readonly',
      title: 'Accept prototype report',
      summary: 'Ready for review',
      status: 'pending',
      options: [],
      createdAt: '',
    };

    useSuperAgentStore.setState({
      overview: {
        ...overview,
        missions: overview.missions.map((m) =>
          m.id === upstream.mission.id
            ? {
                ...m,
                artifacts: [
                  {
                    id: 'art-web',
                    kind: 'web',
                    title: 'Prototype Demo',
                    url: 'http://localhost:5173/demo',
                    createdAt: '2026-12-06T00:00:00Z',
                  },
                ],
              }
            : m.id === downstream.mission.id
              ? {
                  ...m,
                  status: 'planned',
                  dependsOnMissionIds: [upstream.mission.id],
                }
              : m,
        ),
        workers: overview.workers.map((w) =>
          w.missionId === downstream.mission.id ? { ...w, status: 'queued' } : w,
        ),
        pendingApprovals: [approval],
      },
    });

    await act(async () => root.render(<SuperAgentScene />));

    // Confirm zero stacked chrome / dot-grid workflow canvas / pulse bar / sticky dock
    expect(container.querySelector('[data-testid="sa-mode-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-pulse-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-approval-dock"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-workflow-pane"]')).toBeNull();

    // Downstream mission displays quiet inline chain hint
    const chainHint = container.querySelector<HTMLElement>(`[data-testid="sa-mission-chain-${downstream.mission.id}"]`);
    expect(chainHint).not.toBeNull();
    expect(chainHint!.textContent).toContain('Build prototype');

    // Clicking preview on approval jumps directly into the unified Preview tab
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-approval-preview-apr-preview"]')!.click();
    });
    expect(container.querySelector('[data-testid="sa-preview-pane"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-preview-approve-btn"]')).not.toBeNull();

    // Pin a custom localhost URL and verify native FlexiblePanel renders browser panel
    const pinInput = container.querySelector<HTMLInputElement>('[data-testid="sa-preview-pin-input"]')!;
    act(() => typeText(pinInput, 'http://localhost:4173/live'));
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-preview-pin-submit"]')!.click();
    });
    const flexPanel = container.querySelector<HTMLElement>('[data-testid="mock-flexible-panel"]')!;
    expect(flexPanel.dataset.panelType).toBe('browser');
    expect(flexPanel.textContent).toContain('http://localhost:4173/live');

    // Quote active artifact to Chief
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-preview-quote-btn"]')!.click();
    });
    expect(container.textContent).toContain('产物：localhost:4173/live');
  });

  it('forwards image attachments and strips inline #img tags on Chief and Live submissions', async () => {
    await act(async () => root.render(<SuperAgentScene />));

    const chiefRegistration = registeredChatInputs.get('super-agent-chief');
    expect(chiefRegistration?.onSubmit).toBeDefined();

    const twoImages = [
      {
        id: 'img-1',
        type: 'image' as const,
        timestamp: Date.now(),
        imageName: 'shot-1.png',
        mimeType: 'image/png',
        fileSize: 1200,
        isLocal: false,
        source: 'clipboard' as const,
        dataUrl: 'data:image/png;base64,AAAA',
      },
      {
        id: 'img-2',
        type: 'image' as const,
        timestamp: Date.now(),
        imageName: 'shot-2.png',
        mimeType: 'image/png',
        fileSize: 1400,
        isLocal: false,
        source: 'clipboard' as const,
        dataUrl: 'data:image/png;base64,BBBB',
      },
    ];

    await act(async () => {
      await chiefRegistration!.onSubmit!({
        text: '#img:shot-1.png #img:shot-2.png 派哈基米修一下输入框',
        displayText: '#img:shot-1.png #img:shot-2.png 派哈基米修一下输入框',
        contexts: twoImages,
        composerPresentation: null,
        workspacePath: '/assistants/chief',
      });
    });

    const sendMock = vi.mocked(flowChatManager.sendMessage);
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [chiefModelMsg, chiefSid, chiefDisplayMsg, , , chiefOptions] = sendMock.mock.calls[0];
    expect(chiefSid).toBe('mock-session-1');
    expect(chiefModelMsg).toContain('派哈基米修一下输入框');
    expect(chiefModelMsg).not.toContain('#img:shot-1.png');
    expect(chiefDisplayMsg).toContain('#img:shot-1.png');
    expect(chiefOptions?.imageContexts).toHaveLength(2);
    expect(chiefOptions?.imageContexts?.[0].data_url).toBe('data:image/png;base64,AAAA');
    expect(chiefOptions?.imageContexts?.[1].data_url).toBe('data:image/png;base64,BBBB');
    expect(chiefOptions?.imageDisplayData).toHaveLength(2);

    // Open assistant Live pane and verify image-only submission is also forwarded
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-team-row-alpha"]')!.click();
    });
    const liveRegistration = registeredChatInputs.get('super-agent-live');
    expect(liveRegistration?.onSubmit).toBeDefined();

    await act(async () => {
      await liveRegistration!.onSubmit!({
        text: '',
        displayText: '',
        contexts: [twoImages[0]],
        composerPresentation: null,
        workspacePath: '/assistants/alpha',
      });
    });

    expect(sendMock).toHaveBeenCalledTimes(2);
    const [, , , , , liveOptions] = sendMock.mock.calls[1];
    expect(liveOptions?.imageContexts).toHaveLength(1);
    expect(liveOptions?.imageContexts?.[0].data_url).toBe('data:image/png;base64,AAAA');
    expect(liveOptions?.imageDisplayData).toHaveLength(1);
  });

  it('supports inline assistant profile editing, linear workflow strip, and 3-line continuity briefing', async () => {
    const store = useSuperAgentStore.getState();
    const step1 = await store.dispatchMission({
      leadAssistantId: 'alpha',
      title: '[实现] 优化全局导航',
      templateIds: ['researcher'],
    });
    const step2 = await store.dispatchMission({
      leadAssistantId: 'beta-std',
      title: '[独立挑刺] 优化全局导航',
      templateIds: ['researcher'],
    });
    const overview = useSuperAgentStore.getState().overview!;
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        missions: overview.missions.map((m) =>
          m.id === step1.mission.id
            ? { ...m, workflowId: 'wf_implement_review_1', status: 'completed' }
            : m.id === step2.mission.id
              ? {
                  ...m,
                  workflowId: 'wf_implement_review_1',
                  dependsOnMissionIds: [step1.mission.id],
                  status: 'running',
                }
              : m,
        ),
        workers: overview.workers.map((w) =>
          w.missionId === step1.mission.id ? { ...w, status: 'completed' } : w,
        ),
      },
    });

    await act(async () => root.render(<SuperAgentScene />));

    // Stage 3: 3-line continuity briefing appears when active/recent work exists
    expect(container.querySelector('[data-testid="sa-continuity-briefing"]')).not.toBeNull();

    // Stage 2: Minimal linear workflow strip groups multi-step workflow and clicks straight into live pane
    const strip = container.querySelector('[data-testid="sa-workflow-strip-wf_implement_review_1"]');
    expect(strip).not.toBeNull();
    expect(strip!.textContent).toContain('实现 + 独立挑刺');
    expect(strip!.textContent).toContain('1/2');

    // Stage 1: Inline profile editor updates specialties/focus/notes
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-team-edit-alpha"]')!.click();
    });
    const editor = container.querySelector<HTMLFormElement>('[data-testid="sa-profile-editor-alpha"]');
    expect(editor).not.toBeNull();
    const inputs = editor!.querySelectorAll<HTMLInputElement>('input[type="text"]');
    expect(inputs).toHaveLength(3);
    act(() => {
      typeText(inputs[0], 'Rust 架构, 性能优化');
      typeText(inputs[1], 'Super Agent');
      typeText(inputs[2], '复杂工程重构优先找他');
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-profile-save-alpha"]')!.click();
    });

    const updatedProfile = useSuperAgentStore
      .getState()
      .overview?.profiles.find((p) => p.assistantId === 'alpha');
    expect(updatedProfile?.specialties).toEqual(['Rust 架构', '性能优化']);
    expect(updatedProfile?.activeFocus).toEqual(['Super Agent']);
    expect(updatedProfile?.notes).toBe('复杂工程重构优先找他');
  });
});
