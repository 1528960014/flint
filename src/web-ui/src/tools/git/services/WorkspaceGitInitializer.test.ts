import { beforeEach, describe, expect, it, vi } from 'vitest';

const listeners: Array<(event: any) => Promise<void> | void> = [];

const loggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const workspaceManagerMock = vi.hoisted(() => ({
  addEventListener: vi.fn((listener: (event: any) => Promise<void> | void) => {
    listeners.push(listener);
    return () => {
      const idx = listeners.indexOf(listener);
      if (idx >= 0) listeners.splice(idx, 1);
    };
  }),
  getState: vi.fn((): any => ({
    currentWorkspace: {
      id: 'workspace-1', rootPath: 'D:/workspace/OpenBitFun', workspaceKind: 'normal',
    },
    openedWorkspaces: new Map(),
  })),
}));

const gitStateManagerMock = vi.hoisted(() => ({
  refresh: vi.fn(async () => undefined),
  invalidateCache: vi.fn(),
}));

vi.mock('@/infrastructure/services/business/workspaceManager', () => ({
  workspaceManager: workspaceManagerMock,
}));

vi.mock('../state/GitStateManager', () => ({
  gitStateManager: gitStateManagerMock,
}));

vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => loggerMock,
}));

import { TauriCommandError } from '@/infrastructure/api/errors/TauriCommandError';
import { workspaceGitInitializer } from './WorkspaceGitInitializer';

describe('WorkspaceGitInitializer startup refresh', () => {
  beforeEach(() => {
    workspaceGitInitializer.stop();
    listeners.length = 0;
    vi.clearAllMocks();
    workspaceManagerMock.getState.mockReturnValue({
      currentWorkspace: {
        id: 'workspace-1', rootPath: 'D:/workspace/OpenBitFun', workspaceKind: 'normal',
      },
      openedWorkspaces: new Map(),
    });
    gitStateManagerMock.refresh.mockResolvedValue(undefined);
  });

  it('refreshes only the basic Git layer for the current workspace on startup', async () => {
    workspaceGitInitializer.start();
    await Promise.resolve();

    expect(gitStateManagerMock.refresh).toHaveBeenCalledWith({ workspaceId: 'workspace-1' }, {
      layers: ['basic'],
      reason: 'mount',
      force: true,
      source: 'workspace_git_initializer',
    });
  });

  it('skips Git initialization for assistant workspaces on startup and switch while clearing prior cache', async () => {
    workspaceGitInitializer.start();
    await Promise.resolve();
    gitStateManagerMock.refresh.mockClear();
    gitStateManagerMock.invalidateCache.mockClear();

    await listeners[0]({
      type: 'workspace:switched',
      workspace: { id: 'assistant-1', rootPath: '/home/user/.flint/personal_assistant/workspace', workspaceKind: 'assistant' },
    });

    expect(gitStateManagerMock.invalidateCache).toHaveBeenCalledWith(
      { workspaceId: 'workspace-1' },
      ['basic', 'status', 'detailed'],
    );
    expect(gitStateManagerMock.refresh).not.toHaveBeenCalled();
    expect(loggerMock.error).not.toHaveBeenCalled();

    workspaceGitInitializer.stop();
    workspaceManagerMock.getState.mockReturnValue({
      currentWorkspace: { id: 'assistant-2', rootPath: '/home/user/.flint/assistant-2', workspaceKind: 'assistant' },
      openedWorkspaces: new Map(),
    });
    workspaceGitInitializer.start();
    await Promise.resolve();
    expect(gitStateManagerMock.refresh).not.toHaveBeenCalled();
  });

  it('downgrades git_repository_untrusted refresh failures out of error logs', async () => {
    const untrusted = new TauriCommandError(
      'git_repository_untrusted: /srv/repo',
      { command: 'git_get_repository_basic' },
    );
    gitStateManagerMock.refresh.mockRejectedValueOnce(untrusted);

    workspaceGitInitializer.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(loggerMock.debug).toHaveBeenCalled();
  });

  it('invalidates prior project cache when workspace:opened activates an assistant workspace', async () => {
    workspaceGitInitializer.start();
    await Promise.resolve();
    gitStateManagerMock.refresh.mockClear();
    gitStateManagerMock.invalidateCache.mockClear();

    const assistant = { id: 'assistant-1', rootPath: '/home/user/.flint/assistant', workspaceKind: 'assistant' };
    workspaceManagerMock.getState.mockReturnValue({
      currentWorkspace: assistant,
      openedWorkspaces: new Map([['assistant-1', assistant]]),
    });

    await listeners[0]({ type: 'workspace:opened', workspace: assistant });

    expect(gitStateManagerMock.invalidateCache).toHaveBeenCalledWith(
      { workspaceId: 'workspace-1' },
      ['basic', 'status', 'detailed'],
    );
    expect(gitStateManagerMock.refresh).not.toHaveBeenCalled();
  });

  it('ignores background workspace:opened and workspace:closed without polluting active workspace state', async () => {
    workspaceGitInitializer.start();
    await Promise.resolve();
    gitStateManagerMock.refresh.mockClear();
    gitStateManagerMock.invalidateCache.mockClear();

    // currentWorkspace remains workspace-1 while another workspace opens and closes in background
    const backgroundAssistant = { id: 'assistant-bg', rootPath: '/home/user/.flint/bg', workspaceKind: 'assistant' };
    await listeners[0]({ type: 'workspace:opened', workspace: backgroundAssistant });
    await listeners[0]({ type: 'workspace:closed', workspaceId: 'assistant-bg' });

    expect(gitStateManagerMock.invalidateCache).not.toHaveBeenCalled();
    expect(gitStateManagerMock.refresh).not.toHaveBeenCalled();

    // Switching away from workspace-1 afterwards must still invalidate workspace-1 (not assistant-bg)
    await listeners[0]({
      type: 'workspace:switched',
      workspace: { id: 'workspace-2', rootPath: 'D:/workspace/Other', workspaceKind: 'normal' },
    });
    expect(gitStateManagerMock.invalidateCache).toHaveBeenCalledWith(
      { workspaceId: 'workspace-1' },
      ['basic', 'status', 'detailed'],
    );
  });
});
