// @vitest-environment jsdom
import React, { act, useCallback } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAssistantBootstrap } from './useAssistantBootstrap';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import type { Session } from '@/flow_chat/types/flow-chat';
import { activateSurface, resetDeviceSurfaceForTest } from '@/infrastructure/peer-device/deviceSurface';

const { workspacePathExists, getWorkspaceFileMetadata, readWorkspaceFile, submit, t, logWarn } = vi.hoisted(() => ({
  workspacePathExists: vi.fn(),
  getWorkspaceFileMetadata: vi.fn(),
  readWorkspaceFile: vi.fn(),
  submit: vi.fn(),
  t: (key: string) => key,
  logWarn: vi.fn(),
}));
vi.mock('@/infrastructure/api/service-api/WorkspaceAPI', () => ({
  workspaceAPI: { workspacePathExists, getWorkspaceFileMetadata, readWorkspaceFile },
}));
vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: logWarn, error: vi.fn() }),
}));
vi.mock('@/infrastructure/api/service-api/AgentAPI', () => ({
  agentAPI: { ensureAssistantBootstrap: submit, startDialogTurn: submit },
}));
vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({ t }) }));

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'claw-1', mode: 'Claw', workspaceId: 'assistant-default', workspacePath: '/assistants/default',
    config: {}, dialogTurns: [], status: 'idle', title: 'Claw',
    createdAt: 1, lastActiveAt: 1, error: null,
    ...overrides,
  } as Session;
}

function Composer({ target, assistant }: { target: Session; assistant: boolean }) {
  const onDraftReady = useCallback((value: string) => {
    sessionComposerStore.getState().setValue(target.sessionId, value);
  }, [target.sessionId]);
  useAssistantBootstrap(target, onDraftReady, assistant);
  return null;
}

