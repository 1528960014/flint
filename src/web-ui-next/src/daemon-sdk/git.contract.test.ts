import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitDomain } from './domains/git';
import { daemonRpc } from './rpcClient';

const git = createGitDomain(daemonRpc);
afterEach(() => vi.restoreAllMocks());

describe('daemon-rpc/git.rs wire contract', () => {
  it('resolves the repo outside params and all diff options inside params', async () => {
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValue('patch');
    const params = { files: ['a b'], staged: true, reviewSafe: true, stat: false, source: 'HEAD~1', target: 'HEAD' };
    const signal = new AbortController().signal;
    await expect(git.getDiff('/repo', params, signal)).resolves.toBe('patch');
    expect(invoke).toHaveBeenCalledWith('git_get_diff', { repoPath: '/repo', params },
      expect.objectContaining({ signal, idempotent: true }));
  });

  it('passes network options in params, preserves GitOperationResult and does not retry writes', async () => {
    const result = { success: true, error: null, output: 'ok', data: { remote: 'origin' }, duration: 25 };
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValue(result);
    const push = { remote: 'fork', branch: 'topic', setUpstream: true, force: false };
    const pull = { remote: 'fork', branch: 'topic', rebase: true };
    await expect(git.push('/repo', push)).resolves.toEqual(result);
    await expect(git.pull('/repo', pull)).resolves.toEqual(result);
    const options = expect.objectContaining({ idempotent: false, timeoutTier: 'heavy' });
    expect(invoke).toHaveBeenCalledWith('git_push', { repoPath: '/repo', params: push }, options);
    expect(invoke).toHaveBeenCalledWith('git_pull', { repoPath: '/repo', params: pull }, options);
    invoke.mockRejectedValueOnce(new Error('remote state is unknown'));
    await expect(git.push('/repo')).rejects.toThrow('remote state is unknown');
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('keeps worktree arguments flat and reads camelCase lock/prune/main metadata', async () => {
    const wt = { branch: 'topic', path: '/repo/.worktrees/topic', head: 'abc', isMain: false, isLocked: true, isPrunable: false };
    const result = { success: true, output: '', error: null, duration: 10, data: { worktree_path: wt.path, force: true } };
    const invoke = vi.spyOn(daemonRpc, 'invoke')
      .mockResolvedValueOnce([wt]).mockResolvedValueOnce(wt).mockResolvedValueOnce(result);
    expect(await git.listWorktrees('/repo')).toEqual([wt]);
    expect(await git.addWorktree('/repo', 'topic', true)).toEqual(wt);
    expect(await git.removeWorktree('/repo', wt.path, true)).toEqual(result);
    expect(invoke).toHaveBeenCalledWith('git_list_worktrees', { repoPath: '/repo' }, expect.objectContaining({ idempotent: true }));
    expect(invoke).toHaveBeenCalledWith('git_add_worktree', { repoPath: '/repo', branch: 'topic', createBranch: true }, expect.objectContaining({ idempotent: false }));
    expect(invoke).toHaveBeenCalledWith('git_remove_worktree', { repoPath: '/repo', worktreePath: wt.path, force: true }, expect.objectContaining({ idempotent: false }));
  });
});

it('does not report success for a rejected or missing mutation receipt', async () => {
  const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValueOnce({ success: false, error: 'conflict' }).mockResolvedValueOnce(null);
  await expect(git.checkoutBranch('/repo', 'topic')).rejects.toThrow('conflict');
  await expect(git.commit('/repo', 'message')).rejects.toThrow('not confirmed');
  expect(invoke).toHaveBeenCalledTimes(2);
});
