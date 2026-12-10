// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/flow_chat/types/flow-chat';
import type { SessionMetadata } from '@/shared/types/session-history';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { activateSurface, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import { isPublishedHistoryRecord, publishedSessionPage } from './sessionCatalogVisibility';
import { getWorkspaceSessionHierarchy } from './sections/sessions/sessionNavHierarchy';
import { resetSceneStoreForTest, useSceneStore } from '@/app/stores/sceneStore';
import { startSessionSceneLifecycle } from '@/app/services/sessionSceneLifecycle';
import { getSessionSceneTabId } from '@/app/components/SceneBar/types';
import { retireInternalSessionTabs } from './retireInternalSessionTabs';

const record = (id: string, extra: Partial<SessionMetadata> = {}): SessionMetadata => ({
  sessionId: id, sessionName: '[Image]', workspaceId: 'assistant', agentType: 'Standard',
  turnCount: 1, messageCount: 1, toolCallCount: 0, createdAt: 1, lastActiveAt: 1,
  modelName: '', status: 'active', tags: [], ...extra,
});
const blank = (id: string) => record(id, { sessionName: 'New Session', turnCount: 0, messageCount: 0 });
const ghostIds = Array.from({ length: 8 }, (_, i) => `sub_reviewworker_cafe000${i}`);
const parent = 'flint-delegation-user-session';

describe('user session catalog boundaries', () => {
  afterEach(() => {
    activateSurface(LOCAL_SURFACE_ID);
    flowChatStore.setState(s => ({ ...s, activeSessionId: null, sessions: new Map() }));
    resetSceneStoreForTest();
    vi.restoreAllMocks();
  });

  it('filters old pages without changing their cursor or hiding real image conversations / named or edited sessions', () => {
    const sessions = [
      ...ghostIds.map(id => record(id)), ...[0, 1, 2, 3].map(n => blank('empty-' + n)),
      record('marked', { relationship: { kind: 'subagent', parentSessionId: parent } }),
      record('real-image'), record('sub_manual_notes'), record(parent), record('named-empty', { turnCount: 0, messageCount: 0 }),
      { ...blank('renamed'), customMetadata: { titleUserEdited: true } },
      { ...blank('rolled-back'), lastSubmittedAgentType: 'Standard' },
      { ...blank('imported'), customMetadata: { importedFrom: 'codex' } },
    ];
    const result = publishedSessionPage({
      sessions, loadedTopLevelCount: sessions.length, totalTopLevelCount: sessions.length + 1,
      hasMore: true, nextCursor: 'next', catalogQuery: { workspaceId: 'assistant', ordering: 'created', source: 'all' },
    });
    expect(result.sessions.map(s => s.sessionId)).toEqual(['real-image', 'sub_manual_notes', parent, 'named-empty', 'renamed', 'rolled-back', 'imported']);
    expect(result).toMatchObject({ hasMore: true, nextCursor: 'next', catalogQuery: undefined, loadedTopLevelCount: 7 });
    expect(isPublishedHistoryRecord({ sessionId: 'hidden', hidden: true })).toBe(false);
    expect(isPublishedHistoryRecord({ sessionId: 'unknown', sessionName: 'New Session' })).toBe(true);
  });

  it('preserves explicitly edited zero-turn records from legacy hosts', () => {
    expect(isPublishedHistoryRecord({ ...blank('tagged'), tags: ['bookmark'] })).toBe(true);
    expect(isPublishedHistoryRecord({ ...blank('checklist'), todos: [{ title: 'Follow up' }] })).toBe(true);
    expect(isPublishedHistoryRecord({ ...blank('empty-checklist'), tags: [], todos: [] })).toBe(false);
    expect(isPublishedHistoryRecord({ ...blank('worktree'), executionTarget: { kind: 'managedWorktree', rootPath: '/wt' } })).toBe(true);
    expect(isPublishedHistoryRecord({ ...blank('local'), executionTarget: { kind: 'local', rootPath: '/main' } })).toBe(false);
  });

  it('keeps only the explicitly retained blank composer; first send immediately publishes another row', () => {
    const live = (sessionId: string): Session => ({
      sessionId, workspaceId: 'assistant', title: 'New Session', createdAt: 1, lastActiveAt: 1,
      historyState: 'new', sessionKind: 'normal', config: {}, status: 'idle', dialogTurns: [], error: null,
    });
    const shells = ['a','b','c','d'].map(live);
    const visible = () => getWorkspaceSessionHierarchy(shells, ['assistant'], s => s.sessionId === 'c')
      .topLevelSessions.map(s => s.sessionId);
    expect(visible()).toEqual(['c']);
    shells[0] = { ...shells[0], lastSubmittedMode: 'Standard' };
    expect(visible()).toEqual(['a', 'c']);
    // Hiding the other two references did not discard either composer.
    expect(shells).toHaveLength(4);
  });

  it('does not publish a blank shell just because the host echoed the ordinary local target', () => {
    const shell: Session = {
      sessionId: 'local-shell', workspaceId: 'assistant', title: 'New Session', createdAt: 1, lastActiveAt: 1,
      historyState: 'new', config: { executionTarget: { kind: 'local', rootPath: '/project' },
        dispatchTarget: { kind: 'local' } }, status: 'idle', dialogTurns: [], error: null,
    };
    const draft = { phase: 'editing', turnId: 'first', workspaceId: 'assistant' } as const;
    const rows = [shell, { ...shell, sessionId: 'configured', draft: { ...draft, modelRouting: 'manual' as const } },
      { ...shell, sessionId: 'permission', draft: { ...draft, permissionMode: 'auto' as const } },
      { ...shell, sessionId: 'worktree', config: { executionTargetRequest: { kind: 'newManagedWorktree' as const } } }];
    expect(getWorkspaceSessionHierarchy(rows, ['assistant']).topLevelSessions.map(s => s.sessionId))
      .toEqual(['configured', 'permission', 'worktree']);
  });

  it('keeps child runtime projections addressable by the parent without selecting them or opening scene tabs', () => {
    activateSurface(LOCAL_SURFACE_ID);
    resetSceneStoreForTest();
    flowChatStore.setState(s => ({ ...s, activeSessionId: null, sessions: new Map() }));
    const stop = startSessionSceneLifecycle();
    try {
      flowChatStore.addExternalSession(parent, 'Task', 'Standard', '/project', { workspaceId: 'assistant' });
      flowChatStore.switchSession(parent);
      useSceneStore.getState().openScene('session');
      for (const id of ghostIds) {
        flowChatStore.addExternalSession(id, '[Image]', 'Standard', '/project', { workspaceId: 'assistant' });
        flowChatStore.switchSession(id);
        expect(flowChatStore.getState().sessions.get(id)?.sessionKind).toBe('subagent');
      }
      expect(flowChatStore.getActiveSession()?.sessionId).toBe(parent);
      expect(useSceneStore.getState().openTabs.flatMap(t => t.session ? [t.session.sessionId] : [])).toEqual([parent]);
      const hierarchy = getWorkspaceSessionHierarchy(flowChatStore.getState().sessions.values(), ['assistant']);
      expect(hierarchy.topLevelSessions.map(s => s.sessionId)).toEqual([parent]);
    } finally {
      stop();
    }
  });

  it('retires pre-upgrade ghost pins without fetching history or dropping real image and offline peer tabs', async () => {
    activateSurface(LOCAL_SURFACE_ID);
    resetSceneStoreForTest();
    const tab = (sessionId: string, surfaceId = LOCAL_SURFACE_ID) => {
      const session = { surfaceId, workspaceKey: 'assistant', sessionId };
      return { id: getSessionSceneTabId(session), session, pinned: true, lastUsed: 1, titleSnapshot: '[Image]' };
    };
    const keep = [tab('real-image'), tab(ghostIds[0], 'peer:other')];
    useSceneStore.setState({ openTabs: [...ghostIds.map(id => tab(id)), ...keep] });
    await retireInternalSessionTabs();
    expect(useSceneStore.getState().openTabs.map(t => t.id)).toEqual(keep.map(t => t.id));
  });

  it('never seeds hidden old-host records as restorable tabs of another device', () => {
    const surface = 'peer:catalog-visibility';
    flowChatStore.seedSurfaceSessions(surface, [{
      workspaceId: 'assistant', workspacePath: '/project',
      sessions: [record(parent), record(ghostIds[0]), blank('legacy-empty')],
    }]);
    expect([...flowChatStore.getSurfaceSessions(surface).keys()]).toEqual([parent]);
  });
});
