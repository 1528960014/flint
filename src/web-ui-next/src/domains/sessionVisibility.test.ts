import { afterEach, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { isListedSession } from './sessionVisibility';
import { useSessionCatalogStore } from './stores/sessionCatalogStore';

const scope = { workspaceId: 'a', workspacePath: '/a' };
const row = { sessionId: 'empty', title: 'New Session', turnCount: 0, createdAt: 1, updatedAt: 5, ...scope };
afterEach(() => { useSessionCatalogStore.getState().reset(); vi.restoreAllMocks(); });

it('projects internal records out of the navigation buckets and default selection, not out of persistence', async () => {
  const wire = [
    { ...row, sessionId: 'sub_worker', pinned: true },
    { ...row, sessionId: 'hidden', visibility: 'hidden', archived: true },
    { ...row, sessionId: 'typed', sessionKind: 'subagent' },
    { ...row, sessionId: 'child', relationship: { parentSessionId: 'p' } },
    row,
    { ...row, sessionId: 'conversation', messageCount: 8, updatedAt: 3 },
    { ...row, sessionId: 'aside', title: 'My branch', relationship: { kind: 'btw', parentSessionId: 'conversation' }, updatedAt: 2 },
  ];
  vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async cmd => cmd === 'list_sessions' ? [] : { sessions: wire, hasMore: false });
  const store = useSessionCatalogStore.getState();
  await store.loadSessions(scope);
  const { sessionsById, pinnedIds, unpinnedIds, archivedIds, activeSessionId } = useSessionCatalogStore.getState();
  expect(Object.keys(sessionsById)).toHaveLength(wire.length);
  expect(pinnedIds).toEqual([]); expect(archivedIds).toEqual([]);
  expect(unpinnedIds).toEqual(['empty', 'conversation', 'aside']);
  expect(activeSessionId).toBe('conversation');
  expect(isListedSession(sessionsById.empty!, activeSessionId)).toBe(false);
  expect(isListedSession(sessionsById.conversation!, activeSessionId)).toBe(true);
  store.selectSession('hidden');
  expect(useSessionCatalogStore.getState().activeSessionId).toBe('conversation');
});

it('requires positive evidence of an empty default chat, and preserves active, pinned, working and drafted rows', () => {
  expect(isListedSession(row, null)).toBe(false);
  expect(isListedSession(row, row.sessionId)).toBe(true);
  expect(isListedSession({ ...row, pinned: true }, null)).toBe(true);
  expect(isListedSession(row, null, undefined, 'waiting_approval')).toBe(true);
  expect(isListedSession(row, null, { text: 'draft', attachmentPaths: [] })).toBe(true);
  expect(isListedSession(row, null, { text: '', attachmentPaths: ['/draft.txt'] })).toBe(true);
  expect(isListedSession({ ...row, title: 'New Session notes' }, null)).toBe(true);
  expect(isListedSession({ ...row, turnCount: undefined }, null)).toBe(true);
  expect(isListedSession({ ...row, sessionId: 'sub_internal', pinned: true }, 'sub_internal')).toBe(false);
});

it('uses workspace-scoped activity summaries on startup but never overwrites a newer terminal event', async () => {
  let release: () => void = () => {};
  const pending = new Promise<void>(done => { release = done; });
  vi.spyOn(daemonSdk.sessions, 'list').mockResolvedValue([]);
  const page = { sessions: [row], hasMore: false, activities: [
    { sessionId: row.sessionId, execution: 'running', pendingApprovals: 1, pendingQuestions: 0 },
  ] };
  vi.spyOn(daemonSdk.sessions, 'listPersistedPage').mockResolvedValueOnce(page).mockImplementationOnce(async () => {
    await pending;
    return page;
  });
  const catalog = useSessionCatalogStore.getState;
  await catalog().loadSessions(scope);
  expect(catalog().activityBySessionId.empty).toMatchObject({ workspaceId: 'a', state: 'waiting_approval' });
  const reading = catalog().loadSessions(scope);
  catalog().setSessionActivity(row.sessionId, 'idle');
  release(); await reading;
  expect(catalog().activityBySessionId.empty).toMatchObject({ workspaceId: 'a', state: 'idle' });
  expect(catalog().sessionsById.empty?.state).toBe('idle');
});