describe('assistant bootstrap draft', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    resetDeviceSurfaceForTest();
    sessionComposerStore.setState({ drafts: {} });
    vi.clearAllMocks();
    workspacePathExists.mockResolvedValue(true);
    getWorkspaceFileMetadata.mockResolvedValue({ isFile: true, isDir: false });
    readWorkspaceFile.mockResolvedValue('# Bootstrap');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetDeviceSurfaceForTest();
  });
  const render = async (target = session(), assistant = target.mode !== 'Standard') => {
    await act(async () => root.render(<Composer target={target} assistant={assistant} />));
  };

  it('prefills an empty Claw composer after verifying BOOTSTRAP.md is a readable file without starting a turn', async () => {
    await render();
    expect(workspacePathExists).toHaveBeenCalledWith('assistant-default', '/assistants/default/BOOTSTRAP.md');
    expect(getWorkspaceFileMetadata).toHaveBeenCalledWith('assistant-default', '/assistants/default/BOOTSTRAP.md', {
      assistantBootstrapProbe: true,
    });
    expect(readWorkspaceFile).toHaveBeenCalledWith(
      'assistant-default',
      '/assistants/default/BOOTSTRAP.md',
      undefined,
      undefined,
      { assistantBootstrapProbe: true },
    );
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('nav.sessions.assistantBootstrapDraft');
    expect(sessionComposerStore.getState().getDraft('claw-1').prefillSource).toBe('assistant-bootstrap');
    expect(submit).not.toHaveBeenCalled();
  });

  it('prefills an untouched OMP draft after the composer restores its empty attachments', async () => {
    sessionComposerStore.getState().setContexts('claw-1', []);
    sessionComposerStore.getState().setPendingLargePastes('claw-1', {});
    await render(session({ mode: 'acp:omp', config: { agentType: 'acp:omp' } }));
    expect(sessionComposerStore.getState().getDraft('claw-1').prefillSource).toBe('assistant-bootstrap');
    expect(submit).not.toHaveBeenCalled();
  });

  it('leaves initialized assistants and existing conversations alone without reading or warning', async () => {
    workspacePathExists.mockResolvedValueOnce(false);
    await render();
    expect(getWorkspaceFileMetadata).not.toHaveBeenCalled();
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(logWarn).not.toHaveBeenCalled();
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
    workspacePathExists.mockClear();
    await render(session({ sessionId: 'existing', totalTurnCount: 3 }));
    expect(workspacePathExists).not.toHaveBeenCalled();
    await render(session({ sessionId: 'code', mode: 'Standard' }));
    expect(workspacePathExists).not.toHaveBeenCalled();
  });

  it('skips prefill and logs a warning when BOOTSTRAP.md is a directory instead of a regular file', async () => {
    getWorkspaceFileMetadata.mockResolvedValueOnce({ isFile: false, isDir: true });
    await render();
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
    expect(logWarn).toHaveBeenCalledWith(
      'Skipping assistant bootstrap because BOOTSTRAP.md is not a regular file',
      expect.objectContaining({ sessionId: 'claw-1', workspaceId: 'assistant-default', isDir: true }),
    );
  });

  it('skips prefill and preserves warning logs when BOOTSTRAP.md is unreadable even if its path contains ENOENT', async () => {
    const pathWithEnoent = '/assistants/ENOENT-dir';
    readWorkspaceFile.mockRejectedValueOnce(
      new Error(`Failed to read file '${pathWithEnoent}/BOOTSTRAP.md': Permission denied (os error 13)`),
    );
    await render(session({ workspacePath: pathWithEnoent }));
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
    expect(logWarn).toHaveBeenCalledWith(
      'Failed to prepare assistant bootstrap draft',
      expect.objectContaining({ sessionId: 'claw-1', workspaceId: 'assistant-default' }),
    );
  });

  it('stays silent on TOCTOU deletion between workspacePathExists and getWorkspaceFileMetadata', async () => {
    getWorkspaceFileMetadata.mockRejectedValueOnce(
      new Error('Failed to stat /assistants/default/BOOTSTRAP.md: No such file or directory (os error 2)'),
    );
    await render();
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('stays silent on SSH remote metadata missing error during bootstrap probe', async () => {
    getWorkspaceFileMetadata.mockRejectedValueOnce(
      new Error('Remote file does not exist: /home/user/assistant/BOOTSTRAP.md'),
    );
    await render(session({
      workspaceId: 'remote-assistant', remoteConnectionId: 'ssh-host', workspacePath: '/home/user/assistant',
    }));
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('does not replace a user draft or restore an explicitly cleared template', async () => {
    sessionComposerStore.getState().setValue('claw-1', 'My own request');
    await render();
    expect(workspacePathExists).not.toHaveBeenCalled();
    sessionComposerStore.getState().clearDraft('claw-1');
    await render(session({ sessionId: 'other', mode: 'Standard' }));
    await render();
    expect(workspacePathExists).not.toHaveBeenCalled();
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
  });

  it('preserves typing while the bootstrap check is in flight', async () => {
    let finish!: (exists: boolean) => void;
    workspacePathExists.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    await render();
    sessionComposerStore.getState().setValue('claw-1', 'Already typing');
    await act(async () => finish(true));
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('Already typing');
  });

  it('does not refill or restart initialization after the user stops the submitted turn', async () => {
    await render();
    sessionComposerStore.getState().clearDraft('claw-1');
    await render(session({
      lastSubmittedMode: 'Claw',
      dialogTurns: [{
        id: 'bootstrap-turn', sessionId: 'claw-1', status: 'cancelled', startTime: 1,
        userMessage: { id: 'user-1', content: 'Initialize', timestamp: 1 }, modelRounds: [],
      }],
    }));
    expect(workspacePathExists).toHaveBeenCalledTimes(1);
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
    expect(submit).not.toHaveBeenCalled();
  });

  it('discards a late result after changing sessions', async () => {
    let finish!: (exists: boolean) => void;
    workspacePathExists.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    await render();
    await render(session({ sessionId: 'other', mode: 'Standard' }));
    await act(async () => finish(true));
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
    expect(sessionComposerStore.getState().getDraft('other').value).toBe('');
  });

  it('routes remote workspace probes through the owning workspace ID and never falls back to a local file', async () => {
    workspacePathExists.mockRejectedValueOnce(new Error('Remote host is offline'));
    await render(session({
      workspaceId: 'remote-assistant', remoteConnectionId: 'ssh-host', workspacePath: '/home/user/assistant/',
    }));
    expect(workspacePathExists).toHaveBeenCalledExactlyOnceWith('remote-assistant', '/home/user/assistant/BOOTSTRAP.md');
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
  });

  it('does not read anything for a session without a workspace ID', async () => {
    await render(session({ workspaceId: undefined }));
    expect(workspacePathExists).not.toHaveBeenCalled();
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
  });

  it('rejects a late peer result even when the new surface has the same session id', async () => {
    let finish!: (exists: boolean) => void;
    workspacePathExists.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    await render();
    activateSurface('peer:other');
    await act(async () => finish(true));
    expect(sessionComposerStore.getState().getDraft('claw-1').value).toBe('');
  });
});
