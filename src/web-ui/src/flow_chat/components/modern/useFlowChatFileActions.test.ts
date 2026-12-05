// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openFileThroughSession: vi.fn().mockReturnValue(false),
  sessionWorkspaceId: vi.fn<(sessionId?: string) => string | undefined>(),
  openFile: vi.fn(),
  notifyError: vi.fn(),
}));

vi.mock('../../session-drivers/sessionFileNavigation', () => ({
  openFileThroughSession: mocks.openFileThroughSession,
  sessionWorkspaceId: mocks.sessionWorkspaceId,
}));
vi.mock('@/shared/services/FileTabManager', () => ({
  fileTabManager: { openFile: mocks.openFile },
}));
vi.mock('@/shared/notification-system', () => ({
  notificationService: { error: mocks.notifyError },
}));
vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

import { useFlowChatFileActions } from './useFlowChatFileActions';

describe('useFlowChatFileActions session artifact URI resolution', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    mocks.openFileThroughSession.mockReset().mockReturnValue(false);
    mocks.sessionWorkspaceId.mockReset();
    mocks.openFile.mockReset();
    mocks.notifyError.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function mountHook(options: Parameters<typeof useFlowChatFileActions>[0]) {
    let actions!: ReturnType<typeof useFlowChatFileActions>;
    function Harness() {
      actions = useFlowChatFileActions(options);
      return null;
    }
    act(() => root.render(React.createElement(Harness)));
    return actions;
  }

  it('resolves openbitfun:// and flint:// current-session URIs against owning (workspaceId, sessionId)', () => {
    mocks.sessionWorkspaceId.mockImplementation((sid) => (sid === 'sess-left' ? 'ws-left' : 'ws-right'));
    const leftActions = mountHook({ sessionId: 'sess-left', workspacePath: '/ws/left' });

    leftActions.handleFileViewRequest(
      'openbitfun://current-session/artifacts/report.md#L10-L20',
      'report.md',
      { start: 10, end: 20 },
    );
    expect(mocks.openFile).toHaveBeenCalledWith(expect.objectContaining({
      filePath: 'openbitfun://runtime/ws-left/sessions/sess-left/artifacts/report.md#L10-L20',
      fileName: 'report.md',
      workspaceId: 'ws-left',
      jumpToRange: { start: 10, end: 20 },
    }));

    const rightCallback = vi.fn();
    const rightActions = mountHook({
      sessionId: 'sess-right',
      workspacePath: '/ws/right',
      onFileViewRequest: rightCallback,
    });
    rightActions.handleFileViewRequest(
      'flint://current-session/artifacts/plan.md:42',
      'plan.md',
      { start: 42 },
    );
    expect(rightCallback).toHaveBeenCalledWith(
      'openbitfun://runtime/ws-right/sessions/sess-right/artifacts/plan.md:42',
      'plan.md',
      { start: 42 },
    );
  });

  it('rejects traversal and unknown scopes with an error notification instead of opening', () => {
    mocks.sessionWorkspaceId.mockReturnValue('ws-1');
    const onFileViewRequest = vi.fn();
    const actions = mountHook({ sessionId: 'sess-1', onFileViewRequest });

    actions.handleFileViewRequest('openbitfun://current-session/../secret.txt', 'secret.txt');
    actions.handleFileViewRequest('flint://unknown/file.txt', 'file.txt');

    expect(onFileViewRequest).not.toHaveBeenCalled();
    expect(mocks.openFile).not.toHaveBeenCalled();
    expect(mocks.notifyError).toHaveBeenCalledTimes(2);
  });
});
