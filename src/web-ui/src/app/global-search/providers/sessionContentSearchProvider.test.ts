import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import type { Session } from '@/flow_chat/types/flow-chat';
import type { GlobalSearchRequest } from '../types';

const mocks = vi.hoisted(() => ({
  sessions: new Map<string, Session>(),
  activeSessionId: null as string | null,
  searchSessionContent: vi.fn(),
}));

vi.mock('@/infrastructure/api/service-api/SessionAPI', () => ({
  sessionAPI: {
    searchSessionContent: mocks.searchSessionContent,
  },
}));

vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: {
    getState: () => ({
      sessions: mocks.sessions,
      activeSessionId: mocks.activeSessionId,
    }),
  },
}));

const { sessionContentSearchProvider } = await import('./sessionContentSearchProvider');
const { entitySearchProvider } = await import('./entitySearchProvider');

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

function makeSession(overrides: Partial<Session> & { sessionId: string }): Session {
  return {
    title: 'Untitled',
    dialogTurns: [],
    status: 'idle',
    createdAt: Date.now() - 120_000,
    lastActiveAt: Date.now() - 60_000,
    workspaceId: 'ws-project',
    workspacePath: '/root/ws-project',
    config: { workspaceId: 'ws-project', workspacePath: '/root/ws-project' },
    ...overrides,
  } as Session;
}

function makeRequest(overrides: Partial<GlobalSearchRequest> = {}): GlobalSearchRequest {
  return {
    rawQuery: '',
    query: '',
    scope: 'all',
    workspaces: [],
    assistantWorkspaces: [],
    currentWorkspace: null,
    limitPerGroup: 20,
    locale: 'zh-CN',
    tCommon: (key) => key,
    tCapabilities: (key) => key,
    tSettings: (key) => key,
    ...overrides,
  };
}

describe('sessionContentSearchProvider', () => {
  beforeEach(() => {
    mocks.sessions.clear();
    mocks.activeSessionId = null;
    mocks.searchSessionContent.mockReset().mockResolvedValue({ hits: [], truncated: false });
  });

  it('surfaces recent in-memory sessions on empty query with readable assistant display names', async () => {
    const assistantWs = makeWorkspace({
      id: 'ws-demo0001',
      name: 'workspace-demo0001',
      workspaceKind: WorkspaceKind.Assistant,
      identity: { name: '哈基米' } as WorkspaceInfo['identity'],
    });
    mocks.activeSessionId = 'acp_live_1';
    mocks.sessions.set('acp_live_1', makeSession({
      sessionId: 'acp_live_1',
      title: '优化搜索一切',
      workspaceId: assistantWs.id,
      workspacePath: assistantWs.rootPath,
      lastActiveAt: Date.now() - 30_000,
    }));
    mocks.sessions.set('archived-1', makeSession({
      sessionId: 'archived-1',
      title: '已归档会话',
      workspaceId: assistantWs.id,
      persistedStatus: 'archived',
    }));

    const result = await sessionContentSearchProvider.search(
      makeRequest({
        query: '',
        scope: 'all',
        assistantWorkspaces: [assistantWs],
      }),
      new AbortController().signal,
    );

    expect(mocks.searchSessionContent).not.toHaveBeenCalled();
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      group: 'sessions',
      title: '优化搜索一切',
      badge: 'nav.search.badges.currentSession',
      target: {
        kind: 'session',
        sessionId: 'acp_live_1',
        workspaceId: 'ws-demo0001',
      },
    });
    expect(result.items[0]?.context).toContain('哈基米');
  });

  it('merges in-memory sessions with persisted hits across opened and unopened assistant workspaces', async () => {
    const projectWs = makeWorkspace({ id: 'ws-project', name: 'Flint' });
    const assistantWs = makeWorkspace({
      id: 'ws-assistant',
      name: 'workspace-assistant',
      workspaceKind: WorkspaceKind.Assistant,
      identity: { name: '小熊' } as WorkspaceInfo['identity'],
    });

    mocks.sessions.set('draft-mem', makeSession({
      sessionId: 'draft-mem',
      title: '搜索一切改造方案',
      workspaceId: assistantWs.id,
      workspacePath: assistantWs.rootPath,
    }));

    mocks.searchSessionContent.mockImplementation(async ({ workspaceId }: { workspaceId: string }) => {
      if (workspaceId === 'ws-assistant') {
        return {
          hits: [{
            kind: 'message',
            matchedField: 'user_message',
            sessionId: 'acp_hist_1',
            sessionTitle: '小熊设计评审',
            turnId: 'turn-0',
            turnIndex: 0,
            snippet: '搜索一切点击没反应',
            archived: false,
            updatedAtMs: Date.now() - 300_000,
            score: 90,
          }],
          truncated: false,
        };
      }
      return { hits: [], truncated: false };
    });

    const result = await sessionContentSearchProvider.search(
      makeRequest({
        query: '搜索一切',
        rawQuery: '搜索一切',
        scope: 'all',
        workspaces: [projectWs],
        assistantWorkspaces: [assistantWs],
      }),
      new AbortController().signal,
    );

    expect(mocks.searchSessionContent).toHaveBeenCalledTimes(2);
    expect(result.items.map(item => item.target)).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 'draft-mem', workspaceId: 'ws-assistant' }),
      expect.objectContaining({
        sessionId: 'acp_hist_1',
        workspaceId: 'ws-assistant',
        turnId: 'turn-0',
        turnIndex: 1,
      }),
    ]));
  });
});

describe('entitySearchProvider @-prefix and assistant workspace recall', () => {
  it('strips leading @ prefix so @-queries match assistant display names', () => {
    const assistantWs = makeWorkspace({
      id: 'ws-hakimi',
      name: 'workspace-demo0001',
      workspaceKind: WorkspaceKind.Assistant,
      identity: { name: '哈基米' } as WorkspaceInfo['identity'],
    });

    const matched = entitySearchProvider.search(
      makeRequest({
        rawQuery: '@哈基米',
        query: '@哈基米',
        scope: 'all',
        assistantWorkspaces: [assistantWs],
      }),
      new AbortController().signal,
    );

    expect('items' in matched ? matched.items : []).toEqual([
      expect.objectContaining({
        id: 'assistant:ws-hakimi',
        group: 'assistants',
        title: '哈基米',
      }),
    ]);

    const bareAt = entitySearchProvider.search(
      makeRequest({
        rawQuery: '@',
        query: '@',
        scope: 'all',
        assistantWorkspaces: [assistantWs],
      }),
      new AbortController().signal,
    );
    expect('items' in bareAt ? bareAt.items : []).toHaveLength(1);
  });
});
