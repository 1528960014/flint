// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import {
  FLOWCHAT_FOCUS_ITEM_EVENT,
  type FlowChatFocusItemRequest,
} from '@/flow_chat/events/flowchatNavigation';
import { globalEventBus } from '@/infrastructure/event-bus';
import type { Session } from '@/flow_chat/types/flow-chat';

const mocks = vi.hoisted(() => ({
  sessions: new Map<string, Session>(),
  activeSessionId: null as string | null,
  ensurePersistedSessionMetadata: vi.fn(),
  clearSessionUnreadCompletion: vi.fn(),
  clearSessionNeedsAttention: vi.fn(),
  preloadHistoricalSessionForOpen: vi.fn(),
  openMainSession: vi.fn(),
  openBtwSessionInAuxPane: vi.fn(),
  dispatchHistorySessionOpenIntent: vi.fn(),
  shouldShowHistorySessionOpenIntent: vi.fn(),
  openLatestAssistantSession: vi.fn(),
  expandSessionAuxPane: vi.fn(),
  openFileInBestTarget: vi.fn(),
  activateProductAction: vi.fn(),
  activateInteractiveCapability: vi.fn(),
  appearanceSelect: vi.fn(),
  dispatchSparkCommand: vi.fn(),
  openSparkInTile: vi.fn(),
  sparkSetKeepAlive: vi.fn(),
  settingsOpenDestination: vi.fn(),
  appUpdateLayout: vi.fn(),
  orchestrationItems: [] as Array<{ id: string }>,
  orchestrationLoadItems: vi.fn(),
  orchestrationSelectItem: vi.fn(),
  sceneState: {
    activeTabId: 'session:current' as string | null,
    openScene: vi.fn(),
    returnToWorkbench: vi.fn(),
  },
  workspaceCatalog: {
    openedWorkspaces: new Map<string, WorkspaceInfo>(),
    assistantWorkspaces: [] as WorkspaceInfo[],
    recentWorkspaces: [] as WorkspaceInfo[],
  },
}));

vi.mock('@/app/services/AppManager', () => ({
  appManager: { updateLayout: mocks.appUpdateLayout },
}));
vi.mock('@/app/scenes/settings/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ openDestination: mocks.settingsOpenDestination }) },
}));
vi.mock('@/app/scenes/session/sessionPanelLayout', () => ({
  expandSessionAuxPane: mocks.expandSessionAuxPane,
}));
vi.mock('@/app/components/NavPanel/sections/workspaces/openLatestAssistantSession', () => ({
  openLatestAssistantSession: mocks.openLatestAssistantSession,
}));
vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: {
    getState: () => ({
      sessions: mocks.sessions,
      activeSessionId: mocks.activeSessionId,
    }),
    ensurePersistedSessionMetadata: mocks.ensurePersistedSessionMetadata,
    clearSessionUnreadCompletion: mocks.clearSessionUnreadCompletion,
    clearSessionNeedsAttention: mocks.clearSessionNeedsAttention,
  },
}));
vi.mock('@/flow_chat/services/FlowChatManager', () => ({
  flowChatManager: {
    preloadHistoricalSessionForOpen: mocks.preloadHistoricalSessionForOpen,
  },
}));
vi.mock('@/flow_chat/services/sessionActivation', () => ({
  openMainSession: mocks.openMainSession,
}));
vi.mock('@/flow_chat/services/btwSessionPane', () => ({
  openBtwSessionInAuxPane: mocks.openBtwSessionInAuxPane,
}));
vi.mock('@/flow_chat/services/sessionOpenIntent', () => ({
  dispatchHistorySessionOpenIntent: mocks.dispatchHistorySessionOpenIntent,
  shouldShowHistorySessionOpenIntent: mocks.shouldShowHistorySessionOpenIntent,
}));
vi.mock('@/infrastructure/appearance', () => ({
  appearanceService: { select: mocks.appearanceSelect },
}));
vi.mock('@/infrastructure/services/business/workspaceManager', () => ({
  workspaceManager: { getState: () => mocks.workspaceCatalog },
}));
vi.mock('@/core/orchestration/useOrchestrationStore', () => ({
  useOrchestrationStore: {
    getState: () => ({
      items: mocks.orchestrationItems,
      loadItems: mocks.orchestrationLoadItems,
      selectItem: mocks.orchestrationSelectItem,
    }),
  },
}));
vi.mock('@/shared/utils/tabUtils', () => ({
  openFileInBestTarget: mocks.openFileInBestTarget,
}));
vi.mock('@/app/stores/sceneStore', () => ({
  useSceneStore: { getState: () => mocks.sceneState },
}));
vi.mock('./productActionActivator', () => ({
  activateProductAction: mocks.activateProductAction,
}));
vi.mock('@/app/scenes/sparks/sparkSurfaceLauncher', () => ({
  dispatchSparkCommand: mocks.dispatchSparkCommand,
  openSparkInTile: mocks.openSparkInTile,
}));
vi.mock('@/app/scenes/sparks/sparkSurfaceStore', () => ({
  useSparkSurfaceStore: { getState: () => ({ setKeepAlive: mocks.sparkSetKeepAlive }) },
}));
vi.mock('./interactiveCapabilityActivator', () => ({
  activateInteractiveCapability: mocks.activateInteractiveCapability,
}));

