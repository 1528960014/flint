// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WeixinStatus } from '@/infrastructure/api/service-api/RemoteConnectAPI';
import type { Session } from '@/flow_chat/types/flow-chat';

const remoteConnectMock = vi.hoisted(() => ({
  weixinStatus: vi.fn(),
  weixinBindSession: vi.fn(),
  onWeixinStatusChanged: vi.fn(),
}));

const notifyMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}));

const stableMocks = vi.hoisted(() => {
  const emptyArray: never[] = [];
  const emptySet = new Set<string>();
  const emptyRecord: Record<string, never> = {};
  const emptyMap = new Map<string, number>();
  const noop = () => undefined;
  const asyncNoop = async () => undefined;
  const abortSignal = new AbortController().signal;
  const surfaceScope = {
    surfaceId: 'local' as const,
    epoch: 0,
    signal: abortSignal,
    isCurrent: () => true,
    assertCurrent: noop,
    key: (...parts: Array<string | number | undefined | null>) => parts.join(':'),
  };
  const emptyPage = {
    items: emptyArray,
    hasMore: false,
    nextCursor: undefined,
    totalCount: 0,
    totalTopLevelCount: 0,
  };
  const workspaceContextValue = {
    setActiveWorkspace: noop,
    openedWorkspacesList: emptyArray,
    currentWorkspace: null,
  };
  const catalogValue = {
    items: emptyArray,
    hasMore: false,
    isLoading: false,
    isLoadingMore: false,
    loadError: false,
    totalCount: 0,
    totalTopLevelCount: 0,
    loadMore: asyncNoop,
    refresh: asyncNoop,
    loadUntilCount: asyncNoop,
  };
  const archivedValue = {
    items: emptyArray,
    isLoading: false,
    loadError: false,
    refresh: asyncNoop,
  };
  const discoveryValue = {
    pending: false,
    enabledSources: emptySet,
    diagnostics: emptyArray,
    warnings: emptyArray,
    observe: noop,
  };
  const expansionValue = {
    displayCount: 20,
    setDisplayCount: noop,
  };
  const popoverPosition = { top: 10, left: 20 };
  const t = (key: string, opts?: Record<string, unknown>) =>
    opts?.name ? `${key}:${String(opts.name)}` : key;
  const i18nHookValue = { t };
  return {
    emptyArray,
    emptySet,
    emptyRecord,
    emptyMap,
    noop,
    asyncNoop,
    surfaceScope,
    emptyPage,
    workspaceContextValue,
    catalogValue,
    archivedValue,
    discoveryValue,
    expansionValue,
    popoverPosition,
    t,
    i18nHookValue,
    flowChatSnapshot: {
      activeSessionId: null as string | null,
      sessions: new Map<string, Session>(),
    },
  };
});

const mockSessionsState = vi.hoisted(() => ({
  sessions: new Map<string, Session>(),
  activeSessionId: null as string | null,
  archivedSessions: [] as Array<{
    sessionId: string;
    sessionName: string;
    agentType: string;
    createdAt: number;
    lastActiveAt: number;
    status: 'archived';
    workspaceId: string;
    turnCount: number;
    messageCount: number;
    toolCallCount: number;
  }>,
}));

const flowChatStoreMock = vi.hoisted(() => ({
  getState: vi.fn(() => stableMocks.flowChatSnapshot),
  getNavStatusRevision: vi.fn(() => 0),
  subscribeSelector: vi.fn(() => () => undefined),
  loadSessionMetadataPage: vi.fn(async () => stableMocks.emptyPage),
}));

vi.mock('@/infrastructure/api/service-api/RemoteConnectAPI', () => ({
  remoteConnectAPI: remoteConnectMock,
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: notifyMock,
}));

vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: flowChatStoreMock,
}));

vi.mock('@/flow_chat/services/FlowChatManager', () => ({
  flowChatManager: {
    prewarmHistoricalSession: vi.fn(),
  },
}));

