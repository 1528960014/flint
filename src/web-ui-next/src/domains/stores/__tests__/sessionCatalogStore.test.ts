import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonEventStream,
  daemonSdk,
  type DesktopHostBridge,
  type SessionMetadata,
} from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import {
  attachSessionCatalogEventBridge,
  matchesSessionWorkspace,
  useSessionCatalogStore,
} from '../sessionCatalogStore';

const S1: SessionMetadata = {
  sessionId: 'sess-1',
  workspaceId: 'ws-a',
  workspacePath: 'C:/repo/flint',
  title: 'Architecture Review',
  createdAt: 1000,
  updatedAt: 2000,
};

const S2: SessionMetadata = {
  sessionId: 'sess-2',
  workspaceId: 'ws-a',
  workspacePath: 'C:/repo/flint',
  title: 'UI Shell Layout',
  createdAt: 1500,
  updatedAt: 3000,
};

const S3: SessionMetadata = {
  sessionId: 'sess-3',
  workspaceId: 'ws-b',
  workspacePath: 'C:/repo/other',
  title: 'Other Workspace Task',
  createdAt: 1600,
  updatedAt: 3500,
};

describe('sessionCatalogStore', () => {
  beforeEach(() => {
    vi.spyOn(daemonSdk.sessions, 'listPersistedPage').mockResolvedValue({ sessions: [S1, S2], hasMore: false });
    window.localStorage.clear();
    domainEventBus.clear();
    useSessionCatalogStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('loads sessions sorted by updatedAt desc and supports pinning/archiving/deleting', async () => {
    vi.spyOn(daemonSdk.sessions, 'list').mockResolvedValue([S1, S2]);
    vi.spyOn(daemonSdk.sessions, 'archive').mockResolvedValue();
    vi.spyOn(daemonSdk.sessions, 'unarchive').mockResolvedValue();
    vi.spyOn(daemonSdk.sessions, 'delete').mockResolvedValue();

    await useSessionCatalogStore.getState().loadSessions({ workspacePath: 'C:/repo/flint' });
    expect(useSessionCatalogStore.getState().unpinnedIds).toEqual(['sess-2', 'sess-1']);

    useSessionCatalogStore.getState().togglePinSession('sess-1');
    expect(useSessionCatalogStore.getState().pinnedIds).toEqual(['sess-1']);
    expect(useSessionCatalogStore.getState().unpinnedIds).toEqual(['sess-2']);

    await useSessionCatalogStore.getState().archiveSession('sess-1');
    expect(useSessionCatalogStore.getState().archivedIds).toEqual(['sess-1']);
    expect(useSessionCatalogStore.getState().pinnedIds).toEqual([]);

    await useSessionCatalogStore.getState().unarchiveSession('sess-1');
    expect(useSessionCatalogStore.getState().archivedIds).toEqual([]);
    expect(useSessionCatalogStore.getState().unpinnedIds).toContain('sess-1');

    const deleted: string[] = [];
    domainEventBus.on('session:deleted', e => deleted.push(e.sessionId));
    await useSessionCatalogStore.getState().deleteSession('sess-2');
    expect(useSessionCatalogStore.getState().sessionsById['sess-2']).toBeUndefined();
    expect(deleted).toEqual(['sess-2']);
  });

  it('creates and selects sessions while filtering by workspace', async () => {
    vi.spyOn(daemonSdk.sessions, 'create').mockResolvedValue({ ...S2, sessionName: S2.title, agentType: 'standard' });
    const selected: string[] = [];
    domainEventBus.on('session:selected', e => selected.push(e.sessionId));

    await useSessionCatalogStore.getState().createSession({ workspacePath: 'C:/repo/flint' });
    expect(useSessionCatalogStore.getState().activeSessionId).toBe('sess-2');
    expect(selected).toEqual(['sess-2']);

    expect(matchesSessionWorkspace(S1, 'C:/repo/flint', 'ws-a')).toBe(true);
    expect(matchesSessionWorkspace(S3, 'C:/repo/flint', 'ws-a')).toBe(false);
  });

  it('rejects unowned rows and never reselects a delayed create in another workspace', async () => {
    const unowned = { ...S1, workspacePath: undefined, workspaceId: undefined };
    expect(matchesSessionWorkspace(unowned, '/a', 'a')).toBe(false);
    expect(matchesSessionWorkspace({ ...S1, workspacePath: '/Work', workspaceId: 'a' }, '/work', 'a')).toBe(false);
    expect(matchesSessionWorkspace({ ...S1, workspacePath: '/a', workspaceId: 'b' }, '/a', 'a')).toBe(false);
    const catalog = useSessionCatalogStore.getState();
    catalog.setWorkspaceFilter(S1.workspacePath!, S1.workspaceId);
    vi.spyOn(daemonSdk.sessions, 'create').mockImplementation(async () => {
      catalog.setWorkspaceFilter(S3.workspacePath!, S3.workspaceId);
      return { ...S1, sessionName: 'new', agentType: 'standard' };
    });
    await catalog.createSession(S1);
    expect(useSessionCatalogStore.getState().activeSessionId).toBeNull();
  });

  it('refreshes sidebar state on agentic://session-state-changed and agentic://session-history-changed', async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const bridge = {
      transport: {
        listen(event: string, listener: (payload: unknown) => void) {
          let bucket = listeners.get(event);
          if (!bucket) {
            bucket = new Set();
            listeners.set(event, bucket);
          }
          bucket.add(listener);
          return () => bucket?.delete(listener);
        },
      },
    } as unknown as DesktopHostBridge;
    const events = new DaemonEventStream({ getBridge: () => bridge, initialState: 'ready' });
    events.attach();

    const listSpy = vi.spyOn(daemonSdk.sessions, 'list').mockResolvedValue([S1, S2]);
    useSessionCatalogStore.getState().setWorkspaceFilter(S1.workspacePath!, S1.workspaceId);
    useSessionCatalogStore.getState().upsertSession(S1);
    const detach = attachSessionCatalogEventBridge(events);

    for (const fn of listeners.get('agentic://session-state-changed') ?? []) {
      fn({ sessionId: 'sess-1', newState: 'Processing' });
    }
    expect(useSessionCatalogStore.getState().activityBySessionId['sess-1']?.state).toBe('running');
    expect(useSessionCatalogStore.getState().sessionsById['sess-1']?.state).toBe('running');

    for (const fn of listeners.get('agentic://session-history-changed') ?? []) {
      fn({ sessionId: 'sess-1' });
    }
    await vi.advanceTimersByTimeAsync(150);
    expect(listSpy).toHaveBeenCalledTimes(1);

    detach();
    events.detach();
    vi.useRealTimers();
  });
});
