import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk, type CreatedSession, type SessionMetadata } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import type { AssistantWorkspace } from './assistantData';
import { openAssistantChat } from './openAssistantChat';

const workspace: AssistantWorkspace = {
  id: 'workspace-a', assistantId: 'profile-a', rootPath: '/assistants/A', name: 'A', kind: 'assistant',
};
const scope = { workspaceId: workspace.id, workspacePath: workspace.rootPath };
const ack = { ...scope, sessionId: 'created', sessionName: 'A', agentType: 'Standard' };
const catalog = useSessionCatalogStore.getState;
const shell = useAppShellStore.getState;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('openAssistantChat', () => {
  beforeEach(() => {
    domainEventBus.clear();
    useWorkspaceStore.getState().reset();
    useWorkspaceStore.getState().upsertWorkspaceLocal(workspace);
    useWorkspaceStore.setState({ activeWorkspaceId: 'original', openedIds: [workspace.id] });
    catalog().reset();
    catalog().selectSession('previous');
    shell().reset();
    shell().setActiveScene('super-agent');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    domainEventBus.clear();
  });

  it('uses scoped persisted metadata, not the global selection or a path match with a conflicting ID', async () => {
    // Real daemon wire rows, so these checks exercise SDK normalization too.
    const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (command, args) => {
      if (command === 'set_active_workspace') return;
      if (command !== 'list_persisted_sessions_page') throw new Error(command);
      expect(args?.request).toMatchObject(scope);
      const { cursor } = args?.request as { cursor?: string };
      if (!cursor) return {
        sessions: [
          { sessionId: 'foreign', workspaceId: workspace.assistantId, workspacePath: workspace.rootPath },
          { sessionId: 'ambiguous' },
          { sessionId: 'case-sensitive', workspacePath: '/assistants/a' },
          { sessionId: 'archived', status: 'archived', ...scope },
          { sessionId: 'child', relationship: { parentSessionId: 'parent' }, ...scope },
        ],
        hasMore: true, nextCursor: 'next',
      };
      expect(cursor).toBe('next');
      return { sessions: [{ sessionId: 'legacy', workspacePath: workspace.rootPath }], hasMore: false };
    });
    const selected = vi.fn();
    domainEventBus.on('session:selected', selected);

    await openAssistantChat(workspace);

    expect(rpc).toHaveBeenCalledWith('set_active_workspace', { workspaceId: workspace.id }, expect.anything());
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(workspace.id);
    expect(catalog().activeSessionId).toBe('legacy');
    expect(selected).toHaveBeenCalledWith({ sessionId: 'legacy', workspaceId: workspace.id });
    expect(shell().activeScene).toBe('chat');
  });

  it('creates by workspace ID/path and keeps the selection after a late workspace:activated load', async () => {
    useWorkspaceStore.setState({ openedIds: [] });
    const late = deferred<SessionMetadata[]>();
    const list = vi.spyOn(daemonSdk.sessions, 'list').mockReturnValueOnce(late.promise).mockResolvedValue([]);
    const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async command => {
      if (command === 'create_session') return ack;
      if (command === 'list_persisted_sessions_page') return { sessions: [], hasMore: false };
      if (command === 'open_workspace') return { ...workspace, workspaceKind: 'assistant' };
      throw new Error(command);
    });
    let activationLoad: Promise<void> | undefined;
    domainEventBus.on('workspace:activated', ({ workspaceId, rootPath }) => {
      activationLoad = catalog().loadSessions({ workspaceId, workspacePath: rootPath });
    });

    await openAssistantChat(workspace);
    expect(list).toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith('open_workspace', { workspaceId: workspace.id }, expect.anything());
    expect(rpc).toHaveBeenCalledWith('create_session', {
      request: expect.objectContaining({ ...scope, sessionName: expect.any(String) }),
    }, expect.anything());
    expect(catalog().activeSessionId).toBe('created');

    late.resolve([{ sessionId: 'stale', title: 'Stale', createdAt: 10, updatedAt: 10 }]);
    await activationLoad;
    expect(catalog().sessionsById.created).toMatchObject({ ...scope, title: ack.sessionName, mode: ack.agentType });
    expect(catalog().activeSessionId).toBe('created');
    expect(shell().activeScene).toBe('chat');
  });

  it.each([
    { sessionId: '', ...scope },
    { sessionId: 'unscoped' },
    { sessionId: 'foreign', ...scope, workspaceId: 'other' },
    { sessionId: 'wrong-root', ...scope, workspacePath: '/other' },
  ])('does not select or navigate on an invalid create ACK: %j', async invalid => {
    useWorkspaceStore.setState({ activeWorkspaceId: workspace.id });
    const rpc = vi.spyOn(daemonSdk.rpc, 'invoke')
      .mockResolvedValueOnce({ sessions: [], hasMore: false })
      .mockResolvedValueOnce(invalid);
    await expect(openAssistantChat(workspace)).rejects.toThrow(/创建结果/);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(catalog().activeSessionId).toBe('previous');
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(workspace.id);
    expect(shell().activeScene).toBe('super-agent');
  });

  it('does not treat a failed list or an incomplete page as an empty directory', async () => {
    const list = vi.spyOn(daemonSdk.sessions, 'listPersistedPage')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ sessions: [], hasMore: true, nextCursor: 'stuck' });
    const create = vi.spyOn(daemonSdk.sessions, 'create');
    await expect(openAssistantChat(workspace)).rejects.toThrow('offline');
    await expect(openAssistantChat(workspace)).rejects.toThrow(/不完整/);
    expect(list).toHaveBeenCalledTimes(3);
    expect(create).not.toHaveBeenCalled();
    expect(catalog().activeSessionId).toBe('previous');
  });

  it('does not create or select if the target workspace cannot be opened by ID', async () => {
    useWorkspaceStore.setState({ openedIds: [] });
    vi.spyOn(daemonSdk.sessions, 'listPersistedPage').mockResolvedValue({ sessions: [], hasMore: false });
    vi.spyOn(daemonSdk.workspace, 'openById').mockRejectedValue(new Error('workspace unavailable'));
    const create = vi.spyOn(daemonSdk.sessions, 'create');
    await expect(openAssistantChat(workspace)).rejects.toThrow('workspace unavailable');
    expect(create).not.toHaveBeenCalled();
    expect(catalog().activeSessionId).toBe('previous');
    expect(shell().activeScene).toBe('super-agent');
  });

  it('rejects an unavailable workspace before making an RPC', async () => {
    const rpc = vi.spyOn(daemonSdk.rpc, 'invoke');
    await expect(openAssistantChat({ ...workspace, isAvailable: false })).rejects.toThrow(/不可用/);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('does not switch back when the user leaves during creation, or create twice for a double click', async () => {
    useWorkspaceStore.setState({ activeWorkspaceId: workspace.id });
    const creating = deferred<CreatedSession>();
    vi.spyOn(daemonSdk.sessions, 'listPersistedPage').mockResolvedValue({ sessions: [], hasMore: false });
    const create = vi.spyOn(daemonSdk.sessions, 'create').mockReturnValue(creating.promise);
    const opening = openAssistantChat(workspace);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await expect(openAssistantChat(workspace)).rejects.toThrow(/正在打开/);
    useWorkspaceStore.setState({ activeWorkspaceId: 'new-workspace' });
    creating.resolve(ack);
    await expect(opening).rejects.toThrow(/已切换/);
    expect(create).toHaveBeenCalledTimes(1);
    expect(catalog().activeSessionId).toBe('previous');
    expect(shell().activeScene).toBe('super-agent');
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe('new-workspace');
  });
});
