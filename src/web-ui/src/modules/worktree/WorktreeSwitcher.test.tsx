// @vitest-environment jsdom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorktreeSwitcher from './WorktreeSwitcher';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const statusMock = vi.hoisted(() => vi.fn());
const listMock = vi.hoisted(() => vi.fn());
const onChangedMock = vi.hoisted(() => vi.fn(() => vi.fn()));
const translateMock = vi.hoisted(() => vi.fn(
  (key: string, params?: Record<string, unknown>) => {
    if (key === 'switcher.detached') return `detached ${params?.commit}`;
    return key;
  },
));
const sessionState = vi.hoisted(() => ({ activeSessionId: 'session-1' as string | null }));

const sessions = vi.hoisted(() => new Map());

vi.mock('@/flow_chat/store/modernFlowChatStore', () => ({
  useActiveSession: () => sessions.get(sessionState.activeSessionId ?? ''),
}));

vi.mock('@/infrastructure/api', () => ({
  worktreeAPI: {
    status: statusMock,
    list: listMock,
    onChanged: onChangedMock,
  },
  WorktreeCommandError: class extends Error {
    constructor(
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: translateMock }),
}));

vi.mock('@/shared/types', () => ({
  isRemoteWorkspace: () => false,
}));

vi.mock('@/infrastructure/confirm-dialog', () => ({
  confirmWarning: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@openbitfun/ui', () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  Menu: ({ children }: React.PropsWithChildren) => <div role="menu">{children}</div>,
  MenuItem: ({
    children,
    disabled,
    onClick,
  }: React.PropsWithChildren<{ disabled?: boolean; onClick?: () => void }>) => (
    <div role="menuitem" aria-disabled={disabled} onClick={onClick}>{children}</div>
  ),
  MenuSection: ({ children, label }: React.PropsWithChildren<{ label?: string }>) => (
    <div role="group" aria-label={label}>{children}</div>
  ),
  MenuSeparator: () => <hr />,
  Tooltip: ({ children }: React.PropsWithChildren) => <>{children}</>,
  createOverlayPortal: (node: React.ReactNode) => node,
}));

const GIT_STATUS = {
  workspacePath: '/repo',
  repositoryRoot: '/repo',
  isGitRepository: true,
  currentBranch: 'main',
  detachedHead: undefined,
  managedWorktree: undefined,
  isIsolated: false,
};

const NOT_GIT_STATUS = { ...GIT_STATUS, isGitRepository: false, repositoryRoot: undefined };

function sessionWith(config: Record<string, unknown>): void {
  sessions.set('session-1', {
    sessionId: 'session-1',
    workspaceId: 'ws-1',
    workspacePath: '/repo',
    projectWorkspacePath: '/repo',
    config,
  });
}

describe('WorktreeSwitcher', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    sessions.clear();
    statusMock.mockReset().mockResolvedValue(GIT_STATUS);
    listMock.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders the current branch for a Git workspace session', async () => {
    sessionWith({ projectWorkspaceId: 'ws-1' });
    await act(async () => {
      root.render(<WorktreeSwitcher />);
    });
    await act(async () => { await Promise.resolve(); });

    const trigger = host.querySelector<HTMLButtonElement>('.openbitfun-worktree-switcher__trigger');
    expect(trigger?.textContent).toContain('main');
    expect(statusMock).toHaveBeenCalledWith({ projectWorkspaceId: 'ws-1', projectWorkspacePath: '/repo' });
  });

  it('renders nothing when there is no active session', async () => {
    sessionState.activeSessionId = null;
    await act(async () => {
      root.render(<WorktreeSwitcher />);
    });
    expect(host.querySelector('.openbitfun-worktree-switcher')).toBeNull();
    sessionState.activeSessionId = 'session-1';
  });

  it('marks the isolated checkout with a badge', async () => {
    sessionWith({ projectWorkspaceId: 'ws-1' });
    statusMock.mockResolvedValue({
      ...GIT_STATUS,
      currentBranch: 'openbitfun/task-a',
      isIsolated: true,
    });
    await act(async () => {
      root.render(<WorktreeSwitcher />);
    });
    await act(async () => { await Promise.resolve(); });

    expect(host.querySelector('.openbitfun-worktree-switcher__isolated-badge')).not.toBeNull();
    expect(host.querySelector('.openbitfun-worktree-switcher__branch')?.textContent)
      .toContain('openbitfun/task-a');
  });

  it('hides the trigger for a non-Git workspace', async () => {
    sessionWith({ projectWorkspaceId: 'ws-1' });
    statusMock.mockResolvedValue(NOT_GIT_STATUS);
    await act(async () => {
      root.render(<WorktreeSwitcher />);
    });
    await act(async () => { await Promise.resolve(); });

    expect(host.querySelector('.openbitfun-worktree-switcher__trigger')).toBeNull();
  });
});
