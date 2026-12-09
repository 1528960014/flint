import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk, type WorkspaceInfo } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { selectActiveWorkspace, useWorkspaceStore } from '../workspaceStore';

const WS_A: WorkspaceInfo = {
  id: 'ws-a',
  name: 'Flint Core',
  rootPath: 'C:/repo/flint',
  kind: 'project',
};

const WS_B: WorkspaceInfo = {
  id: 'ws-b',
  name: 'Design Lab',
  rootPath: 'C:/repo/design',
  kind: 'project',
};

describe('workspaceStore', () => {
  beforeEach(() => {
    domainEventBus.clear();
    useWorkspaceStore.getState().reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hydrates startup workspaces and emits workspace:activated', async () => {
    vi.spyOn(daemonSdk.workspace, 'initializeStartupState').mockResolvedValue({
      openedWorkspaces: [WS_A, WS_B],
      recentWorkspaces: [WS_A],
      activeWorkspaceId: WS_A.id,
    });
    vi.spyOn(daemonSdk.workspace, 'getAssistants').mockResolvedValue([]);

    const activated: string[] = [];
    domainEventBus.on('workspace:activated', payload => activated.push(payload.workspaceId));

    await useWorkspaceStore.getState().hydrate();

    const state = useWorkspaceStore.getState();
    expect(state.initialized).toBe(true);
    expect(state.openedIds).toEqual(['ws-a', 'ws-b']);
    expect(selectActiveWorkspace(state)?.id).toBe('ws-a');
    expect(activated).toEqual(['ws-a']);
  });

  it('switches, opens, and closes workspaces through daemonSdk.workspace', async () => {
    vi.spyOn(daemonSdk.workspace, 'open').mockResolvedValue(WS_B);
    vi.spyOn(daemonSdk.workspace, 'setActive').mockResolvedValue();
    vi.spyOn(daemonSdk.workspace, 'close').mockResolvedValue();

    useWorkspaceStore.getState().upsertWorkspaceLocal(WS_A);
    await useWorkspaceStore.getState().openWorkspace(WS_B.rootPath);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(WS_B.id);

    await useWorkspaceStore.getState().switchWorkspace(WS_A.id);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(WS_A.id);

    await useWorkspaceStore.getState().closeWorkspace(WS_A.id);
    expect(useWorkspaceStore.getState().openedIds).not.toContain(WS_A.id);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(WS_B.id);
  });
});
