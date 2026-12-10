import { afterEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { useEngineeringSceneStore as store } from '../engineeringSceneStore';

function pending<T>() {
  let resolve!: (value: T) => void, reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

afterEach(() => { store.getState().reset(); vi.restoreAllMocks(); });

describe('Git selection ownership', () => {
  it('ignores old responses and errors across staged/unstaged/untracked selections', async () => {
    const first = pending<string>(), second = pending<string>();
    const diff = vi.spyOn(daemonSdk.git, 'getDiff')
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    vi.spyOn(daemonSdk.workspace, 'readFileContent').mockResolvedValue({ path: '/r/new', content: 'new' });
    const select = store.getState().selectGitFile;
    const a = select('/r', { path: 'same', staged: true });
    const b = select('/r', { path: 'same', staged: false });
    const c = select('/r', { path: 'new', staged: false, untracked: true });
    expect(diff.mock.calls.every(call => call[2]?.aborted)).toBe(true);
    await c;
    second.reject(new Error('obsolete'));
    first.resolve('stale diff');
    await Promise.all([a, b]);
    expect(store.getState().gitByRepo['/r']).toMatchObject({
      selectedFile: { path: 'new', staged: false, untracked: true },
      selectedDiff: expect.stringContaining('+new'), error: null, diffLoading: false,
    });
  });

  it('clears the old preview on selection and never resurrects a cleared selection', async () => {
    const late = pending<string>();
    vi.spyOn(daemonSdk.git, 'getDiff').mockResolvedValueOnce('old patch').mockReturnValueOnce(late.promise);
    const select = store.getState().selectGitFile;
    await select('/r', { path: 'old', staged: true });
    const read = select('/r', { path: 'new', staged: true });
    expect(store.getState().gitByRepo['/r']).toMatchObject({ selectedDiff: '', diffLoading: true });
    await select('/r', null);
    late.resolve('too late');
    await read;
    expect(store.getState().gitByRepo['/r']).toMatchObject({ selectedFile: null, selectedDiff: '', diffLoading: false });
  });
});