vi.mock('@/flow_chat/services/sessionTitleAutoGenerator', () => ({
  regenerateSessionTitleWithAI: vi.fn(),
}));

vi.mock('@/infrastructure/services/business/workspaceManager', () => ({
  workspaceManager: { getState: () => ({ openedWorkspaces: new Map() }) },
}));

vi.mock('@openbitfun/ui', () => ({
  subscribeOverlayInteraction: vi.fn(() => vi.fn()),
  createOverlayPortal: (node: React.ReactNode) => node,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>{children}</button>
  ),
  Icon: () => null,
  IconButton: ({ icon, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon?: React.ReactNode }) => (
    <button type="button" {...props}>{icon}</button>
  ),
  Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>((props, ref) => (
    <input ref={ref} {...props} />
  )),
  Menu: React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(({ children, ...props }, ref) => (
    <div ref={ref} role="menu" {...props}>{children}</div>
  )),
  MenuItem: ({ children, leading, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { leading?: React.ReactNode }) => (
    <button role="menuitem" type="button" {...props}>
      {leading}
      {children}
    </button>
  ),
  MenuSeparator: () => <hr />,
  OverflowText: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
  StatusPill: ({ children, ...props }: React.HTMLAttributes<HTMLSpanElement>) => (
    <span {...props}>{children}</span>
  ),
  Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/infrastructure/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/i18n')>();
  return {
    ...actual,
    useI18n: () => stableMocks.i18nHookValue,
    i18nService: Object.assign(
      Object.create(Object.getPrototypeOf(actual.i18nService)),
      actual.i18nService,
      {
        t: stableMocks.t,
        formatDate: () => '2026-12-26',
      },
    ),
  };
});

vi.mock('@/infrastructure/account/deviceDirectory', () => ({
  useDeviceDirectory: () => ({}),
  resolveDeviceName: () => 'local',
}));

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => stableMocks.workspaceContextValue,
}));

vi.mock('@/app/stores/sceneStore', () => ({
  useSceneStore: (selector: (s: { activeTabId: string | null }) => unknown) =>
    selector({ activeTabId: null }),
}));

vi.mock('@/app/components/panels/content-canvas/stores', () => ({
  useAgentCanvasStore: () => null,
}));

vi.mock('@/infrastructure/peer-device/peerDeviceContextState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/peer-device/peerDeviceContextState')>();
  return {
    ...actual,
    usePeerDeviceModeOptional: () => null,
  };
});

vi.mock('@/infrastructure/peer-device/peerCapabilityResolution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/peer-device/peerCapabilityResolution')>();
  return {
    ...actual,
    canCopySessionsOnSurface: () => true,
  };
});

vi.mock('@/infrastructure/peer-device/deviceSurface', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/peer-device/deviceSurface')>();
  return {
    ...actual,
    getActiveSurfaceId: () => 'local',
    getActiveSurfaceScope: () => stableMocks.surfaceScope,
    surfaceScopedKey: (...parts: Array<string | number | undefined | null>) => parts.join(':'),
  };
});

vi.mock('@/infrastructure/appearance/runtime/AppearanceOverlayHost', () => ({
  getAppearanceOverlayHost: () => document.body,
}));

vi.mock('@/infrastructure/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/runtime')>();
  return {
    ...actual,
    isDesktopRuntime: () => true,
  };
});

vi.mock('@/flow_chat/store/backgroundSubagentActivityStore', () => ({
  useBackgroundSubagentActivityStore: (selector: (s: { activities: Record<string, unknown> }) => unknown) =>
    selector({ activities: {} }),
}));

vi.mock('@/features/dispatch/dispatchJobStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/dispatch/dispatchJobStore')>();
  return {
    ...actual,
    dispatchJobStore: {
      ...actual.dispatchJobStore,
      getState: () => ({ jobs: {}, transportByJobId: {} }),
    },
    useDispatchJobStore: (selector: (s: { transportByJobId: Record<string, unknown> }) => unknown) =>
      selector({ transportByJobId: {} }),
  };
});

