// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceKind, WorkspaceType, type WorkspaceInfo } from '@/shared/types';
import { isLocalWorkspaceUnavailable, type WorkspaceInfoWithAvailability } from './workspaceAvailability';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  setActiveWorkspace: vi.fn(),
  closeWorkspaceById: vi.fn().mockResolvedValue(undefined),
  removeWorkspaceFromRecent: vi.fn().mockResolvedValue(undefined),
  deleteAssistantWorkspace: vi.fn().mockResolvedValue(undefined),
  resetAssistantWorkspace: vi.fn().mockResolvedValue(undefined),
  renameWorkspace: vi.fn().mockResolvedValue(undefined),
  createChatDraft: vi.fn().mockResolvedValue('session-new'),
  notifyError: vi.fn(),
  unavailableWorkspaceIds: new Set<string>(),
  recentWorkspaces: [] as WorkspaceInfo[],
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.path ? `${key}:${String(params.path)}` : key,
    formatNumber: (value: number) => String(value),
  }),
  i18nService: {
    t: (key: string) => key,
  },
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({
    setActiveWorkspace: mocks.setActiveWorkspace,
    closeWorkspaceById: mocks.closeWorkspaceById,
    removeWorkspaceFromRecent: mocks.removeWorkspaceFromRecent,
    recentWorkspaces: mocks.recentWorkspaces,
    unavailableWorkspaceIds: mocks.unavailableWorkspaceIds,
    assistantWorkspaces: [],
    deleteAssistantWorkspace: mocks.deleteAssistantWorkspace,
    primaryAssistantWorkspaceId: null,
    resetAssistantWorkspace: mocks.resetAssistantWorkspace,
    renameWorkspace: mocks.renameWorkspace,
  }),
}));
vi.mock('@/app/hooks/useApp', () => ({
  useApp: () => ({ switchLeftPanelTab: vi.fn() }),
}));
vi.mock('@/tools/git/hooks/useGitState', () => ({
  useGitBasicInfo: vi.fn(),
}));
vi.mock('@/tools/file-explorer', () => ({
  useWorkspaceSearchIndex: () => ({
    indexStatus: null,
    loading: false,
    error: null,
    unsupportedReason: null,
    actionRunning: false,
    hasActiveTask: false,
    rebuildIndex: vi.fn(),
  }),
}));
vi.mock('@/shared/notification-system', () => ({
  notificationService: {
    error: mocks.notifyError,
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));
vi.mock('@/flow_chat/services/FlowChatManager', () => ({
  flowChatManager: {
    createChatDraft: mocks.createChatDraft,
    createAcpChatSession: vi.fn(),
    resetWorkspaceSessions: vi.fn(),
  },
}));
vi.mock('../sessions/SessionsSection', () => ({
  default: () => <div data-testid="mock-sessions-section" />,
}));
vi.mock('./workspaceAcpMenuClients', () => ({
  loadWorkspaceAcpMenuClients: vi.fn().mockResolvedValue([]),
}));

import WorkspaceItem from './WorkspaceItem';

function makeWorkspace(overrides: Partial<WorkspaceInfoWithAvailability> = {}): WorkspaceInfoWithAvailability {
  return {
    id: 'ws-local-1',
    name: 'Removed Repo',
    rootPath: '/missing/removed-repo',
    workspaceType: WorkspaceType.SingleProject,
    workspaceKind: WorkspaceKind.Normal,
    languages: [],
    openedAt: '2026-01-01T00:00:00Z',
    lastAccessed: '2026-01-01T00:00:00Z',
    tags: [],
    ...overrides,
  };
}

describe('isLocalWorkspaceUnavailable', () => {
  it('defaults to available when field is absent and respects explicit flags and sets', () => {
    const local = makeWorkspace();
    expect(isLocalWorkspaceUnavailable(local)).toBe(false);
    expect(isLocalWorkspaceUnavailable({ ...local, isAvailable: false })).toBe(true);
    expect(isLocalWorkspaceUnavailable({ ...local, isAvailable: true }, new Set([local.id]))).toBe(false);
    expect(isLocalWorkspaceUnavailable(local, new Set([local.id]))).toBe(true);

    const remote = makeWorkspace({
      id: 'ws-remote-1',
      workspaceKind: WorkspaceKind.Remote,
      isAvailable: false,
    });
    expect(isLocalWorkspaceUnavailable(remote, new Set([remote.id]))).toBe(false);
  });
});

describe('WorkspaceItem unavailable local workspace UX', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.closeWorkspaceById.mockReset().mockResolvedValue(undefined);
    mocks.removeWorkspaceFromRecent.mockReset().mockResolvedValue(undefined);
    mocks.createChatDraft.mockReset().mockResolvedValue('session-new');
    mocks.notifyError.mockReset();
    mocks.unavailableWorkspaceIds = new Set<string>();
    mocks.recentWorkspaces = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const renderItem = async (workspace: WorkspaceInfoWithAvailability) => {
    await act(async () => {
      root.render(
        <WorkspaceItem
          workspace={workspace}
          isActive={false}
          isSelected={false}
        />,
      );
    });
  };

  it('renders muted unavailable state, blocks new session, keeps close and remove-from-recent clickable, and auto-recovers', async () => {
    const workspace = makeWorkspace({ isAvailable: false });
    mocks.recentWorkspaces = [workspace];

    await renderItem(workspace);

    const itemRoot = container.querySelector('[data-testid="nav-workspace-item"]')!;
    expect(itemRoot.classList.contains('is-unavailable')).toBe(true);
    expect(itemRoot.getAttribute('data-workspace-available')).toBe('false');

    const badge = container.querySelector('[data-testid="nav-workspace-unavailable-badge"]')!;
    expect(badge.textContent).toBe('nav.workspaces.unavailable.badge');

    const newSessionBtn = container.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-new-session-btn"]')!;
    expect(newSessionBtn.disabled).toBe(true);

    // Open menu: close and remove-from-recent must stay enabled & clickable.
    const menuBtn = container.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-menu-btn"]')!;
    await act(async () => { menuBtn.click(); });

    const openDirItem = document.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-menu-open-directory"]')!;
    const terminalItem = document.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-menu-create-terminal"]')!;
    const revealItem = document.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-menu-reveal"]')!;
    const removeRecentItem = document.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-menu-remove-recent"]')!;
    const closeItem = document.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-menu-close"]')!;

    expect(openDirItem.disabled).toBe(true);
    expect(terminalItem.disabled).toBe(true);
    expect(revealItem.disabled).toBe(true);
    expect(removeRecentItem.disabled).toBe(false);
    expect(closeItem.disabled).toBe(false);

    await act(async () => { removeRecentItem.click(); });
    expect(mocks.removeWorkspaceFromRecent).toHaveBeenCalledWith(workspace.id);

    await act(async () => { menuBtn.click(); });
    const closeItemAgain = document.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-menu-close"]')!;
    await act(async () => { closeItemAgain.click(); });
    expect(mocks.closeWorkspaceById).toHaveBeenCalledWith(workspace.id);

    // Auto-recovery: directory reappears -> badge and muted state clear, new session re-enables.
    await renderItem({ ...workspace, isAvailable: true });
    expect(itemRoot.classList.contains('is-unavailable')).toBe(false);
    expect(itemRoot.getAttribute('data-workspace-available')).toBe('true');
    expect(container.querySelector('[data-testid="nav-workspace-unavailable-badge"]')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="nav-workspace-new-session-btn"]')!.disabled).toBe(false);
  });
});
