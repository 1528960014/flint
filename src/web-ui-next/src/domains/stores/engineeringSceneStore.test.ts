import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerDraftGuard, hasAtRiskEditorDrafts, useDraftGuardPrompt } from '../draftGuard';
import { daemonEventStream, daemonRpc, daemonSdk } from '@/daemon-sdk';
// eslint-disable-next-line no-restricted-imports -- unit test importing its own subject
import {
  subscribeEngineeringTerminalEvents,
  useEngineeringSceneStore,
  type NormalizedTerminalEvent,
} from './engineeringSceneStore';

describe('engineeringSceneStore', () => {
  beforeEach(() => {
    useEngineeringSceneStore.getState().reset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    useEngineeringSceneStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('loads and sorts directory entries via daemonSdk.workspace (normalizing Rust children payload) and caches expanded dirs', async () => {
    const rpcSpy = vi.spyOn(daemonRpc, 'invoke').mockResolvedValueOnce({
      children: [
        { name: 'README.md', path: '/repo/README.md', isDirectory: false, lastModified: 100 },
        { name: 'src', path: '/repo/src', isDirectory: true, lastModified: 200 },
        { name: 'package.json', path: '/repo/package.json', isDirectory: false, lastModified: 300 },
      ],
      total: 3,
      hasMore: false,
      offset: 0,
      limit: 500,
    });

    const entries = await useEngineeringSceneStore.getState().loadDirectory('/repo');
    expect(entries.map(e => e.name)).toEqual(['src', 'package.json', 'README.md']);
    expect(entries[0]?.isDirectory).toBe(true);
    expect(entries[0]?.mtimeMs).toBe(200_000);

    // Second load uses cache without RPC call
    const cached = await useEngineeringSceneStore.getState().loadDirectory('/repo');
    expect(cached).toHaveLength(3);
    expect(rpcSpy).toHaveBeenCalledTimes(1);

    // Toggle directory expands and loads sub-directory
    rpcSpy.mockResolvedValueOnce({
      path: '/repo/src',
      entries: [{ name: 'index.ts', path: '/repo/src/index.ts', isDirectory: false }],
      total: 1,
      hasMore: false,
    });
    await useEngineeringSceneStore.getState().toggleDirectory('/repo/src');
    expect(useEngineeringSceneStore.getState().expandedDirs['/repo/src']).toBe(true);
    expect(useEngineeringSceneStore.getState().directoryCache['/repo/src']?.[0]?.name).toBe('index.ts');
  });

  it('manages open files, dirty drafts, save, diff mode with HEAD fallback, and closing tabs', async () => {
    vi.spyOn(daemonSdk.workspace, 'readFileContent').mockResolvedValueOnce({
      path: '/repo/src/app.ts',
      content: 'const v = 1;\n',
    });
    const writeSpy = vi.spyOn(daemonSdk.workspace, 'writeFileContent').mockResolvedValueOnce(undefined);
    const rpcSpy = vi.spyOn(daemonRpc, 'invoke').mockResolvedValueOnce('const v = 0;\n');

    await useEngineeringSceneStore.getState().openFile('/repo/src/app.ts', '/repo');
    const opened = useEngineeringSceneStore.getState().openFiles['/repo/src/app.ts'];
    expect(opened?.content).toBe('const v = 1;\n');
    expect(opened?.dirty).toBe(false);

    useEngineeringSceneStore.getState().updateFileDraft('/repo/src/app.ts', 'const v = 2;\n');
    expect(useEngineeringSceneStore.getState().openFiles['/repo/src/app.ts']?.dirty).toBe(true);

    await useEngineeringSceneStore.getState().toggleFileDiffMode('/repo/src/app.ts', '/repo');
    expect(rpcSpy).toHaveBeenCalledWith(
      'git_get_file_content',
      { repoPath: '/repo', filePath: 'src/app.ts', commit: 'HEAD' },
      expect.objectContaining({ idempotent: true }),
    );
    expect(useEngineeringSceneStore.getState().openFiles['/repo/src/app.ts']?.diffMode).toBe(true);
    expect(useEngineeringSceneStore.getState().openFiles['/repo/src/app.ts']?.originalContent).toBe('const v = 0;\n');

    await useEngineeringSceneStore.getState().saveFile('/repo/src/app.ts');
    expect(writeSpy).toHaveBeenCalledWith(
      '/repo/src/app.ts',
      'const v = 2;\n',
      expect.objectContaining({ workspacePath: '/repo', expectedHash: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    );
    expect(useEngineeringSceneStore.getState().openFiles['/repo/src/app.ts']?.dirty).toBe(false);

    await useEngineeringSceneStore.getState().closeFile('/repo/src/app.ts');
    expect(useEngineeringSceneStore.getState().openFileOrder).toEqual([]);
    expect(useEngineeringSceneStore.getState().activeFilePath).toBeNull();
  });

  const editor = useEngineeringSceneStore.getState;
  const prompt = () => useDraftGuardPrompt.getState().prompt;
  const file = '/repo/file';
  const scope = { workspaceId: 'owner', workspacePath: '/repo' };
  const open = (signal?: AbortSignal) => editor().openFile(file, scope.workspacePath, signal, scope.workspaceId);

  it('blocks writes after failed/truncated reads, but accepts a successfully read empty file', async () => {
    const read = vi.spyOn(daemonSdk.workspace, 'readFileContent')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ path: file, content: 'prefix', truncated: true })
      .mockResolvedValueOnce({ path: file, content: '' });
    const write = vi.spyOn(daemonSdk.workspace, 'writeFileContent').mockResolvedValue();
    for (let i = 0; i < 2; ++i) {
      await open();
      expect(editor().openFiles[file]).toMatchObject({ loaded: false, loading: false, dirty: false });
      editor().updateFileDraft(file, 'not based on a complete read');
      expect(await editor().saveFile(file)).toBe(false);
      expect(write).not.toHaveBeenCalled();
    }
    await open();
    expect(read).toHaveBeenLastCalledWith(file, scope, undefined);
    editor().updateFileDraft(file, 'first edit');
    expect(await editor().saveFile(file)).toBe(true);
    expect(write).toHaveBeenCalledWith(file, 'first edit', {
      ...scope,
      expectedHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    });
  });

  it('ignores stale reads and Monaco commands after the same path is reopened by another owner', async () => {
    let reply!: (value: { path: string; content: string }) => void;
    vi.spyOn(daemonSdk.workspace, 'readFileContent')
      .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }))
      .mockResolvedValueOnce({ path: file, content: 'new owner' });
    const write = vi.spyOn(daemonSdk.workspace, 'writeFileContent');
    const read = open();
    const oldId = editor().openFiles[file]!.instanceId;
    await editor().closeFile(file);
    await editor().openFile(file, '/repo', undefined, 'another');
    reply({ path: file, content: 'old owner' });
    await read;
    editor().updateFileDraft(file, 'stale edit', oldId);
    expect(await editor().saveFile(file, oldId)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(editor().openFiles[file]).toMatchObject({ workspaceId: 'another', content: 'new owner', dirty: false });
  });

  it('serializes saves of consecutive edits; a completed write only advances its own baseline', async () => {
    vi.spyOn(daemonSdk.workspace, 'readFileContent').mockResolvedValue({ path: file, content: 'base' });
    const replies: Array<() => void> = [];
    const write = vi.spyOn(daemonSdk.workspace, 'writeFileContent')
      .mockImplementation(() => new Promise<void>(resolve => { replies.push(resolve); }));
    await open();
    editor().updateFileDraft(file, 'one');
    const first = editor().saveFile(file);
    editor().updateFileDraft(file, 'two');
    const second = editor().saveFile(file);
    const joined = editor().saveFile(file);
    await Promise.resolve();
    expect(write).toHaveBeenCalledTimes(1);
    replies[0]!();
    expect(await first).toBe(false);
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(editor().openFiles[file]).toMatchObject({ content: 'two', savedContent: 'one', dirty: true, saving: true });
    replies[1]!();
    expect(await Promise.all([second, joined])).toEqual([true, true]);
    expect(editor().openFiles[file]).toMatchObject({ content: 'two', savedContent: 'two', dirty: false, saving: false });
    expect(write.mock.calls).toEqual([
      [file, 'one', { ...scope, expectedHash: 'cae662172fd450bb0cd710a769079c05bfc5d8e35efa6576edc7d0377afdd4a2' }],
      [file, 'two', { ...scope, expectedHash: '7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed' }],
    ]);
  });

  it('keeps a tab on save failure without rereading, and never accepts discard of a later revision', async () => {
    const read = vi.spyOn(daemonSdk.workspace, 'readFileContent').mockResolvedValue({ path: file, content: 'base' });
    vi.spyOn(daemonSdk.workspace, 'writeFileContent').mockRejectedValue(new Error('disk full'));
    await open();
    editor().updateFileDraft(file, 'local');
    const close = editor().closeFile(file);
    await answerDraftGuard(prompt()!.id, 'save');
    expect(await close).toBe(false);
    await open();
    expect(read).toHaveBeenCalledTimes(1);
    expect(editor().openFiles[file]).toMatchObject({ content: 'local', error: 'disk full', dirty: true });
    const again = editor().closeFile(file);
    editor().updateFileDraft(file, 'later edit');
    await answerDraftGuard(prompt()!.id, 'discard');
    expect(await again).toBe(false);
    expect(editor().openFiles[file]?.content).toBe('later edit');
    expect(hasAtRiskEditorDrafts()).toBe(true);
  });

  it('discard waits for an in-flight write; a failed write cannot silently authorize closing', async () => {
    vi.spyOn(daemonSdk.workspace, 'readFileContent').mockResolvedValue({ path: file, content: 'base' });
    let fail!: (error: Error) => void;
    vi.spyOn(daemonSdk.workspace, 'writeFileContent').mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    await open();
    editor().updateFileDraft(file, 'first');
    const saving = editor().saveFile(file);
    editor().updateFileDraft(file, 'base');
    expect(hasAtRiskEditorDrafts()).toBe(true);
    const close = editor().closeFile(file);
    const discard = answerDraftGuard(prompt()!.id, 'discard');
    await Promise.resolve();
    expect(prompt()?.busy).toBe(true);
    expect(editor().activeFilePath).toBe(file);
    fail(new Error('offline'));
    await discard;
    expect(await saving).toBe(false);
    expect(await close).toBe(false);
    expect(editor().openFiles[file]).toMatchObject({ content: 'base', error: 'offline', saving: false });
  });

  it('refreshes git status/branches/worktrees via daemonSdk.git, handles stage/unstage/commit/branch/worktree ops, and builds untracked diff', async () => {
    const rpcSpy = vi.spyOn(daemonRpc, 'invoke').mockImplementation(async cmd => {
      if (cmd === 'git_is_repository') return true;
      if (cmd === 'git_get_status') {
        return {
          current_branch: 'main',
          ahead: 1,
          behind: 0,
          staged: [{ path: 'a.ts', status: 'M' }],
          unstaged: [{ path: 'b.ts', status: 'M' }],
          untracked: ['new.ts'],
        };
      }
      if (cmd === 'git_get_enhanced_branches') {
        return [
          { name: 'main', current: true, remote: false },
          { name: 'feat/ui', current: false, remote: false },
        ];
      }
      if (cmd === 'git_list_worktrees') {
        return [{ path: '/repo', branch: 'main', head: 'abc1234', is_main: true }];
      }
      if (['git_add_files', 'git_reset_files', 'git_checkout_branch', 'git_create_branch', 'git_remove_worktree'].includes(cmd)) return { success: true, error: null, output: '', data: {}, duration: 1 };
      if (cmd === 'git_add_worktree') {
        return { path: '/repo-wt', branch: 'wt-1', head: 'def' };
      }
      if (cmd === 'read_file_content') {
        return { path: '/repo/new.ts', content: 'export const x = 1;' };
      }
      return undefined;
    });

    await useEngineeringSceneStore.getState().refreshGit('/repo');
    const repo = useEngineeringSceneStore.getState().gitByRepo['/repo'];
    expect(repo?.isRepo).toBe(true);
    expect(repo?.status?.branch).toBe('main');
    expect(repo?.status?.staged).toHaveLength(1);
    expect(repo?.worktrees).toHaveLength(1);
    expect(repo?.worktrees[0]?.isMain).toBe(true);

    await useEngineeringSceneStore.getState().selectGitFile('/repo', {
      path: 'new.ts',
      staged: false,
      untracked: true,
    });
    expect(useEngineeringSceneStore.getState().gitByRepo['/repo']?.selectedDiff).toContain('+export const x = 1;');

    const commitSpy = vi.spyOn(daemonSdk.git, 'commit').mockResolvedValue({ success: true, error: null, output: '', data: {}, duration: 1 });

    await useEngineeringSceneStore.getState().stageFiles('/repo', ['b.ts']);
    expect(rpcSpy).toHaveBeenCalledWith('git_add_files', { repoPath: '/repo', files: ['b.ts'] }, expect.any(Object));

    await useEngineeringSceneStore.getState().unstageFiles('/repo', ['a.ts']);
    expect(rpcSpy).toHaveBeenCalledWith(
      'git_reset_files',
      { repoPath: '/repo', files: ['a.ts'], staged: true },
      expect.any(Object),
    );

    await useEngineeringSceneStore.getState().commitChanges('/repo', 'feat: test');
    expect(commitSpy).toHaveBeenCalledWith('/repo', 'feat: test');

    await useEngineeringSceneStore.getState().checkoutBranch('/repo', 'feat/ui');
    expect(rpcSpy).toHaveBeenCalledWith('git_checkout_branch', { repoPath: '/repo', branchName: 'feat/ui' }, expect.any(Object));

    await useEngineeringSceneStore.getState().createBranch('/repo', 'feat/new', 'main');
    expect(rpcSpy).toHaveBeenCalledWith(
      'git_create_branch',
      { repoPath: '/repo', branchName: 'feat/new', startPoint: 'main' },
      expect.any(Object),
    );

    const wt = await useEngineeringSceneStore.getState().addWorktree('/repo', 'wt-1', true);
    expect(wt.path).toBe('/repo-wt');

    await useEngineeringSceneStore.getState().removeWorktree('/repo', '/repo-wt', false);
    expect(rpcSpy).toHaveBeenCalledWith(
      'git_remove_worktree',
      { repoPath: '/repo', worktreePath: '/repo-wt', force: false },
      expect.any(Object),
    );
  });

  it('does not attach an old PTY in the next or unbound workspace', async () => {
    const store = useEngineeringSceneStore.getState();
    const list = vi.spyOn(daemonSdk.terminal, 'list').mockResolvedValue([]);
    vi.spyOn(daemonSdk.terminal, 'getShells').mockResolvedValue([]);
    await store.loadTerminals('a');
    vi.spyOn(daemonSdk.terminal, 'create').mockImplementationOnce(async () => {
      await store.loadTerminals('b');
      return { id: 'a-pty', workspaceId: 'a', title: 'A', cwd: '/a', shell: 'shell', rows: 24, cols: 80, alive: true };
    });
    await store.createTerminal({ workspaceId: 'a' });
    expect(useEngineeringSceneStore.getState().terminalOrder).toEqual([]);
    await store.loadTerminals(null);
    expect(list).toHaveBeenCalledTimes(2);
    await expect(store.createTerminal({ workspaceId: 'a' })).rejects.toThrow();
  });

  it('manages terminal sessions and normalizes daemon terminal_event updates', async () => {
    vi.spyOn(daemonSdk.terminal, 'getShells').mockResolvedValueOnce([
      { id: 'pwsh-1', name: 'PowerShell 7', path: 'pwsh.exe', isDefault: true },
    ]);
    const rpcSpy = vi.spyOn(daemonRpc, 'invoke').mockImplementation(async cmd => {
      if (cmd === 'terminal_list') {
        return [{ id: 't1', name: 'pwsh', cwd: '/repo', shellType: 'PowerShellCore', cols: 80, rows: 24, status: 'running' }];
      }
      if (cmd === 'terminal_create') {
        return { id: 't2', name: 'bash', cwd: '/repo', shellType: 'Bash', cols: 100, rows: 30, status: 'running' };
      }
      if (cmd === 'terminal_get_history') {
        return { data: 'hello\r\n' };
      }
      return undefined;
    });

    await useEngineeringSceneStore.getState().loadTerminals('ws-1');
    expect(useEngineeringSceneStore.getState().terminalOrder).toEqual(['t1']);
    expect(useEngineeringSceneStore.getState().terminalsById.t1?.alive).toBe(true);

    const created = await useEngineeringSceneStore.getState().createTerminal({ workspaceId: 'ws-1', cwd: '/repo', title: 'bash' });
    expect(created.id).toBe('t2');
    expect(useEngineeringSceneStore.getState().activeTerminalId).toBe('t2');

    await useEngineeringSceneStore.getState().writeTerminal('t2', 'ls\r');
    expect(rpcSpy).toHaveBeenCalledWith('terminal_write', { sessionId: 't2', data: 'ls\r' }, expect.any(Object));

    await useEngineeringSceneStore.getState().resizeTerminal('t2', 120, 40);
    expect(useEngineeringSceneStore.getState().terminalsById.t2?.cols).toBe(120);

    const history = await useEngineeringSceneStore.getState().getTerminalHistory('t2');
    expect(history).toBe('hello\r\n');

    const eventBus: { handler: ((payload: unknown) => void) | null } = { handler: null };
    vi.spyOn(daemonEventStream, 'listen').mockImplementation((_ev, listener) => {
      eventBus.handler = listener;
      return () => {
        eventBus.handler = null;
      };
    });

    const received: NormalizedTerminalEvent[] = [];
    const unsub = subscribeEngineeringTerminalEvents(ev => received.push(ev));
    eventBus.handler?.({ type: 'Data', payload: { session_id: 't2', data: 'ok' } });
    eventBus.handler?.({ type: 'Exit', payload: { session_id: 't2', exit_code: 0 } });
    expect(received).toEqual([
      { type: 'data', terminalId: 't2', data: 'ok' },
      { type: 'exit', terminalId: 't2', exitCode: 0 },
    ]);
    expect(useEngineeringSceneStore.getState().terminalsById.t2?.alive).toBe(false);
    unsub();

    await useEngineeringSceneStore.getState().closeTerminal('t2');
    expect(useEngineeringSceneStore.getState().terminalOrder).toEqual(['t1']);
    expect(useEngineeringSceneStore.getState().activeTerminalId).toBe('t1');
  });

  it('detects FILE_CONFLICT via expectedHash CAS and supports 3-way cancel, reload, and overwrite', async () => {
    const readSpy = vi.spyOn(daemonSdk.workspace, 'readFileContent')
      .mockResolvedValueOnce({ path: '/repo/doc.ts', content: 'v1' })
      .mockResolvedValueOnce({ path: '/repo/doc.ts', content: 'external-v2' })
      .mockResolvedValueOnce({ path: '/repo/doc.ts', content: 'external-v3' });
    const writeSpy = vi.spyOn(daemonSdk.workspace, 'writeFileContent')
      .mockRejectedValueOnce(new Error('FILE_CONFLICT: File changed after it was read'))
      .mockRejectedValueOnce(new Error('FILE_CONFLICT: File changed after it was read'))
      .mockResolvedValueOnce(undefined);

    await useEngineeringSceneStore.getState().openFile('/repo/doc.ts', '/repo');
    useEngineeringSceneStore.getState().updateFileDraft('/repo/doc.ts', 'local-draft');

    // First save hits FILE_CONFLICT: keeps draft dirty and records conflict baseline
    expect(await useEngineeringSceneStore.getState().saveFile('/repo/doc.ts')).toBe(false);
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.dirty).toBe(true);
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.content).toBe('local-draft');
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.conflict?.diskContent).toBe('external-v2');

    // Cancel clears conflict modal without losing local-draft
    expect(await useEngineeringSceneStore.getState().resolveFileConflict('/repo/doc.ts', 'cancel')).toBe(false);
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.content).toBe('local-draft');
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.dirty).toBe(true);

    // Retry hits conflict again, then overwrite saves against the fresh external-v3 hash
    expect(await useEngineeringSceneStore.getState().saveFile('/repo/doc.ts')).toBe(false);
    expect(await useEngineeringSceneStore.getState().resolveFileConflict('/repo/doc.ts', 'overwrite')).toBe(true);
    expect(writeSpy).toHaveBeenCalledTimes(3);
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.dirty).toBe(false);
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.savedContent).toBe('local-draft');

    // Reload path replaces buffer with disk baseline and clears dirty
    readSpy.mockResolvedValueOnce({ path: '/repo/doc.ts', content: 'external-v4' });
    writeSpy.mockRejectedValueOnce(new Error('FILE_CONFLICT: File changed'));
    useEngineeringSceneStore.getState().updateFileDraft('/repo/doc.ts', 'local-draft-2');
    expect(await useEngineeringSceneStore.getState().saveFile('/repo/doc.ts')).toBe(false);
    expect(await useEngineeringSceneStore.getState().resolveFileConflict('/repo/doc.ts', 'reload')).toBe(true);
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.content).toBe('external-v4');
    expect(useEngineeringSceneStore.getState().openFiles['/repo/doc.ts']?.dirty).toBe(false);
  });
});