vi.mock('@/flow_chat/store/sessionComposerStore', () => ({
  useSessionComposerStore: (selector: (s: { drafts: Record<string, { value: string }> }) => unknown) =>
    selector({ drafts: {} }),
}));

vi.mock('@/flow_chat/services/sessionNavStatusService', () => ({
  sessionNavStatusService: {
    subscribeOrdering: () => vi.fn(),
    getOrderingSnapshot: () => 0,
    getSortTimestamp: (session: Session) => session.lastActiveAt || session.createdAt || 0,
  },
}));

vi.mock('@/flow_chat/services/btwSessionPane', () => ({
  openBtwSessionInAuxPane: vi.fn(),
  selectActiveBtwSessionTab: () => null,
}));

vi.mock('@/flow_chat/services/sessionActivation', () => ({
  openMainSession: vi.fn(),
}));

vi.mock('@/flow_chat/services/sessionOpenIntent', () => ({
  dispatchHistorySessionOpenIntent: vi.fn(() => 'none'),
  shouldShowHistorySessionOpenIntent: () => false,
}));

vi.mock('@/flow_chat/services/historySessionDiagnostics', () => ({
  recordHistorySessionDiagnosticEvent: vi.fn(),
}));

vi.mock('@/flow_chat/services/sessionMarkdownExport', () => ({
  exportSessionToMarkdown: vi.fn(),
}));

vi.mock('@/flow_chat/state-machine', () => ({
  stateMachineManager: {},
}));

const emptyCronJobCountsSnapshot = vi.hoisted(() => ({ bySessionId: new Map<string, number>() }));

vi.mock('@/app/components/scheduled-jobs/cronJobCountsStore', () => ({
  ensureCronJobCountsListener: vi.fn(),
  getCronJobCountsSnapshot: () => emptyCronJobCountsSnapshot,
  subscribeCronJobCounts: () => vi.fn(),
}));

vi.mock('@/shared/utils/startupTaskScheduling', () => ({
  scheduleAfterStartupPaint: (fn: () => void) => {
    fn();
    return vi.fn();
  },
  scheduleAfterStartupSignal: (fn: () => void) => {
    fn();
    return vi.fn();
  },
}));

vi.mock('@/shared/utils/useSideAnchoredPopoverPosition', () => ({
  useSideAnchoredPopoverPosition: () => stableMocks.popoverPosition,
}));

vi.mock('@/shared/utils/fixedPopoverViewport', () => ({
  computeFixedPopoverPositionInViewport: () => stableMocks.popoverPosition,
}));

vi.mock('@/infrastructure/api/service-api/SessionAPI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/api/service-api/SessionAPI')>();
  return {
    ...actual,
    sessionAPI: {
      ...actual.sessionAPI,
      canRevealStorageDirectory: () => false,
      revealStorageDirectory: vi.fn(),
    },
  };
});

vi.mock('./useWorkspaceSessionCatalog', () => ({
  useWorkspaceSessionCatalog: () => stableMocks.catalogValue,
}));

vi.mock('./useArchivedSessionMetadata', () => ({
  useArchivedSessionMetadata: () => stableMocks.archivedValue,
}));

vi.mock('./useWorkspaceSessionDiscovery', () => ({
  useWorkspaceSessionDiscovery: () => stableMocks.discoveryValue,
}));

vi.mock('./useSessionNavExpansion', () => ({
  useSessionNavExpansion: () => stableMocks.expansionValue,
}));

vi.mock('../../useRunningSessionProjection', () => ({
  useRunningSessionIds: () => stableMocks.emptySet,
}));

