// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { compile } from 'sass';
import SuperAgentScene from './SuperAgentScene';
import { collectSuperAgentArtifacts } from './superAgentArtifacts';
import { SceneChromeHost, SceneChromeProvider } from '@/app/components/SceneTopBar/SceneChrome';
import { useSuperAgentStore, type ApprovalItem, type SuperAgentOverview } from '@/core/super-agent';
import { notificationService } from '@/shared/notification-system';
import { superAgentApi } from '@/core/super-agent/superAgentApi';
import { openBackgroundWorkerSession } from '@/flow_chat/services/openBackgroundWorkerSession';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import type { AnyFlowItem, FlowTextItem, FlowToolItem } from '@/flow_chat/types/flow-chat';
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

const workspace = vi.hoisted(() => ({
  hasProject: true,
  activeAssistants: undefined as Array<{
    id: string;
    assistantId?: string;
    name: string;
    rootPath: string;
    workspaceKind: string;
    tags?: string[];
    harnessType?: string;
  }> | undefined,
  extraClosedAssistants: [] as Array<{
    id: string;
    assistantId?: string;
    name: string;
    rootPath: string;
    workspaceKind: string;
    tags?: string[];
    harnessType?: string;
  }>,
}));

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
    assistantWorkspacesList: workspace.activeAssistants,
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
      ...workspace.extraClosedAssistants,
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

describe('SuperAgentScene delegation artifact discovery', () => {
  afterEach(() => {
    mockSessions.clear();
    vi.restoreAllMocks();
  });

  async function previewFor(...sessionIds: string[]) {
    const base = await superAgentApi.overview();
    const missions = sessionIds.map(id => ({
      id, leadAssistantId: 'alpha', delegatedByChief: true, title: id, summary: '',
      kind: 'solo' as const, status: 'running' as const, workspacePath: '/project',
      retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '',
    }));
    const delegations = missions.map(m => ({
      delegationId: `dlg-${m.id}`, missionId: m.id, sessionId: m.id, targetAssistantId: 'alpha',
      status: 'running' as const, title: m.title, summary: '', createdAt: '', updatedAt: '',
    }));
    return { ...base, missions, delegations, workers: [], pendingApprovals: [] };
  }

  const collect = (overview: Awaited<ReturnType<typeof previewFor>>) =>
    collectSuperAgentArtifacts({ overview, assistants: [], pinnedItems: [] });
  const text = (content: string): FlowTextItem => ({
    id: 'text', type: 'text', timestamp: 0, status: 'completed', content, isStreaming: false,
  });
  const write = (path: string, result: string): FlowToolItem => ({
    id: path, type: 'tool', timestamp: 0, status: 'completed', toolName: 'Write',
    toolCall: { id: path, input: { path } }, toolResult: { success: true, result },
  });
  const turn = (id: string, ...items: AnyFlowItem[]) => ({ id, modelRounds: [{ items }] });

  it('reuses transcript scans across delegation progress, token samples and changes in other sessions or turns', async () => {
    const overview = await previewFor('one', 'two');
    const readText = vi.fn(() => 'Preview http://localhost:4173/one');
    const readResult = vi.fn(() => 'Server: http://localhost:4173/tool');
    const tool = write('demo.html', '');
    tool.toolResult = { success: true, get result() { return readResult(); } };
    const first = turn('first', { ...text(''), get content() { return readText(); } }, tool);
    const tail = turn('tail', text('still running'));
    const readOther = vi.fn(() => 'Other http://localhost:4173/two');
    mockSessions.set('one', { dialogTurns: [first, tail] });
    mockSessions.set('two', { dialogTurns: [turn('first', { ...text(''), get content() { return readOther(); } })] });

    expect(collect(overview).map(a => a.url ?? a.filePath)).toEqual([
      'http://localhost:4173/one', 'http://localhost:4173/tool', '/project/demo.html', 'http://localhost:4173/two',
    ]);
    for (const spy of [readText, readResult, readOther]) {
      expect(spy).toHaveBeenCalled();
      spy.mockClear();
    }

    const progress = {
      ...overview,
      delegations: overview.delegations.map(d => ({ ...d, progress: { inputTokens: 800 }, updatedAt: 'later' })),
    };
    // Only raw discoveries are cached: the current delegation still owns their labels/timestamps.
    expect(collect(progress)[0].updatedAt).toBe('later');
    const metered = { ...first, tokenUsage: { totalTokens: 900 } };
    mockSessions.set('one', { dialogTurns: [metered, tail] });
    expect(collect(progress)).toHaveLength(4);

    // A round-level token sample also replaces the round wrapper but not its items.
    const sampled = { ...metered, modelRounds: metered.modelRounds.map(r => ({ ...r, tokenDetails: { output: 30 } })) };
    mockSessions.set('one', { dialogTurns: [sampled, turn('tail', text('http://localhost:4173/new'))] });
    expect(collect(progress).map(a => a.url)).toContain('http://localhost:4173/new');
    for (const spy of [readText, readResult, readOther]) expect(spy).not.toHaveBeenCalled();
  });

  it('invalidates same-ID, same-length edits, removals and replacement sessions without leaking old targets', async () => {
    const overview = await previewFor('delegated');
    const artifactTargets = () => collect(overview).map(a => a.url ?? a.filePath);
    const put = (...items: AnyFlowItem[]) => mockSessions.set('delegated', { dialogTurns: [turn('t', ...items)] });
    const tool = write('one.md', 'http://localhost:4173/raw');
    put(text('http://localhost:4173/aaa'), {
      ...tool, toolResult: { ...tool.toolResult!, resultForAssistant: 'http://localhost:4173/old' },
    });
    expect(artifactTargets()).toEqual(['http://localhost:4173/aaa', 'http://localhost:4173/old', '/project/one.md']);

    put(text('http://localhost:4173/bbb'), { ...tool, toolCall: { ...tool.toolCall, input: { path: 'two.md' } } });
    expect(artifactTargets()).toEqual(['http://localhost:4173/bbb', 'http://localhost:4173/raw', '/project/two.md']);
    put({ ...tool, toolName: 'Search', toolResult: undefined });
    expect(artifactTargets()).toEqual([]);

    mockSessions.delete('delegated');
    expect(artifactTargets()).toEqual([]);
    // A newly hydrated session (including another device) may have all the same IDs.
    put(text('http://localhost:4173/peer'));
    expect(artifactTargets()).toEqual(['http://localhost:4173/peer']);
  });

  it('drops reserved hosts in text and tool output before the URL cap, without rejecting real dev URLs', async () => {
    const overview = await previewFor('filter');
    const allowed = ['http://localhost:4173/app', 'http://127.0.0.1:5173/app', 'https://notexample.com/preview.test/page'];
    const placeholders = [
      'https://preview.test/aaa', 'https://localhost.test/a', 'http://host.example/b',
      'https://x.invalid/c', 'http://example.com', 'https://sub.EXAMPLE.ORG:8443/d', 'https://example.net/e',
    ];
    mockSessions.set('filter', { dialogTurns: [turn('t',
      text([...allowed, ...placeholders.slice(0, 3)].join(' ')),
      write('notes.md', placeholders.slice(3).join(' ')),
    )] });
    expect(collect(overview).map(a => a.url ?? a.filePath))
      .toEqual([...allowed, '/project/notes.md']);
  });

  it('deduplicates across turns before applying limits and drops discoveries that roll out of the eight-turn window', async () => {
    const overview = await previewFor('window');
    const url = (i: number) => `http://localhost:4173/u${i}`;
    const outputs = Array.from({ length: 11 }, (_, i) => write(`${i}.md`, i < 7 ? url(i) : ''));
    const turns = [turn('first', ...outputs), ...Array.from({ length: 6 }, (_, i) => turn(`empty-${i}`)), turn('repeat', outputs[0])];
    mockSessions.set('window', { dialogTurns: turns });
    const initial = collect(overview);
    expect(initial.flatMap(a => a.url ?? [])).toEqual(Array.from({ length: 6 }, (_, i) => url(i + 1)));
    expect(initial.flatMap(a => a.filePath ?? [])).toEqual(Array.from({ length: 10 }, (_, i) => `/project/${i + 1}.md`));

    mockSessions.set('window', { dialogTurns: [...turns, turn('new', text(url(7)))] });
    expect(collect(overview).map(a => a.url ?? a.filePath)).toEqual([url(0), url(7), '/project/0.md']);
    mockSessions.set('window', { dialogTurns: turns.slice(1, -1) }); // rollback drops the repeated file too
    expect(collect(overview)).toEqual([]);
  });
});

