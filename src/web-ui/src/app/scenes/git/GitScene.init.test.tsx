// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GitScene from './GitScene';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';

const f = vi.hoisted(() => ({
  ws: { id: 'work', rootPath: '/repo', workspaceKind: 'remote', connectionId: 'ssh-1' },
  state: { activeSessionId: 'other', sessions: new Map<string, { sessionId: string; workspaceId: string }>() },
  create: vi.fn(), open: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('./views', () => ({ WorkingCopyView: () => null, GraphView: () => null, BranchesView: () => null }));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/tools/git/hooks', () => ({ useGitState: () => ({ isRepository: false, isLoading: false, refresh: f.refresh }) }));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({ useCurrentWorkspace: () => ({ workspace: f.ws }) }));
vi.mock('@/infrastructure/peer-device/peerDeviceContextState', () => ({ usePeerDeviceModeOptional: () => null }));
vi.mock('@/shared/notification-system', () => ({ notificationService: f }));
vi.mock('@/shared/services/gitTrustService', () => ({ requestGitRepositoryTrust: vi.fn() }));
vi.mock('@/app/stores/sceneStore', () => ({
  useSceneStore: { getState: () => ({ activeTabId: 'git', navigationSequence: 1, openSessionScene: f.open }) },
}));
vi.mock('@/flow_chat/services/FlowChatManager', () => ({
  flowChatManager: { createChatDraft: f.create, getFlowChatState: () => f.state },
}));
vi.mock('@/infrastructure/services/business/workspaceManager', () => ({
  workspaceManager: { getState: () => ({ openedWorkspaces: new Map([[f.ws.id, f.ws]]) }) },
}));

let root: Root, host: HTMLDivElement;
const composer = () => sessionComposerStore.getState();
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  f.create.mockResolvedValue('target');
  f.state.activeSessionId = 'other';
  f.state.sessions = new Map([
    ['other', { sessionId: 'other', workspaceId: 'different' }],
    ['target', { sessionId: 'target', workspaceId: 'work' }],
  ]);
  sessionComposerStore.setState({ drafts: {} });
  composer().setValue('other', 'other draft', 'local');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<GitScene />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

async function clickInit() {
  await act(async () => {
    Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'init.initButton')!.click();
  });
}

it('leaves other sessions untouched and fills the exact draft after navigation, even with no composer mounted', async () => {
  await clickInit();
  expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'work', workspacePath: '/repo', remoteConnectionId: 'ssh-1' }), 'agentic');
  expect(f.open.mock.calls[0][0]).toMatchObject({ sessionId: 'target', surfaceId: 'local' });
  expect(composer().getDraft('target', 'local').value).toBe('');
  f.state.activeSessionId = 'target';
  f.open.mock.calls[0][1].onActivated();
  expect(composer().getDraft('target', 'local').value).toBe('init.chatPrompt');
  expect(composer().getDraft('other', 'local').value).toBe('other draft');
});

it('preserves input typed while the session was opening', async () => {
  await clickInit();
  f.state.activeSessionId = 'target';
  composer().setValue('target', 'my edits', 'local');
  f.open.mock.calls[0][1].onActivated();
  expect(composer().getDraft('target', 'local').value).toBe('my edits');
  expect(f.info).toHaveBeenCalled();
});

it('does not navigate to a session returned for the wrong workspace', async () => {
  f.create.mockResolvedValueOnce('other');
  await clickInit();
  expect(f.open).not.toHaveBeenCalled();
  expect(f.warning).toHaveBeenCalled();
});
