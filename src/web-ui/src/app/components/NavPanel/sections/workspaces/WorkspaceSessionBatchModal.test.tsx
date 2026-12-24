// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WorkspaceSessionBatchModal from './WorkspaceSessionBatchModal';

const mocks = vi.hoisted(() => ({
  listSessions: vi.fn(), archiveSession: vi.fn(), deleteSessionSubtree: vi.fn(),
  archiveChatSession: vi.fn(), deleteChatSession: vi.fn(),
  refreshWorkspaceSessions: vi.fn(), confirmWarning: vi.fn(), confirmDanger: vi.fn(),
  notifySuccess: vi.fn(), notifyError: vi.fn(),
  t: vi.fn((key: string, _opts?: Record<string, unknown>) => key),
  activeDelegations: [] as Array<{ sessionId?: string | null; status?: string }>,
}));
vi.mock('@/infrastructure/api/service-api/SessionAPI', () => ({ sessionAPI: mocks }));
vi.mock('@/flow_chat/services/FlowChatManager', () => ({ flowChatManager: mocks }));
vi.mock('@/infrastructure/confirm-dialog', () => mocks);
vi.mock('@/shared/notification-system', () => ({
  notificationService: { success: mocks.notifySuccess, error: mocks.notifyError },
}));
vi.mock('@/core/super-agent/useSuperAgentStore', () => {
  type MockState = {
    activeDelegations: Array<{ sessionId?: string | null; status?: string }>;
    overview: { delegations?: Array<{ sessionId?: string | null; status?: string }> } | null;
  };
  const useSuperAgentStore = (selector: (state: MockState) => unknown) =>
    selector({ activeDelegations: mocks.activeDelegations, overview: null });
  useSuperAgentStore.getState = () => ({ activeDelegations: mocks.activeDelegations, overview: null });
  return { useSuperAgentStore };
});
vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: mocks.t, formatDate: () => '', formatRelativeTime: () => '' }),
}));
vi.mock('@openbitfun/ui', () => {
  const Box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    Dialog: Box, DialogBody: Box, DialogHeader: Box, DialogHeading: Box,
    DialogTitle: Box, DialogDescription: Box, DialogFooter: Box, ScrollArea: Box,
    DialogClose: () => null, Icon: () => null, Spinner: () => null, OverflowText: Box,
    Button: ({ children, onClick, disabled }: React.ComponentProps<'button'>) => (
      <button onClick={onClick} disabled={disabled}>{children}</button>
    ),
    Checkbox: ({ label, checked, onChange, disabled }: React.ComponentProps<'input'> & { label: React.ReactNode }) => (
      <label><input type="checkbox" checked={checked} onChange={onChange} disabled={disabled} />{label}</label>
    ),
  };
});

