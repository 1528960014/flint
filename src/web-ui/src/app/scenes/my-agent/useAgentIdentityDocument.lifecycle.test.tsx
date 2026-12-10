// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseIdentityDocument } from './identityDocument';
import { useAgentIdentityDocument, type AgentIdentityWorkspaceRef, type UseAgentIdentityDocumentResult } from './useAgentIdentityDocument';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type FileChange = { kind: string; path: string; from?: string };
const host = vi.hoisted(() => ({
  readWorkspaceFile: vi.fn(),
  writeWorkspaceFile: vi.fn(),
  getFileMetadata: vi.fn(),
  listen: vi.fn<(_event: string, callback: (events: FileChange[]) => void) => () => void>(),
}));
vi.mock('@/infrastructure/api/service-api/WorkspaceAPI', () => ({ workspaceAPI: host }));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: { listen: host.listen } }));
vi.mock('@/shared/services/ide-control', () => ({ ideControl: { navigation: { goToFile: vi.fn() } } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const A = { id: 'a', rootPath: '/logical/a' };
const B = { id: 'b', rootPath: '/logical/b' };

describe('identity document lifetime', () => {
  let root: Root | null;
  let result: UseAgentIdentityDocumentResult;
  const unlisten = vi.fn();

  function Harness({ workspace }: { workspace: AgentIdentityWorkspaceRef }) {
    result = useAgentIdentityDocument(workspace);
    return null;
  }
  async function render(workspace: AgentIdentityWorkspaceRef) {
    await act(async () => root!.render(<Harness workspace={workspace} />));
  }
  function unmount() {
    root!.unmount();
    root = null;
  }
  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    root = createRoot(document.createElement('div'));
    host.readWorkspaceFile.mockImplementation(async (id: string) => 'body of ' + id);
    host.writeWorkspaceFile.mockResolvedValue(undefined);
    host.getFileMetadata.mockResolvedValue({ resolvedPath: 'C:\\resolved' });
    host.listen.mockReturnValue(unlisten);
  });
  afterEach(() => {
    if (root) act(unmount);
    vi.useRealTimers();
  });

  it('flushes edits batched with unmount exactly once, without waiting for the debounce', async () => {
    await render(A);
    act(() => {
      result.updateField('name', 'changed');
      result.updateField('vibe', 'calm');
      unmount();
    });
    expect(host.writeWorkspaceFile).toHaveBeenCalledTimes(1);
    const [id, path, content] = host.writeWorkspaceFile.mock.calls[0];
    expect([id, path]).toEqual(['a', '/logical/a/IDENTITY.md']);
    expect(parseIdentityDocument(content)).toMatchObject({ name: 'changed', vibe: 'calm', body: 'body of a' });
    await advance(2000);
    expect(host.writeWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it.each([B, { ...A, rootPath: B.rootPath }, { ...A, id: B.id }])(
    'flushes to the previous workspace and ignores its late save/read after switching to %o',
    async (next) => {
      const oldRead = deferred<string>();
      const oldWrite = deferred<void>();
      host.writeWorkspaceFile.mockReturnValueOnce(oldWrite.promise);
      await render(A);
      host.readWorkspaceFile.mockReturnValueOnce(oldRead.promise);
      const previous = result;
      act(() => { void previous.reload(); });
      act(() => result.updateField('name', 'only in A'));
      await advance(799);
      expect(host.writeWorkspaceFile).not.toHaveBeenCalled();

      host.readWorkspaceFile.mockResolvedValueOnce('new file');
      await render(next);
      expect(host.writeWorkspaceFile).toHaveBeenCalledTimes(1);
      expect(host.writeWorkspaceFile).toHaveBeenCalledWith('a', '/logical/a/IDENTITY.md', expect.stringContaining('only in A'));
      await act(async () => {
        previous.updateField('name', 'stale callback');
        await previous.reload();
        oldRead.resolve('late read of A');
        oldWrite.resolve();
      });
      expect(result.document.body).toBe('new file');
      expect(result.originalDocument).toEqual(result.document);
      expect(result.saveStatus).toBe('idle');
      expect(result.error).toBeNull();
      await advance(2000);
      expect(host.readWorkspaceFile).toHaveBeenCalledTimes(3);
      expect(host.writeWorkspaceFile).toHaveBeenCalledTimes(1);
    },
  );

  it('does not overwrite unread data if an edit races the initial load and unmount', async () => {
    const initialRead = deferred<string>();
    host.readWorkspaceFile.mockReturnValueOnce(initialRead.promise);
    await render(A);
    expect(result.loading).toBe(true);
    act(() => { result.updateField('avatar', 'new'); unmount(); });
    await act(async () => initialRead.resolve('existing content'));
    await advance(800);
    expect(host.writeWorkspaceFile).not.toHaveBeenCalled();
  });

  it('waits for a departing editor’s flush when a new instance opens the same file', async () => {
    const write = deferred<void>();
    host.writeWorkspaceFile.mockReturnValueOnce(write.promise);
    await render(A);
    act(() => { result.updateField('name', 'saved avatar'); unmount(); });
    expect(host.writeWorkspaceFile).toHaveBeenCalledOnce();
    root = createRoot(document.createElement('div'));
    await render(A);
    expect(host.readWorkspaceFile).toHaveBeenCalledTimes(1);
    host.readWorkspaceFile.mockResolvedValueOnce(host.writeWorkspaceFile.mock.calls[0][2]);
    await act(async () => write.resolve());
    expect(result.document.name).toBe('saved avatar');
  });

  it('orders a teardown save behind a write already in flight', async () => {
    const first = deferred<void>();
    host.writeWorkspaceFile.mockReturnValueOnce(first.promise);
    await render(A);
    act(() => result.updateField('name', 'first'));
    await advance(800);
    act(() => {
      result.updateField('name', 'last');
      unmount();
    });
    expect(host.writeWorkspaceFile).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve());
    expect(host.writeWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(host.writeWorkspaceFile).toHaveBeenNthCalledWith(2, 'a', '/logical/a/IDENTITY.md', expect.stringContaining('name: last'));
  });

  it.each(['resolve', 'reject'])('does not subscribe when metadata settles after unmount (%s)', async (outcome) => {
    const metadata = deferred<{ resolvedPath: string }>();
    host.getFileMetadata.mockReturnValueOnce(metadata.promise);
    await render(A);
    expect(host.getFileMetadata).toHaveBeenCalledWith(A.rootPath);
    act(unmount);
    await act(async () => {
      if (outcome === 'resolve') metadata.resolve({ resolvedPath: '/real/a' });
      else metadata.reject(new Error('metadata unavailable'));
    });
    expect(host.listen).not.toHaveBeenCalled();
  });

  it.each(['resolved', 'fallback'])('matches identity file changes and renames at the %s root only', async (mode) => {
    if (mode === 'fallback') host.getFileMetadata.mockRejectedValueOnce(new Error('unavailable'));
    const directory = mode === 'fallback' ? A.rootPath : 'c:/resolved';
    const path = directory + '/IDENTITY.md';
    await render(A);
    expect(host.listen).toHaveBeenCalledWith('file-system-changed', expect.any(Function));
    const emit = host.listen.mock.calls[0][1];
    act(() => emit([{ kind: 'modify', path: directory + '/sub/IDENTITY.md' }]));
    await advance(300);
    expect(host.readWorkspaceFile).toHaveBeenCalledTimes(1);
    act(() => emit([{ kind: 'rename', path: '/elsewhere/moved', from: path }]));
    await advance(300);
    expect(host.readWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(host.readWorkspaceFile).toHaveBeenLastCalledWith('a', '/logical/a/IDENTITY.md');

    act(() => {
      result.updateField('body', 'unsaved');
      emit([{ kind: 'rename', path, from: '/elsewhere/moved' }]);
    });
    expect(result.hasExternalUpdate).toBe(true);
    expect(result.document.body).toBe('unsaved');
    act(unmount);
    act(() => emit([{ kind: 'modify', path }]));
    await advance(2000);
    expect(host.readWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});