const { activateGlobalSearchTarget } = await import('./globalSearchActivator');

function makeSession(overrides: Partial<Session> & { sessionId: string }): Session {
  return {
    title: 'Test Session',
    dialogTurns: [],
    status: 'idle',
    createdAt: 1_700_000_000_000,
    lastActiveAt: 1_700_000_000_000,
    workspaceId: 'ws-1',
    workspacePath: '/project',
    config: { workspaceId: 'ws-1', workspacePath: '/project' },
    ...overrides,
  } as Session;
}

function makeWorkspace(overrides: Partial<WorkspaceInfo> & { id: string }): WorkspaceInfo {
  return {
    name: overrides.id,
    rootPath: `/root/${overrides.id}`,
    workspaceKind: WorkspaceKind.Normal,
    openedAt: '2026-01-01T00:00:00.000Z',
    lastAccessed: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as WorkspaceInfo;
}

function makeContext() {
  return {
    setActiveWorkspace: vi.fn(async () => undefined),
    selectAssistantWorkspace: vi.fn(),
    openAssistant: vi.fn(),
    tCommon: (key: string) => key,
  };
}

describe('activateGlobalSearchTarget', () => {
  beforeEach(() => {
    mocks.sessions.clear();
    mocks.activeSessionId = null;
    mocks.workspaceCatalog.openedWorkspaces.clear();
    mocks.workspaceCatalog.assistantWorkspaces = [];
    mocks.workspaceCatalog.recentWorkspaces = [];
    mocks.orchestrationItems = [];
    mocks.sceneState.activeTabId = 'session:current';
    vi.clearAllMocks();
    mocks.shouldShowHistorySessionOpenIntent.mockReturnValue(false);
    mocks.ensurePersistedSessionMetadata.mockResolvedValue(true);
    mocks.openMainSession.mockImplementation(async (sessionId: string) => {
      mocks.activeSessionId = sessionId;
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it('opens a live in-memory session directly with workspaceId and clears unread badges', async () => {
    mocks.sessions.set('s-1', makeSession({ sessionId: 's-1', workspaceId: 'ws-1' }));
    const context = makeContext();

    await activateGlobalSearchTarget({
      kind: 'session',
      sessionId: 's-1',
      workspaceId: 'ws-1',
      workspacePath: '/project',
    }, context);

    expect(mocks.ensurePersistedSessionMetadata).not.toHaveBeenCalled();
    expect(mocks.clearSessionUnreadCompletion).toHaveBeenCalledWith('s-1');
    expect(mocks.clearSessionNeedsAttention).toHaveBeenCalledWith('s-1');
    expect(mocks.dispatchHistorySessionOpenIntent).not.toHaveBeenCalled();
    expect(mocks.openMainSession).toHaveBeenCalledWith('s-1', expect.objectContaining({
      workspaceId: 'ws-1',
      activateWorkspace: expect.any(Function),
    }));
  });

  it('hydrates historical session metadata and dispatches history open intent when needed', async () => {
    mocks.ensurePersistedSessionMetadata.mockImplementation(async (sessionId: string, workspaceId: string) => {
      mocks.sessions.set(sessionId, makeSession({
        sessionId,
        workspaceId,
        isHistorical: true,
        historyState: 'metadata-only',
        title: 'Old Session',
      }));
      return true;
    });
    mocks.shouldShowHistorySessionOpenIntent.mockReturnValue(true);
    const context = makeContext();

    await activateGlobalSearchTarget({
      kind: 'session',
      sessionId: 'hist-1',
      workspaceId: 'ws-2',
      workspacePath: '/other',
    }, context);

    expect(mocks.ensurePersistedSessionMetadata).toHaveBeenCalledWith('hist-1', 'ws-2');
    expect(mocks.dispatchHistorySessionOpenIntent).toHaveBeenCalledWith('hist-1', 'Old Session');
    expect(mocks.preloadHistoricalSessionForOpen).toHaveBeenCalledWith('hist-1');
    expect(mocks.openMainSession).toHaveBeenCalledWith('hist-1', expect.objectContaining({
      workspaceId: 'ws-2',
    }));
  });

  it('selects assistant workspace when opening an ACP assistant session', async () => {
    const assistantWs = makeWorkspace({
      id: 'ws-assistant',
      workspaceKind: WorkspaceKind.Assistant,
    });
    mocks.workspaceCatalog.assistantWorkspaces = [assistantWs];
    mocks.sessions.set('acp_antigravity_1', makeSession({
      sessionId: 'acp_antigravity_1',
      workspaceId: 'ws-assistant',
      workspacePath: assistantWs.rootPath,
    }));
    const context = makeContext();

    await activateGlobalSearchTarget({
      kind: 'session',
      sessionId: 'acp_antigravity_1',
      workspaceId: 'ws-assistant',
      workspacePath: assistantWs.rootPath,
    }, context);

    expect(context.selectAssistantWorkspace).toHaveBeenCalledWith('ws-assistant');
    expect(mocks.openMainSession).toHaveBeenCalledWith('acp_antigravity_1', expect.objectContaining({
      workspaceId: 'ws-assistant',
    }));
  });

  it('opens a BTW child session inside the aux pane after activating its parent', async () => {
    mocks.sessions.set('parent-1', makeSession({ sessionId: 'parent-1', workspaceId: 'ws-1' }));
    mocks.sessions.set('child-btw', makeSession({
      sessionId: 'child-btw',
      workspaceId: 'ws-1',
      parentSessionId: 'parent-1',
      sessionKind: 'btw',
    }));
    const context = makeContext();

    await activateGlobalSearchTarget({
      kind: 'session',
      sessionId: 'child-btw',
      workspaceId: 'ws-1',
      workspacePath: '/project',
    }, context);

    expect(mocks.openMainSession).toHaveBeenCalledWith('parent-1', expect.objectContaining({
      workspaceId: 'ws-1',
    }));
    expect(mocks.openBtwSessionInAuxPane).toHaveBeenCalledWith(expect.objectContaining({
      childSessionId: 'child-btw',
      parentSessionId: 'parent-1',
      expand: true,
    }));
    expect(mocks.expandSessionAuxPane).toHaveBeenCalled();
  });

  it('emits FLOWCHAT_FOCUS_ITEM_EVENT even when turnIndex is 0 (falsy guard regression)', async () => {
    mocks.sessions.set('s-turn0', makeSession({ sessionId: 's-turn0', workspaceId: 'ws-1' }));
    const received: FlowChatFocusItemRequest[] = [];
    const unsubscribe = globalEventBus.on<FlowChatFocusItemRequest>(
      FLOWCHAT_FOCUS_ITEM_EVENT,
      (req) => received.push(req),
    );
    try {
      await activateGlobalSearchTarget({
        kind: 'session',
        sessionId: 's-turn0',
        workspaceId: 'ws-1',
        workspacePath: '/project',
        turnIndex: 0,
      }, makeContext());
    } finally {
      unsubscribe();
    }

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      sessionId: 's-turn0',
      turnIndex: 1,
      source: 'global-search',
    });
  });

  it('emits FLOWCHAT_FOCUS_ITEM_EVENT with turnId after the mounted viewport becomes visible', async () => {
    mocks.sessions.set('s-focus', makeSession({ sessionId: 's-focus', workspaceId: 'ws-1' }));
    const viewport = document.createElement('div');
    viewport.setAttribute('data-flowchat-selection-root', 's-focus');
    viewport.getClientRects = () => ([new DOMRect(0, 0, 800, 600)] as unknown as DOMRectList);
    document.body.appendChild(viewport);

    const received: FlowChatFocusItemRequest[] = [];
    const unsubscribe = globalEventBus.on<FlowChatFocusItemRequest>(
      FLOWCHAT_FOCUS_ITEM_EVENT,
      (req) => received.push(req),
    );
    try {
      await activateGlobalSearchTarget({
        kind: 'session',
        sessionId: 's-focus',
        workspaceId: 'ws-1',
        workspacePath: '/project',
        turnId: 'turn-42',
        turnIndex: 3,
      }, makeContext());
    } finally {
      unsubscribe();
    }

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      sessionId: 's-focus',
      turnId: 'turn-42',
      turnIndex: 3,
      source: 'global-search',
    });
  });

  it('throws a visible error instead of silently succeeding when session activation does not stick', async () => {
    mocks.sessions.set('s-fail', makeSession({ sessionId: 's-fail', workspaceId: 'ws-1' }));
    mocks.openMainSession.mockImplementation(async () => {
      // Simulate activateMainSession returning false without updating activeSessionId.
    });

    await expect(activateGlobalSearchTarget({
      kind: 'session',
      sessionId: 's-fail',
      workspaceId: 'ws-1',
      workspacePath: '/project',
    }, makeContext())).rejects.toThrow('nav.search.errors.sessionUnavailable');
  });

  it('routes assistant targets straight to openLatestAssistantSession when workspace is known', async () => {
    const assistantWs = makeWorkspace({
      id: 'ws-hakimi',
      workspaceKind: WorkspaceKind.Assistant,
    });
    mocks.workspaceCatalog.assistantWorkspaces = [assistantWs];
    const context = makeContext();

    await activateGlobalSearchTarget({
      kind: 'assistant',
      workspaceId: 'ws-hakimi',
    }, context);

    expect(context.selectAssistantWorkspace).toHaveBeenCalledWith('ws-hakimi');
    expect(mocks.openLatestAssistantSession).toHaveBeenCalledWith(
      assistantWs,
      context.setActiveWorkspace,
    );
  });

  it('returns to the workbench when activating a workspace from a global overlay page', async () => {
    mocks.sceneState.activeTabId = 'settings';
    const context = makeContext();

    await activateGlobalSearchTarget({
      kind: 'workspace',
      workspaceId: 'ws-proj',
    }, context);

    expect(context.setActiveWorkspace).toHaveBeenCalledWith('ws-proj');
    expect(mocks.sceneState.returnToWorkbench).toHaveBeenCalled();
  });

  it('leaves global overlay pages and switches inspector to items tab for orchestration-item targets', async () => {
    mocks.sceneState.activeTabId = 'super-agent';
    mocks.orchestrationItems = [{ id: 'item-9' }];
    const tabEvents: Array<{ tab?: string; itemId?: string }> = [];
    const listener = (event: Event) => {
      tabEvents.push((event as CustomEvent<{ tab?: string; itemId?: string }>).detail);
    };
    window.addEventListener('flint:inspector-select-tab', listener);
    try {
      await activateGlobalSearchTarget({
        kind: 'orchestration-item',
        itemId: 'item-9',
      }, makeContext());
    } finally {
      window.removeEventListener('flint:inspector-select-tab', listener);
    }

    expect(mocks.orchestrationSelectItem).toHaveBeenCalledWith('item-9');
    expect(mocks.sceneState.returnToWorkbench).toHaveBeenCalled();
    expect(mocks.expandSessionAuxPane).toHaveBeenCalled();
    expect(tabEvents).toEqual([{ tab: 'items', itemId: 'item-9' }]);
  });

  it('supports spark command, tile, island, and stage surfaces', async () => {
    const context = makeContext();

    await activateGlobalSearchTarget({
      kind: 'spark',
      appId: 'flint-focus',
      surface: 'command',
      commandAction: 'start',
      title: 'Focus',
    }, context);
    expect(mocks.dispatchSparkCommand).toHaveBeenCalledWith('flint-focus', 'start', {
      surface: 'command',
      title: 'Focus',
    });

    await activateGlobalSearchTarget({
      kind: 'spark',
      appId: 'flint-wave',
      surface: 'tile',
      title: 'Wave',
    }, context);
    expect(mocks.openSparkInTile).toHaveBeenCalledWith('flint-wave', { title: 'Wave' });

    await activateGlobalSearchTarget({
      kind: 'spark',
      appId: 'flint-wave',
      surface: 'island',
    }, context);
    expect(mocks.sparkSetKeepAlive).toHaveBeenCalledWith('flint-wave', true, 'command');

    await activateGlobalSearchTarget({
      kind: 'spark',
      appId: 'flint-notes',
    }, context);
    expect(mocks.sceneState.openScene).toHaveBeenCalledWith('miniapp:flint-notes');
  });
});
