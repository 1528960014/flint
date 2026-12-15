import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonRpc, daemonSdk } from '@/daemon-sdk';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { GitScene } from './GitScene';

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('GitScene', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    useEngineeringSceneStore.getState().reset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useEngineeringSceneStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('renders daemon rejections and keeps commit, branch and worktree drafts for retry', async () => {
    vi.spyOn(daemonSdk.git, 'isRepository').mockResolvedValue(true);
    vi.spyOn(daemonSdk.git, 'getStatus').mockResolvedValue({
      branch: 'main', ahead: 0, behind: 0, staged: [{ path: 'a', staged: true, status: 'M' }], unstaged: [], untracked: [],
    });
    vi.spyOn(daemonSdk.git, 'getBranches').mockResolvedValue([]);
    vi.spyOn(daemonSdk.git, 'listWorktrees').mockResolvedValue([{ path: '/wt', isMain: false }]);
    vi.spyOn(daemonSdk.git, 'commit').mockRejectedValue(new Error('commit failed'));
    vi.spyOn(daemonSdk.git, 'createBranch').mockRejectedValue(new Error('branch failed'));
    vi.spyOn(daemonSdk.git, 'addWorktree').mockRejectedValue(new Error('add failed'));
    vi.spyOn(daemonSdk.git, 'removeWorktree').mockRejectedValue(new Error('remove failed'));
    await act(async () => { root.render(<GitScene sessionId={null} workspacePath="/repo" />); });
    for (const [tab, inputLabel, buttonText, error] of [
      ['changes', 'Commit 提交信息', '提交', 'commit failed'],
      ['branches', '新分支名称', '创建', 'branch failed'],
      ['worktrees', 'Worktree 分支名', '新建', 'add failed'],
    ] as const) {
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-git-tab="' + tab + '"]')!.click(); });
      const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>('[aria-label="' + inputLabel + '"]')!;
      await act(async () => { setInputValue(input, 'keep-me'); });
      const button = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === buttonText)!;
      await act(async () => { button.click(); });
      expect(container.textContent).toContain(error);
      expect(input.value).toBe('keep-me');
      expect(button.disabled).toBe(false);
    }
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="移除 Worktree /wt"]')!.click(); });
    const confirmReject = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '确认移除')!;
    await act(async () => { confirmReject.click(); });
    expect(container.textContent).toContain('remove failed');
    expect(container.querySelector('[data-git-worktree="/wt"]')).not.toBeNull();
  });

  it('renders grouped changes, stages/unstages, commits, previews inline UnifiedDiffViewer, switches branches, and manages worktrees', async () => {
    vi.spyOn(daemonSdk.git, 'isRepository').mockResolvedValue(true);
    vi.spyOn(daemonSdk.git, 'getStatus').mockResolvedValue({
      branch: 'main',
      ahead: 2,
      behind: 0,
      staged: [{ path: 'src/staged.ts', status: 'M', staged: true }],
      unstaged: [{ path: 'src/unstaged.ts', status: 'M', staged: false }],
      untracked: ['src/untracked.ts'],
    });
    vi.spyOn(daemonSdk.git, 'getBranches').mockResolvedValue([
      { name: 'main', current: true },
      { name: 'feat/git-panel', current: false },
    ]);
    vi.spyOn(daemonSdk.git, 'listWorktrees').mockResolvedValue([
      { path: '/repo', branch: 'main', head: '1234567890', isMain: true },
      { path: '/repo-wt', branch: 'wt/feat', head: 'abcdef1234', isMain: false },
    ]);
    vi.spyOn(daemonSdk.git, 'getDiff').mockResolvedValue(
      '--- a/src/unstaged.ts\n+++ b/src/unstaged.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n',
    );
    const rpcSpy = vi.spyOn(daemonRpc, 'invoke').mockImplementation(async cmd => cmd === 'git_add_worktree'
      ? { path: '/repo-wt2', branch: 'wt/new', head: '000' } : { success: true, error: null, output: '', data: {}, duration: 1 });
    const commitSpy = vi.spyOn(daemonSdk.git, 'commit').mockResolvedValue({ success: true, error: null, output: '', data: {}, duration: 1 });
    const onOpenPreview = vi.fn();

    await act(async () => {
      root.render(
        <GitScene
          sessionId="s1"
          workspaceId="ws-1"
          workspacePath="/repo"
          onOpenPreview={onOpenPreview}
        />,
      );
    });

    expect(container.querySelector('[data-git-group="staged"]')?.textContent).toContain('src/staged.ts');
    expect(container.querySelector('[data-git-group="unstaged"]')?.textContent).toContain('src/unstaged.ts');
    expect(container.querySelector('[data-git-group="untracked"]')?.textContent).toContain('src/untracked.ts');

    // Click unstaged file to open inline UnifiedDiffViewer
    const unstagedRow = container.querySelector('[data-git-change-row="src/unstaged.ts"] button');
    await act(async () => {
      (unstagedRow as HTMLButtonElement | null)?.click();
    });
    expect(container.textContent).toContain('src/unstaged.ts');
    expect(container.querySelector('[data-diff-kind="add"]')).not.toBeNull();

    // Pop out diff to RightPreviewSlot via onOpenPreview
    const popoutBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('在右侧槽位打开'));
    await act(async () => {
      popoutBtn?.click();
    });
    expect(onOpenPreview).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'diff-preview',
        workspaceId: 'ws-1',
        path: 'src/unstaged.ts',
        staged: false,
      }),
    );

    // Stage unstaged file
    const stageBtn = container.querySelector<HTMLButtonElement>('button[aria-label="暂存 src/unstaged.ts"]');
    await act(async () => {
      stageBtn?.click();
    });
    expect(rpcSpy).toHaveBeenCalledWith('git_add_files', { repoPath: '/repo', files: ['src/unstaged.ts'] }, expect.any(Object));

    // Commit staged file
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Commit 提交信息"]')!;
    await act(async () => {
      setInputValue(textarea, 'feat: wire git scene');
    });
    const commitBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('提交'));
    await act(async () => {
      commitBtn?.click();
    });
    expect(commitSpy).toHaveBeenCalledWith('/repo', 'feat: wire git scene');

    // Switch to Branches tab and checkout branch
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-git-tab="branches"]')?.click();
    });
    const switchBtn = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-git-branch="feat/git-panel"] button'),
    ].find(b => b.textContent?.includes('切换'));
    await act(async () => {
      switchBtn?.click();
    });
    expect(rpcSpy).toHaveBeenCalledWith(
      'git_checkout_branch',
      { repoPath: '/repo', branchName: 'feat/git-panel' },
      expect.any(Object),
    );

    // Switch to Worktrees tab, verify cancel is non-destructive, then confirm remove with branch+path dialog
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-git-tab="worktrees"]')?.click();
    });
    expect(container.querySelector('[data-git-worktree="/repo"]')).not.toBeNull();
    const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="移除 Worktree /repo-wt"]');
    await act(async () => {
      removeBtn?.click();
    });
    expect(document.body.textContent).toContain('wt/feat');
    expect(document.body.textContent).toContain('/repo-wt');
    const cancelBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '取消')!;
    await act(async () => { cancelBtn.click(); });
    expect(rpcSpy).not.toHaveBeenCalledWith('git_remove_worktree', expect.anything(), expect.anything());

    await act(async () => { removeBtn?.click(); });
    const confirmBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === '确认移除')!;
    await act(async () => { confirmBtn.click(); });
    expect(rpcSpy).toHaveBeenCalledWith(
      'git_remove_worktree',
      { repoPath: '/repo', worktreePath: '/repo-wt', force: false },
      expect.any(Object),
    );
  });
});
