import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sessionWorktreeLocator,
  taskSlug,
  WorktreeSwitcherStore,
} from './worktreeSwitcherStore';

const statusMock = vi.hoisted(() => vi.fn());
const createMock = vi.hoisted(() => vi.fn());
const removeMock = vi.hoisted(() => vi.fn());
const listMock = vi.hoisted(() => vi.fn());
const onChangedMock = vi.hoisted(() => vi.fn(() => vi.fn()));

vi.mock('@/infrastructure/api', () => ({
  worktreeAPI: {
    status: statusMock,
    create: createMock,
    remove: removeMock,
    list: listMock,
    onChanged: onChangedMock,
  },
}));

const LOCATOR = { projectWorkspacePath: '/repo' } as const;

const READY_STATUS = {
  workspacePath: '/repo',
  repositoryRoot: '/repo',
  isGitRepository: true,
  currentBranch: 'main',
  detachedHead: undefined,
  managedWorktree: undefined,
  isIsolated: false,
};

describe('taskSlug', () => {
  it('lowercases ASCII and folds separators into dashes', () => {
    expect(taskSlug('Fix the Login Bug!')).toBe('fix-the-login-bug');
    expect(taskSlug('multi   spaces///slashes')).toBe('multi-spaces-slashes');
  });

  it('keeps unicode words and rejects separator-only names', () => {
    expect(taskSlug('修复 登录 bug')).toBe('修复-登录-bug');
    expect(taskSlug('  --  ')).toBeNull();
    expect(taskSlug('')).toBeNull();
  });
});

describe('sessionWorktreeLocator', () => {
  it('prefers the project workspace ID and falls back to the path', () => {
    expect(
      sessionWorktreeLocator({
        workspacePath: '/repo',
        projectWorkspacePath: '/repo',
        config: { projectWorkspaceId: 'ws-1' },
      } as never),
    ).toEqual({ projectWorkspaceId: 'ws-1', projectWorkspacePath: '/repo' });
    expect(
      sessionWorktreeLocator({
        workspacePath: '/repo',
        projectWorkspacePath: undefined,
        config: { workspacePath: '/repo' },
      } as never),
    ).toEqual({ projectWorkspacePath: '/repo' });
    expect(sessionWorktreeLocator(undefined)).toBeNull();
  });
});

describe('WorktreeSwitcherStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listMock.mockResolvedValue([]);
  });

  it('loads a ready snapshot from worktree_status plus the worktree catalog', async () => {
    statusMock.mockResolvedValue(READY_STATUS);
    listMock.mockResolvedValue([{ worktreeId: 'wt-0', path: '/wt/0' }]);
    const store = new WorktreeSwitcherStore(LOCATOR);
    await store.refresh();

    expect(statusMock).toHaveBeenCalledWith(LOCATOR);
    expect(store.getSnapshot()).toEqual({
      phase: 'ready',
      status: READY_STATUS,
      worktrees: [{ worktreeId: 'wt-0', path: '/wt/0' }],
    });
    store.dispose();
  });

  it('surfaces failures as a failed snapshot instead of throwing', async () => {
    statusMock.mockRejectedValue(new Error('boom'));
    const store = new WorktreeSwitcherStore(LOCATOR);
    await store.refresh();

    expect(store.getSnapshot().phase).toBe('failed');
    store.dispose();
  });

  it('creates task worktrees with a slug and refreshes afterwards', async () => {
    statusMock.mockResolvedValue(READY_STATUS);
    const worktree = { worktreeId: 'wt-1', path: '/wt/1', dirty: false };
    createMock.mockResolvedValue({ worktree, created: true });

    const store = new WorktreeSwitcherStore(LOCATOR);
    const created: string[] = [];
    store.subscribe((event) => {
      if (event.kind === 'created') created.push(event.worktree.worktreeId);
    });

    await store.create('Fix Login Bug', 'develop');

    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({
      projectWorkspacePath: '/repo',
      baseRef: 'develop',
      taskSlug: 'fix-login-bug',
    }));
    expect(created).toEqual(['wt-1']);
    expect(store.getSnapshot()).toEqual({
      phase: 'ready',
      status: READY_STATUS,
      worktrees: [],
    });
    store.dispose();
  });

  it('removes safely by default and forwards explicit force', async () => {
    removeMock.mockResolvedValue({ worktreeId: 'wt-1', removed: true });
    statusMock.mockResolvedValue(READY_STATUS);
    const store = new WorktreeSwitcherStore(LOCATOR);

    await store.remove('wt-1');
    expect(removeMock).toHaveBeenCalledWith(
      LOCATOR,
      'wt-1',
      expect.any(String),
      false,
    );

    await store.remove('wt-1', true);
    expect(removeMock).toHaveBeenLastCalledWith(
      LOCATOR,
      'wt-1',
      expect.any(String),
      true,
    );
    store.dispose();
  });

  it('disposes its change subscription', () => {
    const unsubscribe = vi.fn();
    onChangedMock.mockReturnValue(unsubscribe);
    const store = new WorktreeSwitcherStore(LOCATOR);
    store.dispose();
    expect(unsubscribe).toHaveBeenCalled();
  });
});
