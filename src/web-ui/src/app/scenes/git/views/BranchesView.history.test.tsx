// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BranchesView from './BranchesView';

const git = vi.hoisted(() => ({
  getBranches: vi.fn(), getCommits: vi.fn(), resetToCommit: vi.fn(), current: 'main',
  confirm: vi.fn(), warn: vi.fn(),
}));
vi.mock('@/tools/git/services', () => ({ gitService: git }));
vi.mock('@/tools/git/hooks', () => ({
  useGitState: () => ({ currentBranch: git.current }), useGitOperations: () => ({ isOperating: false }),
}));
vi.mock('@/tools/git/components/CreateBranchDialog', () => ({ CreateBranchDialog: () => null }));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: git.confirm }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => ({ warning: git.warn, success: vi.fn(), error: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const branches = [
  { name: 'main', remote: false, current: true, lastCommit: 'aaaa' },
  { name: 'feature', remote: false, current: false, lastCommit: 'bbbb' },
  { name: 'origin/feature', remote: true, current: false, lastCommit: 'cccc' },
];
const commit = (hash: string) => ({ hash, message: 'message-' + hash, author: { name: 'Author' }, files: [] });
let root: Root, host: HTMLDivElement;
const reset = () => host.querySelector<HTMLButtonElement>('button[aria-label="actions.resetToCommit"]');
const select = (n: number) => act(async () => {
  host.querySelectorAll<HTMLElement>('[data-openbitfun-part="branch"]')[n].click();
});
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  git.current = 'main';
  git.getBranches.mockResolvedValue(branches);
  git.getCommits.mockImplementation((_scope, { ref }) => Promise.resolve([
    commit(ref === 'refs/heads/main' ? 'aaaa' : ref === 'refs/heads/feature' ? 'bbbb' : 'cccc'),
  ]));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = () => act(async () => root.render(<BranchesView workspaceId="repo" workspacePath="/repo" />));

describe('selected ref owns the commit list', () => {
  it('queries local and remote qualified refs and ignores a superseded result', async () => {
    await render();
    expect(reset()?.disabled).toBe(false);
    let resolve!: (rows: ReturnType<typeof commit>[]) => void;
    git.getCommits.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    await select(1);
    expect(git.getCommits).toHaveBeenLastCalledWith({ workspaceId: 'repo', repositoryPath: '/repo' }, { ref: 'refs/heads/feature', maxCount: 50 });
    expect(reset()).toBeNull();
    await select(2);
    expect(git.getCommits).toHaveBeenLastCalledWith(expect.anything(), { ref: 'refs/remotes/origin/feature', maxCount: 50 });
    await act(async () => resolve([commit('bbbb')]));
    expect(host.textContent).toContain('message-cccc');
    expect(host.textContent).not.toContain('message-bbbb');
    expect(reset()?.disabled).toBe(true);
    reset()!.click();
    expect(git.resetToCommit).not.toHaveBeenCalled();
  });

  it('does not label HEAD from a ref-unaware host as feature history', async () => {
    git.getBranches.mockResolvedValue(branches.map(b => b.name === 'feature'
      ? { ...b, lastCommit: 'b'.repeat(40) } : b));
    await render();
    git.getCommits.mockResolvedValueOnce([commit('a'.repeat(40))]);
    await select(1);
    expect(host.textContent).toContain('errors.historyRefMismatch');
    expect(host.textContent).not.toContain('message-');
    expect(reset()).toBeNull();
  });

  it('does not apply a confirmation after the user switches branches', async () => {
    await render();
    let confirm!: (accepted: boolean) => void;
    git.confirm.mockReturnValueOnce(new Promise(r => { confirm = r; }));
    await act(async () => reset()!.click());
    await select(1);
    await act(async () => confirm(true));
    expect(git.resetToCommit).not.toHaveBeenCalled();
  });

  it('refuses a reset if HEAD moved outside the view before confirmation', async () => {
    await render();
    git.confirm.mockResolvedValueOnce(true);
    git.getBranches.mockResolvedValueOnce([{ ...branches[1], current: true }]);
    await act(async () => reset()!.click());
    expect(git.resetToCommit).not.toHaveBeenCalled();
    expect(git.warn).toHaveBeenCalled();
  });
});
