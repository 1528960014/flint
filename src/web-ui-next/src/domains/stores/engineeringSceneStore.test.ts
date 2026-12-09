import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    expect(entries[0]?.mtimeMs).toBe(200);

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
    expect(writeSpy).toHaveBeenCalledWith('/repo/src/app.ts', 'const v = 2;\n');
    expect(useEngineeringSceneStore.getState().openFiles['/repo/src/app.ts']?.dirty).toBe(false);

    useEngineeringSceneStore.getState().closeFile('/repo/src/app.ts');
    expect(useEngineeringSceneStore.getState().openFileOrder).toEqual([]);
    expect(useEngineeringSceneStore.getState().activeFilePath).toBeNull();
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

    const commitSpy = vi.spyOn(daemonSdk.git, 'commit').mockResolvedValue(undefined);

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
});