vi.mock('../../workspaceSessionView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../workspaceSessionView')>();
  return {
    ...actual,
    useWorkspaceSessionViewStore: (selector: (s: Record<string, unknown>) => unknown) =>
      selector({
        ordering: 'created',
        show: 'all',
        filters: actual.DEFAULT_WORKSPACE_SESSION_FILTERS,
        sourceAgent: 'all',
      }),
    compareWorkspaceNavSessions: () => 0,
    matchesWorkspaceSessionView: () => true,
    matchesWorkspaceExternalDiscovery: () => true,
    matchesWorkspaceSourceAgent: () => true,
  };
});

vi.mock('./ArchivedSessionMenuItems', () => ({
  default: ({ session }: { session: Session }) => (
    <button type="button" data-testid="archived-menu-placeholder" data-session-id={session.sessionId}>
      archived
    </button>
  ),
}));

vi.mock('./SessionDeleteMenuItem', () => ({
  default: () => null,
}));

vi.mock('./SessionStatusIndicator', () => ({
  SessionStatusIndicator: () => null,
}));

vi.mock('./sessionRowShift', () => ({
  useSessionRowRemovalTransition: vi.fn(),
}));

import {
  getWeixinStatusSnapshot,
  resetWeixinStatusStoreForTests,
  useWeixinStatus,
} from '@/infrastructure/services/weixinStatusStore';
import { bindSessionToWeixinRow } from './sessionRowActions';
import SessionsSection from './SessionsSection';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeStatus(overrides: Partial<WeixinStatus> = {}): WeixinStatus {
  return {
    connected: true,
    running: true,
    has_credentials: true,
    requires_login: false,
    bot_account_id: 'wx-bot-1',
    owner_bound: true,
    owner_peer_hint: 'wx_***1234',
    default_assistant_id: null,
    active_assistant_id: 'assistant-1',
    active_assistant_name: '小熊助理',
    active_session_id: 'sess-a',
    active_session_title: '旧对话 A',
    proactive_push_enabled: true,
    auto_follow_new_session: false,
    quota_remaining: 9,
    quota_max: 9,
    quota_exhausted: false,
    pending_outbound_count: 0,
    last_error: null,
    last_inbound_at_ms: null,
    last_outbound_at_ms: null,
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> & { sessionId: string; title: string }): Session {
  return {
    sessionId: overrides.sessionId,
    title: overrides.title,
    workspaceId: 'ws-1',
    workspacePath: '/tmp/ws-1',
    agentType: 'agentic',
    createdAt: 1_700_000_000_000,
    lastActiveAt: 1_700_000_001_000,
    dialogTurns: [],
    status: 'idle',
    config: {
      modelName: 'primary',
      agentType: 'agentic',
    },
    isHistorical: true,
    isTransient: false,
    persistedStatus: 'active',
    turnCount: 1,
    messageCount: 2,
    toolCallCount: 0,
    ...overrides,
  } as Session;
}

describe('WeChat session binding & sidebar badge wiring', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    resetWeixinStatusStoreForTests();
    mockSessionsState.activeSessionId = null;
    mockSessionsState.sessions = new Map();
    mockSessionsState.archivedSessions = [];
    stableMocks.flowChatSnapshot = {
      activeSessionId: mockSessionsState.activeSessionId,
      sessions: mockSessionsState.sessions,
    };
    flowChatStoreMock.getState.mockImplementation(() => stableMocks.flowChatSnapshot);
    remoteConnectMock.onWeixinStatusChanged.mockImplementation(() => vi.fn());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    resetWeixinStatusStoreForTests();
  });

  it('useWeixinStatus subscribes once, receives status-changed events, and degrades quietly when unavailable', async () => {
    let statusChangedCb: ((next: WeixinStatus) => void) | null = null;
    remoteConnectMock.onWeixinStatusChanged.mockImplementation((cb: (next: WeixinStatus) => void) => {
      statusChangedCb = cb;
      return vi.fn();
    });
    remoteConnectMock.weixinStatus.mockResolvedValueOnce(makeStatus({ active_session_id: 'sess-a' }));

    function Probe() {
      const status = useWeixinStatus();
      return <div data-testid="probe">{status?.active_session_id ?? 'none'}</div>;
    }

    await act(async () => {
      root.render(<Probe />);
    });
    expect(container.textContent).toBe('sess-a');
    expect(remoteConnectMock.weixinStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      statusChangedCb?.(makeStatus({ active_session_id: 'sess-b', active_session_title: '对话 B' }));
    });
    expect(container.textContent).toBe('sess-b');

    // Unavailable host should silently resolve to null without throwing or notifying
    act(() => root.unmount());
    resetWeixinStatusStoreForTests();
    root = createRoot(container);
    remoteConnectMock.weixinStatus.mockRejectedValueOnce(new Error('unknown method'));
    await act(async () => {
      root.render(<Probe />);
    });
    expect(container.textContent).toBe('none');
    expect(notifyMock.error).not.toHaveBeenCalled();
  });

  it('bindSessionToWeixinRow invokes RPC, updates shared status store, and handles failure cleanly', async () => {
    const t = (key: string, opts?: Record<string, unknown>) =>
      opts?.name ? `${key}:${opts.name}` : key;
    const updated = makeStatus({
      active_session_id: 'sess-b',
      active_session_title: '新对话 B',
    });
    remoteConnectMock.weixinBindSession.mockResolvedValueOnce(updated);

    const ok = await bindSessionToWeixinRow('sess-b', 'fallback', t);
    expect(ok).toBe(true);
    expect(remoteConnectMock.weixinBindSession).toHaveBeenCalledWith('sess-b');
    expect(getWeixinStatusSnapshot()?.active_session_id).toBe('sess-b');
    expect(notifyMock.success).toHaveBeenCalledWith(
      'nav.sessions.weixinBindSuccess:新对话 B',
      { duration: 3000 },
    );

    remoteConnectMock.weixinBindSession.mockRejectedValueOnce(new Error('已归档的对话无法绑定到微信'));
    const failed = await bindSessionToWeixinRow('sess-archived', 'Archived', t);
    expect(failed).toBe(false);
    expect(notifyMock.error).toHaveBeenCalledWith('已归档的对话无法绑定到微信', { duration: 4000 });
  });

  it('renders no WeChat badge or bind menu when has_credentials is false', async () => {
    mockSessionsState.sessions = new Map([
      ['sess-a', makeSession({ sessionId: 'sess-a', title: '对话 A' })],
      ['sess-b', makeSession({ sessionId: 'sess-b', title: '对话 B' })],
    ]);
    stableMocks.flowChatSnapshot = {
      activeSessionId: mockSessionsState.activeSessionId,
      sessions: mockSessionsState.sessions,
    };
    remoteConnectMock.weixinStatus.mockResolvedValueOnce(
      makeStatus({
        has_credentials: false,
        connected: false,
        running: false,
        active_session_id: 'sess-a',
      }),
    );

    await act(async () => {
      root.render(<SessionsSection workspaceId="ws-1" workspacePath="/tmp/ws-1" isVisible />);
    });

    expect(container.querySelectorAll('[data-testid="nav-session-weixin-badge"]')).toHaveLength(0);

    const menuBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="nav-session-menu-btn"][data-session-id="sess-a"]',
    );
    expect(menuBtn).not.toBeNull();
    await act(async () => {
      menuBtn?.click();
    });
    expect(document.querySelector('[data-testid="nav-session-menu-bind-weixin"]')).toBeNull();
  });

  it('renders WeChat badge only on matching unarchived row and hides badge and bind menu for archived rows', async () => {
    mockSessionsState.sessions = new Map([
      ['sess-a', makeSession({ sessionId: 'sess-a', title: '对话 A' })],
      ['sess-b', makeSession({ sessionId: 'sess-b', title: '对话 B' })],
      [
        'sess-archived',
        makeSession({
          sessionId: 'sess-archived',
          title: '已归档对话',
          persistedStatus: 'archived',
        }),
      ],
    ]);
    stableMocks.flowChatSnapshot = {
      activeSessionId: mockSessionsState.activeSessionId,
      sessions: mockSessionsState.sessions,
    };
    let pushStatus: ((next: WeixinStatus) => void) | null = null;
    remoteConnectMock.onWeixinStatusChanged.mockImplementation((cb: (next: WeixinStatus) => void) => {
      pushStatus = cb;
      return vi.fn();
    });
    remoteConnectMock.weixinStatus.mockResolvedValueOnce(
      makeStatus({
        has_credentials: true,
        active_session_id: 'sess-a',
      }),
    );

    await act(async () => {
      root.render(<SessionsSection workspaceId="ws-1" workspacePath="/tmp/ws-1" isVisible />);
    });

    // Only sess-a shows the WeChat badge.
    const badges = container.querySelectorAll('[data-testid="nav-session-weixin-badge"]');
    expect(badges).toHaveLength(1);
    expect(badges[0].getAttribute('data-session-id')).toBe('sess-a');

    // Open menu for sess-a -> bind item shown and disabled (already bound).
    const menuBtnA = container.querySelector<HTMLButtonElement>(
      '[data-testid="nav-session-menu-btn"][data-session-id="sess-a"]',
    )!;
    await act(async () => {
      menuBtnA.click();
    });
    const bindItemA = document.querySelector<HTMLButtonElement>(
      '[data-testid="nav-session-menu-bind-weixin"][data-session-id="sess-a"]',
    );
    expect(bindItemA).not.toBeNull();
    expect(bindItemA?.disabled).toBe(true);

    // Open menu for sess-b -> bind item shown and enabled.
    const menuBtnB = container.querySelector<HTMLButtonElement>(
      '[data-testid="nav-session-menu-btn"][data-session-id="sess-b"]',
    )!;
    await act(async () => {
      menuBtnB.click();
    });
    const bindItemB = document.querySelector<HTMLButtonElement>(
      '[data-testid="nav-session-menu-bind-weixin"][data-session-id="sess-b"]',
    );
    expect(bindItemB).not.toBeNull();
    expect(bindItemB?.disabled).toBe(false);

    // Even if active_session_id points to an archived row, neither badge nor bind menu appears.
    await act(async () => {
      pushStatus?.(
        makeStatus({
          has_credentials: true,
          active_session_id: 'sess-archived',
        }),
      );
    });
    expect(container.querySelectorAll('[data-testid="nav-session-weixin-badge"]')).toHaveLength(0);

    const menuBtnArchived = container.querySelector<HTMLButtonElement>(
      '[data-testid="nav-session-menu-btn"][data-session-id="sess-archived"]',
    )!;
    await act(async () => {
      menuBtnArchived.click();
    });
    expect(document.querySelector('[data-testid="nav-session-menu-bind-weixin"]')).toBeNull();
  });

  it('guards archived menu branch explicitly in SessionsSection and tags only desktop creations with source=desktop', () => {
    const source = readFileSync(
      path.resolve(
        process.cwd(),
        'src/app/components/NavPanel/sections/sessions/SessionsSection.tsx',
      ),
      'utf8',
    ).replace(/\r\n/g, '\n');
    expect(source).toContain(
      '{weixinLinked && !isArchived && !isChildSession && !isDispatched && !session.isTransient',
    );

    const localDriver = readFileSync(
      path.resolve(process.cwd(), 'src/flow_chat/session-drivers/local/LocalSessionDriver.ts'),
      'utf8',
    );
    const draftService = readFileSync(
      path.resolve(process.cwd(), 'src/flow_chat/services/sessionDraftService.ts'),
      'utf8',
    );
    const sessionModule = readFileSync(
      path.resolve(process.cwd(), 'src/flow_chat/services/flow-chat-manager/SessionModule.ts'),
      'utf8',
    );

    expect(localDriver).toContain("source: 'desktop'");
    expect(draftService).toContain("source: 'desktop'");
    expect(sessionModule).not.toContain("source: 'desktop'");
  });
});