describe('Claw session batch management', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeDelegations = [];
    mocks.confirmDanger.mockResolvedValue(true);
    mocks.archiveSession.mockResolvedValue(undefined);
    mocks.deleteSessionSubtree.mockImplementation(async (sessionId: string, _wsId: string, expected?: string[]) => ({
      deletedIds: expected && expected.length > 0 ? expected : [sessionId],
      missing: false,
    }));
    mocks.listSessions.mockResolvedValue([
      { sessionId: 'claw-1', sessionName: 'First assistant chat', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 1, lastActiveAt: 1 },
      { sessionId: 'claw-2', sessionName: 'Second assistant chat', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 2, lastActiveAt: 2 },
      { sessionId: 'other-host', sessionName: 'Other host', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-two', workspaceId: 'assistant-two', status: 'idle' },
      { sessionId: 'archived', sessionName: 'Archived chat', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'archived' },
    ]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  async function renderAndSelectAll() {
    await act(async () => root.render(
      <WorkspaceSessionBatchModal workspaceId="assistant-one" isOpen onClose={() => {}} workspaceLabel="Claw" />,
    ));
    expect(mocks.listSessions).toHaveBeenCalledWith('assistant-one');
    expect(container.textContent).toContain('First assistant chat');
    expect(container.textContent).toContain('Second assistant chat');
    expect(container.textContent).not.toContain('Other host');
    expect(container.textContent).not.toContain('Archived chat');
    await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  }
  async function clickAction(key: string) {
    const button = [...container.querySelectorAll('button')].find(candidate => candidate.textContent === key);
    expect(button?.disabled).toBe(false);
    await act(async () => button!.click());
  }

  it('archives selected Claw sessions directly via host sessionAPI (supporting unloaded history)', async () => {
    await renderAndSelectAll();
    await clickAction('nav.sessions.archiveSelected');
    expect(mocks.confirmWarning).not.toHaveBeenCalled();
    expect(mocks.confirmDanger).not.toHaveBeenCalled();
    expect(mocks.archiveSession.mock.calls).toEqual([
      ['claw-2', 'assistant-one'],
      ['claw-1', 'assistant-one'],
    ]);
    expect(mocks.archiveChatSession).not.toHaveBeenCalled();
    expect(mocks.refreshWorkspaceSessions).toHaveBeenCalledWith({ id: 'assistant-one' });
  });

  it('deletes selected Claw sessions atomically via host deleteSessionSubtree after confirmation', async () => {
    await renderAndSelectAll();
    await clickAction('nav.sessions.deleteSelected');
    expect(mocks.confirmDanger).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSessionSubtree.mock.calls).toEqual([
      ['claw-2', 'assistant-one', ['claw-2']],
      ['claw-1', 'assistant-one', ['claw-1']],
    ]);
    expect(mocks.deleteChatSession).not.toHaveBeenCalled();
  });

  it.each(['remove', 'archive'])('%s affects the selected source without selecting its independent branch', async operation => {
    const rows = await mocks.listSessions();
    mocks.listSessions.mockResolvedValue([
      { ...rows[0], customMetadata: { externalHistoryMode: 'follow', externalHistoryPending: true, importedFrom: 'codex' } },
      { ...rows[1], customMetadata: { externalBranchOf: { sessionId: 'claw-1', ecosystemId: 'codex' } } },
    ]);
    await act(async () => root.render(
      <WorkspaceSessionBatchModal workspaceId="assistant-one" isOpen onClose={() => {}} workspaceLabel="Claw" />,
    ));
    const sourceLabel = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('First assistant chat'))!;
    await act(async () => sourceLabel.querySelector<HTMLInputElement>('input')!.click());
    if (operation === 'remove') {
      await clickAction('nav.sessions.removeSelected');
      expect(mocks.confirmDanger).toHaveBeenCalledWith('nav.sessions.bulkRemoveSourceConfirmTitle',
        'nav.sessions.bulkRemoveSourceConfirmMessage', { confirmText: 'nav.sessions.removeSelected' });
      expect(mocks.deleteSessionSubtree.mock.calls).toEqual([['claw-1', 'assistant-one', ['claw-1']]]);
    } else {
      await clickAction('nav.sessions.archiveSelected');
      expect(mocks.archiveSession.mock.calls).toEqual([['claw-1', 'assistant-one']]);
      expect(mocks.confirmDanger).not.toHaveBeenCalled();
    }
  });

  it('selects completed delegations, disables running rows, and skips newly active delegations on archive', async () => {
    mocks.activeDelegations = [{ sessionId: 'flint-delegation-active-sa' }];
    mocks.listSessions.mockResolvedValue([
      { sessionId: 'flint-delegation-done-1', sessionName: 'Delegation Done 1', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 1, lastActiveAt: 1 },
      { sessionId: 'flint-delegation-done-2', sessionName: 'Delegation Done 2', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 2, lastActiveAt: 2 },
      { sessionId: 'flint-delegation-active-sa', sessionName: 'Delegation SA Active', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 3, lastActiveAt: 3 },
      { sessionId: 'flint-delegation-inprogress', sessionName: 'Delegation In Progress', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 4, lastActiveAt: 4, lastTurn: { turnId: 't1', turnIndex: 0, status: 'inprogress' } },
      { sessionId: 'claw-normal', sessionName: 'Normal Chat', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 5, lastActiveAt: 5 },
    ]);
    await act(async () => root.render(
      <WorkspaceSessionBatchModal workspaceId="assistant-one" isOpen onClose={() => {}} workspaceLabel="Claw" />,
    ));

    // Running rows are disabled and labeled.
    const labelFor = (name: string) =>
      [...container.querySelectorAll('label')].find(label => label.textContent?.includes(name))!;
    expect(labelFor('Delegation SA Active').querySelector<HTMLInputElement>('input')!.disabled).toBe(true);
    expect(labelFor('Delegation SA Active').textContent).toContain('nav.sessions.runningBadge');
    expect(labelFor('Delegation In Progress').querySelector<HTMLInputElement>('input')!.disabled).toBe(true);
    expect(labelFor('Delegation In Progress').textContent).toContain('nav.sessions.runningBadge');

    // Quick-select picks only the 2 completed delegations.
    expect(mocks.t).toHaveBeenCalledWith('nav.sessions.selectCompletedDelegations', { count: 2 });
    await clickAction('nav.sessions.selectCompletedDelegations');
    expect(labelFor('Delegation Done 1').querySelector<HTMLInputElement>('input')!.checked).toBe(true);
    expect(labelFor('Delegation Done 2').querySelector<HTMLInputElement>('input')!.checked).toBe(true);
    expect(labelFor('Normal Chat').querySelector<HTMLInputElement>('input')!.checked).toBe(false);

    // Simulate one selected delegation becoming active right before submit.
    mocks.activeDelegations = [
      { sessionId: 'flint-delegation-active-sa' },
      { sessionId: 'flint-delegation-done-2' },
    ];
    mocks.archiveSession.mockResolvedValue(undefined);
    await clickAction('nav.sessions.archiveSelected');
    expect(mocks.archiveSession.mock.calls).toEqual([['flint-delegation-done-1', 'assistant-one']]);
    expect(mocks.t).toHaveBeenCalledWith('nav.sessions.archivedWithSkipped', { count: 1, skipped: 1 });
    expect(mocks.notifySuccess).toHaveBeenCalledWith('nav.sessions.archivedWithSkipped', { duration: 3000 });
  });

  it('protects waiting delegations, blocks parent with running child, warns on cascade count, and skips subtree if child starts during confirm', async () => {
    mocks.activeDelegations = [{ sessionId: 'flint-delegation-waiting-1', status: 'waiting' }];
    const initialSessions = [
      { sessionId: 'flint-delegation-waiting-1', sessionName: 'Waiting Delegation', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 1, lastActiveAt: 1 },
      { sessionId: 'parent-blocked', sessionName: 'Parent With Running Child', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 2, lastActiveAt: 2 },
      { sessionId: 'child-running', sessionName: 'Running Child', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 3, lastActiveAt: 3, relationship: { kind: 'btw', parentSessionId: 'parent-blocked' }, lastTurn: { turnId: 't-r', turnIndex: 0, status: 'inprogress' } },
      { sessionId: 'parent-race', sessionName: 'Parent Race Target', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 4, lastActiveAt: 4 },
      { sessionId: 'child-race', sessionName: 'Child Starts During Confirm', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 5, lastActiveAt: 5, relationship: { kind: 'btw', parentSessionId: 'parent-race' } },
    ];
    mocks.listSessions.mockResolvedValueOnce(initialSessions);
    await act(async () => root.render(
      <WorkspaceSessionBatchModal workspaceId="assistant-one" isOpen onClose={() => {}} workspaceLabel="Claw" />,
    ));

    const labelFor = (name: string) =>
      [...container.querySelectorAll('label')].find(label => label.textContent?.includes(name))!;

    // Waiting delegation is treated as running and disabled (P1-6).
    expect(labelFor('Waiting Delegation').querySelector<HTMLInputElement>('input')!.disabled).toBe(true);
    expect(labelFor('Waiting Delegation').textContent).toContain('nav.sessions.runningBadge');

    // Parent whose child is running is disabled and labeled (P0-2).
    expect(labelFor('Parent With Running Child').querySelector<HTMLInputElement>('input')!.disabled).toBe(true);
    expect(labelFor('Parent With Running Child').textContent).toContain('nav.sessions.runningChildBadge');

    // Select only parent-race (idle child will be cascade-deleted).
    await act(async () => labelFor('Parent Race Target').querySelector<HTMLInputElement>('input')!.click());

    // Simulate child-race starting while the confirmation dialog is open (P0-A race window).
    mocks.confirmDanger.mockImplementationOnce(async (_title: string, message: string) => {
      expect(message).toContain('nav.sessions.bulkDeleteCascadeNotice');
      mocks.listSessions
        .mockResolvedValueOnce([
          ...initialSessions.slice(0, 4),
          {
            ...initialSessions[4],
            lastTurn: { turnId: 't-race', turnIndex: 0, status: 'inprogress' },
          },
        ])
        .mockResolvedValueOnce(initialSessions);
      return true;
    });

    await clickAction('nav.sessions.deleteSelected');
    expect(mocks.t).toHaveBeenCalledWith('nav.sessions.bulkDeleteCascadeNotice', { count: 1 });
    expect(mocks.deleteSessionSubtree).not.toHaveBeenCalled();
    expect(mocks.t).toHaveBeenCalledWith('nav.sessions.deletedWithSkippedActive', { count: 0, skipped: 1 });
  });

  it('aborts deletion immediately when post-confirm refresh fails without falling back to stale snapshot', async () => {
    const initialSessions = [
      { sessionId: 'parent-idle', sessionName: 'Parent Idle', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 1, lastActiveAt: 1 },
      { sessionId: 'child-idle', sessionName: 'Child Idle', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 2, lastActiveAt: 2, relationship: { kind: 'btw', parentSessionId: 'parent-idle' } },
    ];
    mocks.listSessions.mockResolvedValueOnce(initialSessions);
    await act(async () => root.render(
      <WorkspaceSessionBatchModal workspaceId="assistant-one" isOpen onClose={() => {}} workspaceLabel="Claw" />,
    ));
    const parentLabel = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('Parent Idle'))!;
    await act(async () => parentLabel.querySelector<HTMLInputElement>('input')!.click());

    mocks.confirmDanger.mockImplementationOnce(async () => {
      mocks.listSessions.mockRejectedValueOnce(new Error('daemon RPC unavailable'));
      return true;
    });

    await clickAction('nav.sessions.deleteSelected');
    expect(mocks.deleteSessionSubtree).not.toHaveBeenCalled();
    expect(mocks.notifyError).toHaveBeenCalledWith('nav.sessions.bulkDeleteRefreshFailed', { duration: 4000 });
  });

  it('skips whole subtree when parent becomes active post-confirm while child remains idle', async () => {
    const initialSessions = [
      { sessionId: 'parent-becomes-active', sessionName: 'Parent Target', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 1, lastActiveAt: 1 },
      { sessionId: 'child-stays-idle', sessionName: 'Child Idle', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 2, lastActiveAt: 2, relationship: { kind: 'btw', parentSessionId: 'parent-becomes-active' } },
    ];
    mocks.listSessions.mockResolvedValueOnce(initialSessions);
    await act(async () => root.render(
      <WorkspaceSessionBatchModal workspaceId="assistant-one" isOpen onClose={() => {}} workspaceLabel="Claw" />,
    ));
    const parentLabel = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('Parent Target'))!;
    await act(async () => parentLabel.querySelector<HTMLInputElement>('input')!.click());

    mocks.confirmDanger.mockImplementationOnce(async () => {
      mocks.listSessions
        .mockResolvedValueOnce([
          { ...initialSessions[0], lastTurn: { turnId: 't-new', turnIndex: 1, status: 'inprogress' } },
          initialSessions[1],
        ])
        .mockResolvedValueOnce(initialSessions);
      return true;
    });

    await clickAction('nav.sessions.deleteSelected');
    expect(mocks.deleteSessionSubtree).not.toHaveBeenCalled();
    expect(mocks.t).toHaveBeenCalledWith('nav.sessions.deletedWithSkippedActive', { count: 0, skipped: 1 });
  });

  it('includes hidden archived and subagent children in expectedSessionIds when deleting parent, and blocks if hidden child is active', async () => {
    const initialSessions = [
      { sessionId: 'parent-clean', sessionName: 'Parent Clean', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 1, lastActiveAt: 1 },
      { sessionId: 'child-archived', sessionName: 'Hidden Archived Child', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'archived', createdAt: 2, lastActiveAt: 2, relationship: { kind: 'btw', parentSessionId: 'parent-clean' } },
      { sessionId: 'child-subagent', sessionName: 'Hidden Subagent Child', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 3, lastActiveAt: 3, relationship: { kind: 'subagent', parentSessionId: 'parent-clean' } },
      { sessionId: 'parent-with-active-subagent', sessionName: 'Parent With Active Subagent', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 4, lastActiveAt: 4 },
      { sessionId: 'child-subagent-running', sessionName: 'Hidden Running Subagent', agentType: 'Claw', workspacePath: '/assistant', remoteConnectionId: 'ssh-one', workspaceId: 'assistant-one', status: 'idle', createdAt: 5, lastActiveAt: 5, relationship: { kind: 'subagent', parentSessionId: 'parent-with-active-subagent' }, lastTurn: { turnId: 't-sub', turnIndex: 0, status: 'inprogress' } },
    ];
    mocks.listSessions.mockResolvedValue(initialSessions);
    await act(async () => root.render(
      <WorkspaceSessionBatchModal workspaceId="assistant-one" isOpen onClose={() => {}} workspaceLabel="Claw" />,
    ));

    // Hidden archived & subagent children do not appear in the visible checklist.
    expect(container.textContent).not.toContain('Hidden Archived Child');
    expect(container.textContent).not.toContain('Hidden Subagent Child');
    expect(container.textContent).not.toContain('Hidden Running Subagent');

    const labelFor = (name: string) =>
      [...container.querySelectorAll('label')].find(label => label.textContent?.includes(name))!;

    // Parent whose hidden subagent child is running MUST be disabled and marked with runningChildBadge.
    expect(labelFor('Parent With Active Subagent').querySelector<HTMLInputElement>('input')!.disabled).toBe(true);
    expect(labelFor('Parent With Active Subagent').textContent).toContain('nav.sessions.runningChildBadge');

    // Selecting Parent Clean sends full expectedSessionIds including both hidden children.
    await act(async () => labelFor('Parent Clean').querySelector<HTMLInputElement>('input')!.click());
    await clickAction('nav.sessions.deleteSelected');

    expect(mocks.t).toHaveBeenCalledWith('nav.sessions.bulkDeleteCascadeNotice', { count: 2 });
    expect(mocks.deleteSessionSubtree).toHaveBeenCalledTimes(1);
    const [calledRoot, calledWs, calledExpected] = mocks.deleteSessionSubtree.mock.calls[0];
    expect(calledRoot).toBe('parent-clean');
    expect(calledWs).toBe('assistant-one');
    expect([...calledExpected].sort()).toEqual(['child-archived', 'child-subagent', 'parent-clean']);
  });
});