describe('SuperAgentScene (v2 A+C Workbench)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    mockSessions.clear();
    registeredChatInputs.clear();
    workspace.hasProject = true;
    workspace.activeAssistants = undefined;
    workspace.extraClosedAssistants = [];
    vi.clearAllMocks();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    useSuperAgentStore.setState({
      overview: null,
      progressByDelegation: {},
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

  function selectExecutionField(scope: Element, name: string, value: string) {
    const select = scope.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function switchToListView() {
    const listBtn = container.querySelector<HTMLButtonElement>('[data-testid="sa-workbench-view-list"]');
    if (listBtn) {
      act(() => listBtn.click());
    }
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

    // Left Chief ChatPane & right OpsPanel (default Mission Canvas) are both present
    expect(container.querySelector('[data-testid="mock-chat-pane-super-agent-chief"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-ops-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-mission-canvas"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-chief-empty-state"]')).not.toBeNull();

    // Switch to list view to inspect full team roster rows
    switchToListView();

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
    act(() => typeText(delegatePath, 'C:\\Workspaces\\demo'));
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
        workspacePath: 'C:\\Workspaces\\demo',
        templateIds: [],
      }),
    );

    // Explicit L1->L0 dispatch modal still blocks write templates when no Git project is open, but allows readonly researcher
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')?.click());
    switchToListView();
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

  it('refreshes canvas, list and Live progress and reuses detail settings for an explicitly submitted playbook', async () => {
    const base = await superAgentApi.overview();
    const mission = {
      id: 'msn-observe', leadAssistantId: 'alpha', delegatedByChief: true, kind: 'solo' as const,
      status: 'running' as const, title: 'Inspect changes', summary: '', retryCount: 0, maxRetries: 2,
      createdAt: '2026-12-08T10:00:00Z', updatedAt: '2026-12-08T10:01:00Z',
    };
    const d = {
      delegationId: 'dlg-observe', missionId: mission.id, targetAssistantId: 'alpha',
      sessionId: 's-observe', turnId: 't-observe', status: 'running' as const, title: mission.title, summary: '',
      reasoningEffort: 'high', serviceTier: 'priority', fastMode: false, presetId: 'code',
      createdAt: mission.createdAt, updatedAt: mission.updatedAt,
      progress: { roundIndex: 4, lastToolName: 'Read', phase: 'tool' as const },
    };
    const snapshot = { ...base, missions: [mission], delegations: [d] };
    useSuperAgentStore.setState({ overview: snapshot });
    const updated = vi.spyOn(superAgentApi, 'listenUpdated').mockReturnValue(() => {});
    const fetchOverview = vi.spyOn(superAgentApi, 'overview').mockResolvedValue({
      ...snapshot, delegations: [{ ...d, progress: { ...d.progress, roundIndex: 5, lastToolName: 'Grep', inputTokens: 800, cachedTokens: 600 } }],
    });
    const dispatch = vi.spyOn(useSuperAgentStore.getState(), 'dispatchMission')
      .mockResolvedValueOnce({ mission: { ...mission, id: 'implementation' }, workers: [] })
      .mockResolvedValueOnce({ mission: { ...mission, id: 'review' }, workers: [] });
    await act(async () => root.render(<SuperAgentScene />));
    const node = () => container.querySelector('[data-testid="sa-mc-node-mission:msn-observe"] .sa2-progress');
    expect(node()?.textContent).toContain('Read');
    const delta = {
      kind: 'delegation_progress', missionId: mission.id, delegationId: d.delegationId,
      sessionId: d.sessionId, turnId: d.turnId, clearedStall: false, updatedAt: '2026-12-08T10:02:00Z',
      progress: { roundIndex: 5, lastToolName: 'Grep', phase: 'tool', inputTokens: 800, cachedTokens: 600 },
    };
    act(() => updated.mock.calls[0][0](delta));
    act(() => updated.mock.calls[0][0]({ ...delta, updatedAt: d.updatedAt, progress: d.progress }));
    expect(fetchOverview).not.toHaveBeenCalled();
    expect(node()?.textContent).toContain('Grep');
    switchToListView();
    expect(container.querySelector('[data-testid="sa-mission-card-msn-observe"] .sa2-progress')?.textContent).toContain('Grep');

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-live-msn-observe"]')!.click());
    const live = container.querySelector('[data-testid="sa-live-pane"]')!;
    expect(live.querySelector('.sa2-progress')?.textContent).toContain('Grep');
    act(() => live.querySelector<HTMLElement>('.sa2-execution summary')!.click());
    act(() => live.querySelector<HTMLButtonElement>('.sa2-execution button')!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!.value).toBe('high');
    expect(dialog.querySelector<HTMLSelectElement>('[name="fastMode"]')!.value).toBe('false');
    expect(dispatch).not.toHaveBeenCalled();
    act(() => dialog.querySelector<HTMLButtonElement>('[data-testid="sa-playbook-implement_review"]')!.click());
    act(() => {
      selectExecutionField(dialog, 'reasoningEffort', 'max');
      typeText(dialog.querySelector('[data-testid="sa-dispatch-title-input"]')!, 'Check follow-up');
    });
    await act(async () => dialog.querySelector<HTMLButtonElement>('[data-testid="sa-dispatch-submit-btn"]')!.click());
    expect(dispatch).toHaveBeenCalledTimes(2);
    for (const [request] of dispatch.mock.calls) {
      expect(request).toMatchObject({ callerTier: 'chief', reasoningEffort: 'max', serviceTier: 'priority', fastMode: false, presetId: 'code' });
    }
    expect(dispatch.mock.calls[1][0]).toMatchObject({ templateIds: ['researcher'], dependsOnMissionIds: ['implementation'] });
  });

  it('surfaces active background jobs across canvas, list, live pane and the alerts board', async () => {
    const base = await superAgentApi.overview();
    const mission = {
      id: 'msn-bgjob', leadAssistantId: 'alpha', delegatedByChief: true, kind: 'solo' as const,
      status: 'running' as const, title: 'Gate check', summary: '', retryCount: 0, maxRetries: 2,
      createdAt: '2026-12-08T10:00:00Z', updatedAt: '2026-12-08T10:01:00Z',
    };
    const d = {
      delegationId: 'dlg-bgjob', missionId: mission.id, targetAssistantId: 'alpha',
      status: 'running' as const, title: mission.title, summary: '',
      createdAt: mission.createdAt, updatedAt: mission.updatedAt,
      progress: { roundIndex: 2, wakeCount: 2 },
      activeJobs: [{
        jobId: 'job-7', title: 'cargo test', status: 'running', startedAt: '2026-12-08T10:00:30Z',
        cwd: 'C:\\Workspaces\\demo', lastOutputLine: 'test result: FAILED. 1 failed',
        silentSecs: 185, stalled: true,
      }],
    };
    const bgAlert = {
      id: 'alt_bg_1', kind: 'stalled_bg_job' as const, dedupKey: 'stalled_bg_job:dlg-bgjob:job-7',
      severity: 'warning', title: 'Background job stalled: cargo test',
      summary: 'Delegation dlg-bgjob background job job-7 has had no output for 185s.',
      relatedAssistantIds: [] as string[], relatedItemIds: [] as string[], requiresUserApproval: false,
      draftAction: {
        action: 'inspect_bg_job', delegationId: 'dlg-bgjob', jobId: 'job-7',
        jobTitle: 'cargo test', silentSecs: 185,
      },
      status: 'active' as const,
      createdAt: '2026-12-08T10:04:00Z', cooldownUntil: '2026-12-08T10:05:00Z',
    };
    const snapshot = { ...base, missions: [mission], delegations: [d], activeAlerts: [bgAlert] };
    useSuperAgentStore.setState({ overview: snapshot });
    await act(async () => root.render(<SuperAgentScene />));

    // Canvas node shows the compact job tail with the yellow silent badge
    const node = () => container.querySelector('[data-testid="sa-mc-node-mission:msn-bgjob"]');
    expect(node()?.querySelector('[data-testid="sa-jobline"]')?.textContent).toContain('cargo test');
    expect(node()?.querySelector('.sa2-jobline__stall')).not.toBeNull();

    // List rows reuse the same restrained summary
    switchToListView();
    const card = () => container.querySelector('[data-testid="sa-mission-card-msn-bgjob"]');
    expect(card()?.querySelector('[data-testid="sa-jobline"]')?.textContent).toContain('test result: FAILED');

    // Live pane gains the full active-job strip: title, cwd, status and tail
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-live-msn-bgjob"]')!.click());
    const strip = container.querySelector('[data-testid="sa-active-jobs"]')!;
    expect(strip.textContent).toContain('cargo test');
    expect(strip.textContent).toContain('C:\\Workspaces\\demo');
    expect(strip.querySelector('.sa2-active-job__tail')?.textContent).toContain('test result: FAILED');

    // The stalled_bg_job alert card renders structured meta and dismisses in one click
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-tab-alerts"]')!.click());
    const alertMeta = container.querySelector('[data-testid="sa-alert-bgjob-alt_bg_1"]')!;
    expect(alertMeta.textContent).toContain('cargo test');
    expect(container.querySelector('[data-testid="sa-alert-dismiss-alt_bg_1"]')).not.toBeNull();
    const dismiss = vi.spyOn(superAgentApi, 'dismissAlert').mockResolvedValue({ updated: true });
    vi.spyOn(superAgentApi, 'overview').mockResolvedValue(snapshot);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="sa-alert-dismiss-alt_bg_1"]')!.click());
    expect(dismiss).toHaveBeenCalledWith(expect.objectContaining({ alertId: 'alt_bg_1' }));
  });

  it('guards queued edits by host support and handles a claim racing the save', async () => {
    const base = await superAgentApi.overview();
    const mission = { id: 'pending', leadAssistantId: 'alpha', title: 'Review', summary: '', kind: 'solo' as const,
      status: 'planned' as const, delegatedByChief: true, retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '' };
    const delegation = { delegationId: 'dlg-pending', missionId: 'pending', targetAssistantId: 'alpha',
      title: 'Review', summary: '', status: 'queued' as const, reasoningEffort: 'low', createdAt: '', updatedAt: '' };
    const overview = { ...base, missions: [mission], delegations: [delegation] };
    useSuperAgentStore.setState({ overview });
    const update = vi.spyOn(superAgentApi, 'updateQueuedExecution').mockResolvedValue({ updated: false });
    await act(async () => root.render(<SuperAgentScene />));
    act(() => container.querySelector<HTMLElement>('[data-testid="sa-mc-node-mission:pending"]')!.click());
    const settings = () => container.querySelector<HTMLElement>('[data-testid="sa-canvas-live-inspector"] .sa2-execution')!;
    expect(settings().querySelector('select')).toBeNull(); // legacy host

    act(() => useSuperAgentStore.setState({ overview: { ...overview, supportsQueuedExecutionEdits: true } }));
    act(() => settings().querySelector('summary')!.click());
    act(() => {
      selectExecutionField(settings(), 'reasoningEffort', 'max');
      selectExecutionField(settings(), 'fastMode', 'false');
    });
    vi.spyOn(superAgentApi, 'overview').mockResolvedValue({
      ...overview, supportsQueuedExecutionEdits: true, delegations: [{ ...delegation, status: 'starting' }],
    });
    await act(async () => settings().querySelector<HTMLButtonElement>(':scope > button')!.click());
    expect(update).toHaveBeenCalledWith({
      delegationId: 'dlg-pending', expected: expect.objectContaining({ reasoningEffort: 'low', fastMode: undefined }),
      execution: expect.objectContaining({ reasoningEffort: 'max', fastMode: false }),
    });
    expect(notificationService.warning).toHaveBeenCalledWith('superAgent.execution.queuedConflict');
    expect(settings().querySelector('select')).toBeNull();
  });

  it.each(['redo', 'send-back'])('requires a real reason for list %s before contacting the API', async (kind) => {
    const overview = await superAgentApi.overview();
    const mission = {
      id: 'review-1', leadAssistantId: 'alpha', delegatedByChief: true, kind: 'solo' as const,
      status: 'running' as const, title: 'Review', summary: 'Check the change', reviewOfMissionId: 'impl-1',
      retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '2026-12-05T07:32:00Z',
    };
    const snapshot = { ...overview, missions: [mission], delegations: [], workers: [], workflowDrafts: [] };
    vi.spyOn(superAgentApi, 'overview').mockResolvedValue(snapshot);
    useSuperAgentStore.setState({ overview: snapshot });
    const redo = vi.spyOn(superAgentApi, 'redoMission').mockResolvedValue({ mission, workers: [] });
    const sendBack = vi.spyOn(superAgentApi, 'sendBackMission').mockResolvedValue({
      bouncedToMissionId: 'impl-1', sendBackCount: 1, workflowRound: 2, circuitBroken: false, message: '',
    });
    await act(async () => root.render(<SuperAgentScene />));
    switchToListView();
    act(() => container.querySelector<HTMLButtonElement>(`[data-testid="sa-mission-${kind}-review-1"]`)!.click());
    const prefix = kind === 'redo' ? 'sa-mission-redo' : 'sa-mc-send-back';
    const field = document.body.querySelector<HTMLTextAreaElement>(`[data-testid="${prefix}-reason"]`)!;
    const submit = document.body.querySelector<HTMLButtonElement>(`[data-testid="${prefix}-submit"]`)!;
    expect(field.closest('[role="dialog"]')).not.toBeNull();
    expect(submit.disabled).toBe(true);
    const enter = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    enter('   ');
    expect(submit.disabled).toBe(true);
    act(() => { field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(redo).not.toHaveBeenCalled();
    expect(sendBack).not.toHaveBeenCalled();
    enter('  Missing regression coverage  ');
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    if (kind === 'redo') {
      expect(redo).toHaveBeenCalledWith(expect.objectContaining({
        missionId: mission.id, discardReason: 'Missing regression coverage', resetVerifyRounds: true,
      }));
      expect(sendBack).not.toHaveBeenCalled();
    } else {
      expect(sendBack).toHaveBeenCalledWith({ missionId: mission.id, reason: 'Missing regression coverage' });
      expect(redo).not.toHaveBeenCalled();
    }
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
            workspacePath: 'C:\\Workspaces\\demo', retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '2026-12-05T07:32:00Z',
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
            reasoningEffort: 'max', serviceTier: 'flex', fastMode: false, presetId: 'freehand',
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

    const list = useSuperAgentStore.getState().overview!;
    useSuperAgentStore.setState({ overview: {
      ...list, historyTotals: { missions: 250, workers: 0, delegations: 250 },
      missions: list.missions.map(m => ({ ...m, summary: 'Fix … details' })),
    } });
    const detail = vi.spyOn(superAgentApi, 'overview').mockResolvedValue(list);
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
    switchToListView();

    // Cancel running mission directly from card
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-cancel-msn-running"]')!.click();
    });
    expect(cancelSpy).toHaveBeenCalledWith('msn-running');

    // Retry failed mission directly from card
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-retry-msn-failed"]')!.click();
    });
    expect(detail).toHaveBeenCalledWith('msn-failed');
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        callerTier: 'chief',
        leadAssistantId: 'alpha',
        title: 'Failed prototype task',
        summary: 'Fix layout details',
        reasoningEffort: 'max', serviceTier: 'flex', fastMode: false, presetId: 'freehand',
        workspacePath: 'C:\\Workspaces\\demo',
      }),
    );

    // Back to ops panel, then clear failed history & restore
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')!.click());
    switchToListView();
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
    switchToListView();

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

    // Approve single item directly from the floating canvas approval HUD
    const approvalCard = container.querySelector<HTMLElement>('[data-testid="sa-approval-card-apr-1"]')!;
    expect(approvalCard).not.toBeNull();
    const approveBtn = approvalCard.querySelector<HTMLButtonElement>('[data-testid="sa-canvas-approval-approve"]')!;
    expect(approveBtn).not.toBeNull();
    await act(async () => approveBtn.click());
    expect(resolve).toHaveBeenCalledWith({ approvalIds: ['apr-1'], decision: 'approve' });

    // Open worker live pane and verify steer draft isolation on rejected delivery
    switchToListView();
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

  it('protects all three preview control rows above the scroller and shows clean titles throughout the preview', async () => {
    const base = await superAgentApi.overview();
    const record = {
      id: 'audit', title: '\uFFFD,ts\u0003', summary: '## Lifecycle audit\nRemoved two listeners.',
      leadAssistantId: 'alpha', delegatedByChief: true, kind: 'solo' as const, status: 'completed' as const,
      retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '',
    };
    useSuperAgentStore.setState({ overview: {
      ...base, workers: [], pendingApprovals: [], delegations: [],
      missions: [record, { ...record, id: 'review', leadAssistantId: 'beta-std', title: 'Review' },
        { ...record, id: 'noise', summary: '⚠ NOT_FOUND (code 404): Requested entity was not found.' }],
    } });
    await act(async () => root.render(<SuperAgentScene />));
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-tab-preview"]')!.click());
    const rail = container.querySelector('.sa2-preview-rail')!;
    const [form, kinds, owners, list] = Array.from(rail.children);
    expect(form.querySelector('input')).not.toBeNull();
    expect(kinds.querySelector('[data-testid="sa-preview-filter-all"]')).not.toBeNull();
    expect(owners.querySelector('[data-testid="sa-preview-assistant-alpha"]')).not.toBeNull();
    expect(list.getAttribute('role')).toBe('listbox');

    const sheet = document.createElement('style');
    sheet.textContent = compile(resolve(__dirname, 'SuperAgentScene.scss')).css;
    document.head.appendChild(sheet);
    try {
      expect(parseFloat(getComputedStyle(rail).gap)).toBeGreaterThan(0);
      for (const row of [form, kinds, owners]) expect(getComputedStyle(row).flexShrink).toBe('0');
      expect(getComputedStyle(kinds).flexWrap).toBe('wrap');
      expect(getComputedStyle(list).minHeight).toBe('0px');
      expect(getComputedStyle(list).overflowY).toBe('auto');
    } finally {
      sheet.remove();
    }

    const reports = kinds.querySelector<HTMLButtonElement>('[data-testid="sa-preview-filter-report"]')!;
    act(() => reports.click());
    expect(reports.getAttribute('aria-pressed')).toBe('true');
    expect(list.querySelectorAll('[role="option"]')).toHaveLength(2);
    expect(list.querySelector('.sa2-preview-item__title')?.textContent).toBe('Lifecycle audit');
    expect(container.querySelector('.sa2-preview-stage-title-row strong')?.textContent).toBe('Lifecycle audit');
    expect(container.querySelector('[data-testid="mock-flexible-panel"]')?.textContent).toMatch(/^# Lifecycle audit\n/);

    // Explicit user intent bypasses discovery exclusions and the previous kind filter.
    act(() => typeText(form.querySelector('input')!, 'https://preview.test/aaa'));
    act(() => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    const panel = container.querySelector<HTMLElement>('[data-testid="mock-flexible-panel"]')!;
    expect(panel.dataset.panelType).toBe('browser');
    expect(panel.textContent).toBe('https://preview.test/aaa');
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

    // Downstream mission displays quiet inline chain hint in list view
    switchToListView();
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
    switchToListView();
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

    // Stage 2: Minimal linear workflow strip groups multi-step workflow and clicks straight into live pane (list view)
    switchToListView();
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

  it('hoists scene actions into the unified shell SceneTopBar and removes duplicate sa2-topbar when hosted in SceneChromeProvider', async () => {
    await act(async () =>
      root.render(
        <SceneChromeProvider activeSceneId="super-agent">
          <SceneChromeHost sceneId="super-agent" data-testid="shell-top-actions" />
          <SuperAgentScene />
        </SceneChromeProvider>,
      ),
    );

    expect(container.querySelector('.sa2-topbar')).toBeNull();
    const host = container.querySelector('[data-testid="shell-top-actions"]')!;
    expect(host.querySelector('[data-testid="sa-brand-home-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sa-new-chat-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sa-patrol-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sa-open-dispatch-btn"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="sa-chief-settings-btn"]')).not.toBeNull();
  });

  it('closes the interrupted mission lifecycle across board cards, filters, bulk clear, and live pane', async () => {
    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        missions: [
          {
            id: 'msn-interrupted',
            leadAssistantId: 'alpha',
            delegatedByChief: true,
            kind: 'solo',
            status: 'interrupted',
            title: 'Interrupted migration task',
            summary: 'Resume schema migration',
            workspacePath: 'C:\\Workspaces\\repo',
            retryCount: 0,
            maxRetries: 2,
            createdAt: '',
            updatedAt: '2026-12-06T08:00:00Z',
          },
          {
            id: 'msn-ok',
            leadAssistantId: 'beta-std',
            delegatedByChief: true,
            kind: 'solo',
            status: 'completed',
            title: 'Completed task',
            summary: 'All green',
            retryCount: 0,
            maxRetries: 2,
            createdAt: '',
            updatedAt: '2026-12-06T07:50:00Z',
          },
        ],
        delegations: [
          {
            delegationId: 'dlg-interrupted',
            missionId: 'msn-interrupted',
            targetAssistantId: 'alpha',
            status: 'interrupted',
            title: 'Interrupted migration task',
            summary: 'Resume schema migration',
            lastReport: 'Host exited before the receiving turn settled',
            createdAt: '',
            updatedAt: '2026-12-06T08:00:00Z',
          },
          {
            delegationId: 'dlg-ok',
            missionId: 'msn-ok',
            targetAssistantId: 'beta-std',
            status: 'completed',
            title: 'Completed task',
            summary: 'All green',
            createdAt: '',
            updatedAt: '2026-12-06T07:50:00Z',
          },
        ],
      },
    });

    const cancelSpy = vi.spyOn(useSuperAgentStore.getState(), 'cancelMission').mockResolvedValue({
      cancelledWorkerIds: ['dlg-interrupted'],
    });
    const dispatchSpy = vi.spyOn(useSuperAgentStore.getState(), 'dispatchMission').mockResolvedValue({
      mission: {
        id: 'msn-retried-int',
        leadAssistantId: 'alpha',
        delegatedByChief: true,
        kind: 'solo',
        status: 'running',
        title: 'Interrupted migration task',
        summary: 'Resume schema migration',
        retryCount: 0,
        maxRetries: 2,
        createdAt: '',
        updatedAt: '',
      },
      workers: [],
    });

    await act(async () => root.render(<SuperAgentScene />));
    switchToListView();

    // Interrupted card appears under the "失败/中断" filter and exposes Retry, Close/Archive, and Hide
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-filter-failed"]')!.click());
    expect(container.querySelector('[data-testid="sa-mission-card-msn-interrupted"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-mission-card-msn-ok"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-mission-retry-msn-interrupted"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-mission-cancel-msn-interrupted"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-mission-hide-msn-interrupted"]')).not.toBeNull();

    // Open live pane for the interrupted mission -> retry & close/archive are both available
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-live-msn-interrupted"]')!.click());
    expect(container.querySelector('[data-testid="sa-live-header-retry-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-live-cancel-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-live-retry-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-live-archive-btn"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-live-archive-btn"]')!.click();
    });
    expect(cancelSpy).toHaveBeenCalledWith('msn-interrupted');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-live-retry-btn"]')!.click();
    });
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        callerTier: 'chief',
        leadAssistantId: 'alpha',
        title: 'Interrupted migration task',
        workspacePath: 'C:\\Workspaces\\repo',
      }),
    );

    // Back to board -> bulk clear includes interrupted missions and hides them cleanly
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')!.click());
    switchToListView();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-clear-failed-btn"]')!.click());
    expect(container.querySelector('[data-testid="sa-mission-card-msn-interrupted"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-restore-hidden-btn"]')).not.toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-restore-hidden-btn"]')!.click());
    expect(container.querySelector('[data-testid="sa-mission-card-msn-interrupted"]')).not.toBeNull();
  });

  it('surfaces a sticky approval dock outside the board tab and filters preview artifacts by assistant', async () => {
    const overview = await superAgentApi.overview();
    const apr1: ApprovalItem = {
      id: 'apr-dock-1',
      missionId: 'msn-alpha',
      workerId: 'wrk-alpha',
      leadAssistantId: 'alpha',
      kind: 'merge_worktree',
      title: 'Merge navbar polish',
      summary: '2 files changed',
      status: 'pending',
      options: [],
      createdAt: '2026-12-06T08:10:00Z',
    };
    const apr2: ApprovalItem = {
      id: 'apr-dock-2',
      missionId: 'msn-beta',
      workerId: 'wrk-beta',
      leadAssistantId: 'beta-std',
      kind: 'accept_readonly',
      title: 'Accept benchmark notes',
      summary: 'Benchmarks complete',
      status: 'pending',
      options: [],
      createdAt: '2026-12-06T08:12:00Z',
    };

    useSuperAgentStore.setState({
      overview: {
        ...overview,
        missions: [
          {
            id: 'msn-alpha',
            leadAssistantId: 'alpha',
            delegatedByChief: true,
            kind: 'solo',
            status: 'needs_approval',
            title: 'Navbar polish',
            summary: 'Alpha summary',
            artifacts: [
              { id: 'a1', kind: 'web', title: 'Alpha Demo', url: 'http://localhost:5173/alpha', createdAt: '' },
            ],
            retryCount: 0,
            maxRetries: 2,
            createdAt: '',
            updatedAt: '2026-12-06T08:10:00Z',
          },
          {
            id: 'msn-beta',
            leadAssistantId: 'beta-std',
            delegatedByChief: true,
            kind: 'solo',
            status: 'needs_approval',
            title: 'Benchmark notes',
            summary: 'Beta summary',
            artifacts: [
              { id: 'b1', kind: 'web', title: 'Beta Demo', url: 'http://localhost:5173/beta', createdAt: '' },
            ],
            retryCount: 0,
            maxRetries: 2,
            createdAt: '',
            updatedAt: '2026-12-06T08:12:00Z',
          },
        ],
        pendingApprovals: [apr1, apr2],
      },
    });

    const resolveSpy = vi.spyOn(useSuperAgentStore.getState(), 'resolveApprovals').mockResolvedValueOnce({
      approvedCount: 1,
      rejectedCount: 0,
      conflictCount: 0,
      failedCount: 0,
      results: [],
    });

    await act(async () => root.render(<SuperAgentScene />));

    // Zero sticky dock on Board tab (approvals are already visible inline)
    expect(container.querySelector('[data-testid="sa-approval-dock"]')).toBeNull();

    // Switch to Preview tab -> sticky approval dock appears with count, first title, preview, merge, and view-all
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-tab-preview"]')!.click());
    const dock = container.querySelector('[data-testid="sa-approval-dock"]');
    expect(dock).not.toBeNull();
    expect(dock!.textContent).toContain('2 项待拍板');
    expect(dock!.textContent).toContain('Merge navbar polish');
    expect(container.querySelector('[data-testid="sa-approval-dock-preview"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-approval-dock-approve"]')?.textContent).toContain('合并');
    expect(container.querySelector('[data-testid="sa-approval-dock-all"]')).not.toBeNull();

    // Preview rail renders assistant filter when artifacts span >= 2 assistants
    expect(container.querySelector('[data-testid="sa-preview-assistant-filters"]')).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-preview-assistant-alpha"]')!.click());
    expect(container.querySelector('[data-testid="sa-preview-item-mission-artifact:msn-alpha:a1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-preview-item-mission-artifact:msn-beta:b1"]')).toBeNull();

    // One-click clear restores both assistants' artifacts
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-preview-assistant-clear"]')!.click());
    expect(container.querySelector('[data-testid="sa-preview-item-mission-artifact:msn-beta:b1"]')).not.toBeNull();

    // Quick approve from sticky dock resolves the first pending approval
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-approval-dock-approve"]')!.click();
    });
    expect(resolveSpy).toHaveBeenCalledWith({ approvalIds: ['apr-dock-1'], decision: 'approve' });

    // Clicking "查看全部" returns to Board tab and unmounts the dock
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-approval-dock-all"]')!.click());
    expect(container.querySelector('[data-testid="sa-approval-dock"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-approvals-section"]')).not.toBeNull();

    // Opening Live pane also shows the sticky approval dock while approvals exist
    switchToListView();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-team-row-alpha"]')!.click());
    expect(container.querySelector('[data-testid="sa-live-pane"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-approval-dock"]')).not.toBeNull();

    // Clearing pending approvals removes the dock completely (zero placeholder)
    await act(async () => {
      const current = useSuperAgentStore.getState().overview!;
      useSuperAgentStore.setState({ overview: { ...current, pendingApprovals: [] } });
    });
    expect(container.querySelector('[data-testid="sa-approval-dock"]')).toBeNull();
  });

  it('renders a compact board-only team presence strip that filters missions and jumps to live/preview', async () => {
    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        missions: [
          {
            id: 'msn-team-a',
            leadAssistantId: 'alpha',
            delegatedByChief: true,
            kind: 'solo',
            status: 'running',
            title: 'Alpha live task',
            summary: 'Working on alpha',
            artifacts: [
              { id: 'art-a', kind: 'web', title: 'Alpha Preview', url: 'http://localhost:5173/a', createdAt: '' },
            ],
            retryCount: 0,
            maxRetries: 2,
            createdAt: '',
            updatedAt: '2026-12-06T08:15:00Z',
          },
          {
            id: 'msn-team-b',
            leadAssistantId: 'beta-omp',
            delegatedByChief: true,
            kind: 'solo',
            status: 'completed',
            title: 'Beta completed task',
            summary: 'Done by beta',
            retryCount: 0,
            maxRetries: 2,
            createdAt: '',
            updatedAt: '2026-12-06T08:10:00Z',
          },
        ],
      },
    });

    await act(async () => root.render(<SuperAgentScene />));

    // Presence strip appears inside Board tab above canvas/missions
    const strip = container.querySelector('[data-testid="sa-team-presence-strip"]');
    expect(strip).not.toBeNull();
    switchToListView();
    expect(container.querySelector('[data-testid="sa-mission-card-msn-team-a"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-mission-card-msn-team-b"]')).not.toBeNull();

    // Click Alpha pill -> filters mission stream to Alpha only
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-team-presence-alpha"]')!.click());
    expect(container.querySelector('[data-testid="sa-mission-card-msn-team-a"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-mission-card-msn-team-b"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-missions-assistant-scope"]')?.textContent).toContain('Alpha');

    // Quick jump to Alpha's filtered preview
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-team-presence-preview-btn"]')!.click());
    expect(container.querySelector('[data-testid="sa-preview-pane"]')).not.toBeNull();
    // The canvas is kept alive behind the preview pane: the strip must still be
    // mounted but hidden inside a keep-alive slot, never visible.
    const hiddenStrip = container.querySelector('[data-testid="sa-team-presence-strip"]');
    expect(hiddenStrip).not.toBeNull();
    expect(hiddenStrip!.closest('[hidden]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-preview-assistant-filters"]')).not.toBeNull();

    // Back to board, filter Alpha, then jump directly to Alpha live pane
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-tab-board"]')!.click());
    expect(container.querySelector('[data-testid="sa-team-presence-strip"]')).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-team-presence-live-btn"]')!.click());
    expect(container.querySelector('[data-testid="sa-live-pane"]')).not.toBeNull();
    // Live pane sits on top while the canvas stays mounted inside a hidden keep-alive slot.
    const stripBehindLive = container.querySelector('[data-testid="sa-team-presence-strip"]');
    expect(stripBehindLive).not.toBeNull();
    expect(stripBehindLive!.closest('[hidden]')).not.toBeNull();
  });

  it('keeps Chief draft session and chatInputRegistration stable across overview refreshes during a new chat', async () => {
    const overview = await superAgentApi.overview();
    mockSessions.set('chief-old-1', {
      sessionId: 'chief-old-1',
      workspaceId: 'ws-chief',
      workspacePath: '/assistants/chief',
      title: 'Old Chief Session',
      dialogTurns: [{ id: 't1' }],
      createdAt: 1000,
      lastActiveAt: 2000,
    });

    let draftCounter = 0;
    const createChatDraft = vi.fn(async () => {
      draftCounter += 1;
      const id = `chief-draft-${draftCounter}`;
      mockSessions.set(id, {
        sessionId: id,
        workspaceId: 'ws-chief',
        workspacePath: '/assistants/chief',
        title: '',
        dialogTurns: [],
        createdAt: 3000 + draftCounter,
        lastActiveAt: 3000 + draftCounter,
      });
      return id;
    });
    (flowChatManager as unknown as { createChatDraft?: typeof createChatDraft }).createChatDraft = createChatDraft;

    try {
      useSuperAgentStore.setState({ overview });
      await act(async () => root.render(<SuperAgentScene />));
      expect(
        container.querySelector('[data-testid="mock-chat-pane-super-agent-chief"]')?.getAttribute('data-session-id'),
      ).toBe('chief-old-1');

      // User starts a fresh Chief chat and begins typing.
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="sa-new-chat-btn"]')!.click();
      });
      expect(createChatDraft).toHaveBeenCalledTimes(1);
      expect(
        container.querySelector('[data-testid="mock-chat-pane-super-agent-chief"]')?.getAttribute('data-session-id'),
      ).toBe('chief-draft-1');

      const registrationBefore = registeredChatInputs.get('super-agent-chief');
      expect(registrationBefore).toBeDefined();

      // Simulate multiple background overview refreshes while user is typing in Chief.
      for (let tick = 1; tick <= 3; tick += 1) {
        await act(async () => {
          useSuperAgentStore.setState({
            overview: {
              ...overview,
              poolStats: {
                ...overview.poolStats,
                activeWriteWorkers: tick,
              },
            },
          });
        });
      }

      // Must NOT snap back to chief-old-1, must NOT re-create draft, and registration stays referentially stable.
      expect(
        container.querySelector('[data-testid="mock-chat-pane-super-agent-chief"]')?.getAttribute('data-session-id'),
      ).toBe('chief-draft-1');
      expect(createChatDraft).toHaveBeenCalledTimes(1);
      expect(registeredChatInputs.get('super-agent-chief')).toBe(registrationBefore);
    } finally {
      delete (flowChatManager as unknown as { createChatDraft?: typeof createChatDraft }).createChatDraft;
    }
  });

  it('migrates early keystrokes typed into the Chief draft sentinel when createChatDraft resolves asynchronously', async () => {
    const overview = await superAgentApi.overview();
    let resolveDraft!: (sessionId: string) => void;
    const createChatDraft = vi.fn(
      () => new Promise<string>((resolve) => {
        resolveDraft = resolve;
      }),
    );
    (flowChatManager as unknown as { createChatDraft?: typeof createChatDraft }).createChatDraft = createChatDraft;

    try {
      sessionComposerStore.getState().clearDraft('__super_agent_chief_draft__');
      sessionComposerStore.getState().clearDraft('chief-async-draft-1');

      useSuperAgentStore.setState({ overview });
      await act(async () => root.render(<SuperAgentScene />));

      expect(
        container.querySelector('[data-testid="mock-chat-pane-super-agent-chief"]')?.getAttribute('data-session-id'),
      ).toBe('__super_agent_chief_draft__');

      // User starts typing immediately before createChatDraft finishes.
      sessionComposerStore.getState().setValue('__super_agent_chief_draft__', '你好小影');

      mockSessions.set('chief-async-draft-1', {
        sessionId: 'chief-async-draft-1',
        workspaceId: 'ws-chief',
        workspacePath: '/assistants/chief',
        title: '',
        dialogTurns: [],
      });

      await act(async () => {
        resolveDraft('chief-async-draft-1');
        await Promise.resolve();
      });

      expect(
        container.querySelector('[data-testid="mock-chat-pane-super-agent-chief"]')?.getAttribute('data-session-id'),
      ).toBe('chief-async-draft-1');
      expect(sessionComposerStore.getState().getDraft('chief-async-draft-1').value).toBe('你好小影');
      expect(sessionComposerStore.getState().getDraft('__super_agent_chief_draft__').value).toBe('');
    } finally {
      sessionComposerStore.getState().clearDraft('__super_agent_chief_draft__');
      sessionComposerStore.getState().clearDraft('chief-async-draft-1');
      delete (flowChatManager as unknown as { createChatDraft?: typeof createChatDraft }).createChatDraft;
    }
  });

  it('auto-focuses Chief-proposed workflow drafts on the default Mission Canvas, supports editing and launch, and mounts dynamic live follow-ups', async () => {
    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        missions: [
          {
            id: 'msn-active-1',
            leadAssistantId: 'alpha',
            delegatedByChief: true,
            workflowId: 'wf_live_1',
            kind: 'solo',
            status: 'running',
            title: '全局检索排查',
            summary: '### 核心排查\n正在定位跳转逻辑',
            retryCount: 0,
            maxRetries: 2,
            createdAt: '2026-12-06T09:00:00Z',
            updatedAt: '2026-12-06T09:05:00Z',
          },
        ],
      },
    });

    const dispatchSpy = vi.spyOn(useSuperAgentStore.getState(), 'dispatchMission').mockResolvedValueOnce({
      mission: {
        id: 'msn-active-2',
        leadAssistantId: 'beta-omp',
        delegatedByChief: true,
        workflowId: 'wf_live_1',
        dependsOnMissionIds: ['msn-active-1'],
        kind: 'solo',
        status: 'planned',
        title: '接力审查 · 全局检索排查',
        summary: '',
        retryCount: 0,
        maxRetries: 2,
        createdAt: '',
        updatedAt: '',
      },
      workers: [],
    });
    const upsertSpy = vi.spyOn(useSuperAgentStore.getState(), 'upsertWorkflowDraft').mockImplementation(async (req) => ({
      id: req.id ?? 'draft_chief_1',
      title: req.title,
      summary: req.summary ?? '',
      source: req.source ?? 'chief',
      status: 'draft',
      steps: req.steps,
      createdAt: '',
      updatedAt: '',
    }));
    const launchSpy = vi.spyOn(useSuperAgentStore.getState(), 'launchWorkflowDraft').mockResolvedValueOnce({
      draft: {
        id: 'draft_chief_1',
        title: '重构搜索并验收',
        summary: '',
        source: 'chief',
        status: 'launched',
        steps: [],
        launchedWorkflowId: 'wf_plan_launched',
        createdAt: '',
        updatedAt: '',
      },
      workflowId: 'wf_plan_launched',
      missions: [
        {
          id: 'msn-launched-1',
          leadAssistantId: 'alpha',
          delegatedByChief: true,
          workflowId: 'wf_plan_launched',
          kind: 'solo',
          status: 'running',
          title: '修复跳转逻辑',
          summary: '',
          retryCount: 0,
          maxRetries: 2,
          createdAt: '',
          updatedAt: '',
        },
      ],
    });

    await act(async () => root.render(<SuperAgentScene />));

    // Default Board view is the Mission Canvas showing the focused live mission
    expect(container.querySelector('[data-testid="sa-mission-canvas"]')).not.toBeNull();
    const liveNode = container.querySelector<HTMLElement>('[data-testid="sa-mc-node-mission:msn-active-1"]')!;
    expect(liveNode).not.toBeNull();
    expect(liveNode.textContent).toContain('全局检索排查');
    expect(liveNode.textContent).not.toContain('###');

    // Clicking live node opens bottom inspector and allows mounting a dynamic follow-up relay
    act(() => liveNode.click());
    expect(container.querySelector('[data-testid="sa-canvas-live-inspector"]')).not.toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-mc-followup-btn"]')!.click());
    const followUpForm = container.querySelector<HTMLFormElement>('[data-testid="sa-mc-followup-form"]');
    expect(followUpForm).not.toBeNull();

    act(() => {
      selectExecutionField(followUpForm!, 'reasoningEffort', 'low');
      selectExecutionField(followUpForm!, 'fastMode', 'false');
    });
    await act(async () => {
      followUpForm!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        callerTier: 'chief',
        reasoningEffort: 'low', fastMode: false,
        workflowId: 'wf_live_1',
        dependsOnMissionIds: ['msn-active-1'],
      }),
    );

    // Simulate Chief pushing a new workflow draft via super_agent_propose_workflow -> canvas auto-focuses it
    await act(async () => {
      const current = useSuperAgentStore.getState().overview!;
      useSuperAgentStore.setState({
        overview: {
          ...current,
          workflowDrafts: [
            {
              id: 'draft_chief_1',
              title: '重构搜索并验收',
              summary: 'Chief proposed 2-step plan',
              source: 'chief',
              status: 'draft',
              steps: [
                {
                  id: 's1',
                  title: '修复跳转逻辑',
                  summary: 'Fix global search jump',
                  leadAssistantId: 'alpha',
                  dependsOnStepIds: [],
                  readonly: false,
                },
                {
                  id: 's2',
                  title: '独立挑刺',
                  summary: 'Review edge cases',
                  leadAssistantId: 'beta-omp',
                  dependsOnStepIds: ['s1'],
                  readonly: true,
                },
              ],
              createdAt: '2026-12-06T09:10:00Z',
              updatedAt: '2026-12-06T09:10:00Z',
            },
          ],
        },
      });
    });

    expect(container.querySelector('[data-testid="sa-canvas-draft-banner"]')?.textContent).toContain('Super Agent 推送了规划草案');
    expect(container.querySelector('[data-testid="sa-mc-node-draft:s1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sa-mc-node-draft:s2"]')).not.toBeNull();

    const editor = container.querySelector('[data-testid="sa-draft-step-editor"]')!;
    act(() => {
      selectExecutionField(editor, 'reasoningEffort', 'max');
      selectExecutionField(editor, 'serviceTier', 'flex');
      selectExecutionField(editor, 'fastMode', 'false');
      typeText(editor.querySelector('[name="presetId"]')!, 'research');
    });

    // Append a 3rd downstream step directly on canvas, then launch
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-mc-append-s2"]')!.click());
    expect(container.querySelector('[data-testid="sa-draft-launch-btn"]')?.textContent).toContain('3 步');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-draft-launch-btn"]')!.click();
    });
    const savedSteps = upsertSpy.mock.lastCall![0].steps;
    expect(savedSteps[0]).toMatchObject({
      id: 's1', reasoningEffort: 'max', serviceTier: 'flex', fastMode: false, presetId: 'research',
    });
    expect(savedSteps[1].fastMode).toBeUndefined();
    expect(launchSpy).toHaveBeenCalledWith('draft_chief_1');
  });

  it('supports single-tier scope picker, free node dragging with auto-layout reset, and drop-on-empty quick-pick assistant menu', async () => {
    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        workflowDrafts: [
          {
            id: 'draft_free_1',
            title: '自由画布测试',
            summary: '',
            source: 'user',
            status: 'draft',
            steps: [
              {
                id: 's1',
                title: '第一步实现',
                summary: '',
                leadAssistantId: 'alpha',
                dependsOnStepIds: [],
                readonly: false,
              },
            ],
            createdAt: '2026-12-07T01:00:00Z',
            updatedAt: '2026-12-07T01:00:00Z',
          },
        ],
      },
    });

    await act(async () => root.render(<SuperAgentScene />));

    // Single-tier header contains scope dropdown trigger instead of stacked scope bar
    const scopeTrigger = container.querySelector<HTMLButtonElement>('[data-testid="sa-canvas-scope-trigger"]');
    expect(scopeTrigger).not.toBeNull();
    expect(scopeTrigger!.textContent).toContain('自由画布测试');

    // Drag draft node freely and verify coordinates update, then reset with auto-layout
    const nodeEl = container.querySelector<HTMLElement>('[data-testid="sa-mc-node-draft:s1"]')!;
    const initialLeft = nodeEl.style.left;
    act(() => {
      nodeEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }));
    });
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 220, clientY: 180 }));
    });
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 220, clientY: 180 }));
    });
    expect(nodeEl.style.left).not.toBe(initialLeft);

    // Auto-layout clears manual offset back to initial topological coordinate
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="sa-canvas-auto-layout-btn"]')!.click();
    });
    expect(nodeEl.style.left).toBe(initialLeft);

    // Drag right "+" port onto empty canvas -> opens n8n-style quick-pick assistant menu
    const viewport = container.querySelector<HTMLElement>('.sa2-mc-viewport')!;
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 900,
      height: 600,
      right: 900,
      bottom: 600,
      toJSON: () => ({}),
    });
    const origElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => viewport);
    try {
      const portBtn = container.querySelector<HTMLButtonElement>('[data-testid="sa-mc-append-s1"]')!;
      act(() => {
        portBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 300, clientY: 200 }));
      });
      act(() => {
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 520, clientY: 260 }));
      });
      act(() => {
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 520, clientY: 260 }));
      });

      const quickPick = container.querySelector<HTMLElement>('[data-testid="sa-canvas-quick-pick"]');
      expect(quickPick).not.toBeNull();

      // Selecting an assistant in quick-pick spawns a connected downstream step
      const betaChoice = [...quickPick!.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('Beta'),
      )!;
      expect(betaChoice).not.toBeNull();
      act(() => betaChoice.click());
      expect(container.querySelector('[data-testid="sa-canvas-quick-pick"]')).toBeNull();
      expect(container.querySelector('[data-testid="sa-draft-launch-btn"]')?.textContent).toContain('2 步');
    } finally {
      document.elementFromPoint = origElementFromPoint;
    }
  });

  it('opens the canvas scope switcher menu reliably in draft mode and excludes closed assistants from the live team dock', async () => {
    workspace.activeAssistants = [
      { id: 'ws-chief', assistantId: 'chief-1', name: '小影', rootPath: '/assistants/chief', workspaceKind: 'assistant', tags: ['flint-chief'], harnessType: 'antigravity' },
      { id: 'ws-alpha', assistantId: 'alpha', name: 'Alpha', rootPath: '/assistants/alpha', workspaceKind: 'assistant', harnessType: 'antigravity' },
    ];
    workspace.extraClosedAssistants = [
      { id: 'ws-ghost-8', assistantId: '6a79f5e4', name: '助理 8', rootPath: '/assistants/ghost8', workspaceKind: 'assistant', harnessType: 'antigravity' },
    ];

    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        workflowDrafts: [
          {
            id: 'draft_a',
            title: '新协作规划',
            summary: '',
            source: 'user',
            status: 'draft',
            steps: [
              {
                id: 's1',
                title: '第一步任务',
                summary: '',
                leadAssistantId: 'alpha',
                dependsOnStepIds: [],
                readonly: false,
              },
            ],
            createdAt: '2026-12-07T01:00:00Z',
            updatedAt: '2026-12-07T02:00:00Z',
          },
          {
            id: 'draft_b',
            title: '第二份规划',
            summary: '',
            source: 'user',
            status: 'draft',
            steps: [
              {
                id: 's2',
                title: '第二份第一步',
                summary: '',
                leadAssistantId: 'alpha',
                dependsOnStepIds: [],
                readonly: false,
              },
            ],
            createdAt: '2026-12-07T00:30:00Z',
            updatedAt: '2026-12-07T01:30:00Z',
          },
        ],
      },
    });

    await act(async () => root.render(<SuperAgentScene />));

    // Closed assistant "助理 8" must NOT appear in live team dock
    const teamDock = container.querySelector('[data-testid="sa-team-presence-strip"]');
    expect(teamDock).not.toBeNull();
    expect(teamDock!.textContent).toContain('Alpha');
    expect(teamDock!.textContent).not.toContain('助理 8');
    expect(container.querySelector('[data-testid="sa-team-presence-6a79f5e4"]')).toBeNull();

    // Scope switcher button opens menu cleanly and switches drafts
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="sa-canvas-scope-trigger"]')!;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain('新协作规划');
    expect(container.querySelector('[data-testid="sa-canvas-scope-menu"]')).toBeNull();

    act(() => trigger.click());
    const menu = container.querySelector('[data-testid="sa-canvas-scope-menu"]');
    expect(menu).not.toBeNull();
    expect(menu!.textContent).toContain('第二份规划');

    const secondScopeBtn = container.querySelector<HTMLButtonElement>('[data-testid="sa-canvas-scope-draft:draft_b"]')!;
    act(() => secondScopeBtn.click());
    expect(container.querySelector('[data-testid="sa-canvas-scope-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="sa-canvas-scope-trigger"]')?.textContent).toContain('第二份规划');
  });

  it('keeps the ops panel mounted while the live pane is open and surfaces the truncated history total', async () => {
    const overview = await superAgentApi.overview();
    useSuperAgentStore.setState({
      overview: {
        ...overview,
        historyTotals: { missions: 250, workers: 0, delegations: 250 },
        missions: [{
          id: 'msn-keep', leadAssistantId: 'beta-omp', delegatedByChief: true, kind: 'solo',
          status: 'running', title: 'Keep alive probe', summary: 'Probe keep-alive routing',
          retryCount: 0, maxRetries: 2, createdAt: '', updatedAt: '',
        }],
      },
    });

    await act(async () => root.render(<SuperAgentScene />));
    const opsPanel = () => container.querySelector('[data-testid="sa-ops-panel"]');
    const canvas = () => container.querySelector('[data-testid="sa-mission-canvas"]');
    expect(opsPanel()).not.toBeNull();
    expect(canvas()).not.toBeNull();

    // The truncation notice shows the real ledger size and offers the list entry
    const banner = container.querySelector('[data-testid="sa-history-truncated-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('superAgent.mc.historyTruncatedNotice');
    const browse = container.querySelector<HTMLButtonElement>('[data-testid="sa-history-truncated-browse"]');
    expect(browse).not.toBeNull();
    act(() => browse!.click());
    expect(container.querySelector('[data-testid="sa-missions-section"]')).not.toBeNull();

    // Entering the live pane hides (but never unmounts) the ops panel & canvas
    switchToListView();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-mission-live-msn-keep"]')!.click());
    expect(container.querySelector('[data-testid="sa-live-pane"]')).not.toBeNull();
    expect(opsPanel()).not.toBeNull();
    expect(canvas()).not.toBeNull();

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="sa-live-back-btn"]')!.click());
    expect(opsPanel()).not.toBeNull();
    expect(canvas()).not.toBeNull();
  });
});
