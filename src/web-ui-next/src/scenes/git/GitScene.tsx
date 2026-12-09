import { Eye, FolderGit2, GitBranch, GitCompareArrows, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { Button, EmptyState, ErrorCard, cn } from '@/ui';
import { UnifiedDiffViewer } from '@/ui/markdown';
import { GitBranchesPanel } from './GitBranchesPanel';
import { GitChangesPanel } from './GitChangesPanel';
import { GitWorktreesPanel } from './GitWorktreesPanel';
import type { GitSceneProps, GitViewTab } from './types';

export function GitScene({
  workspaceId,
  workspacePath,
  onOpenPreview,
  className,
}: GitSceneProps) {
  const [activeTab, setActiveTab] = useState<GitViewTab>('changes');

  const {
    repoState,
    refreshGit,
    selectGitFile,
    stageFiles,
    unstageFiles,
    commitChanges,
    checkoutBranch,
    createBranch,
    addWorktree,
    removeWorktree,
  } = useEngineeringSceneStore(
    useShallow(s => ({
      repoState: workspacePath ? s.gitByRepo[workspacePath] : undefined,
      refreshGit: s.refreshGit,
      selectGitFile: s.selectGitFile,
      stageFiles: s.stageFiles,
      unstageFiles: s.unstageFiles,
      commitChanges: s.commitChanges,
      checkoutBranch: s.checkoutBranch,
      createBranch: s.createBranch,
      addWorktree: s.addWorktree,
      removeWorktree: s.removeWorktree,
    })),
  );

  useEffect(() => {
    if (!workspacePath) return;
    const controller = new AbortController();
    void refreshGit(workspacePath, controller.signal);
    return () => controller.abort();
  }, [refreshGit, workspacePath]);

  if (!workspacePath) {
    return (
      <div
        data-scene="git"
        className={cn('flex h-full w-full items-center justify-center bg-canvas p-6', className)}
      >
        <EmptyState
          icon={<FolderGit2 className="h-6 w-6" />}
          title="尚未绑定工作区"
          description="打开项目工作区后即可查看变更、提交代码、切换分支与管理 Git Worktree。"
          className="max-w-md"
        />
      </div>
    );
  }

  const status = repoState?.status ?? null;
  const totalChanges = status
    ? status.staged.length + status.unstaged.length + status.untracked.length
    : 0;

  return (
    <div
      data-scene="git"
      className={cn('flex h-full min-h-0 w-full flex-col bg-canvas text-text', className)}
    >
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border bg-surface px-3">
        <div className="flex min-w-0 items-center gap-2">
          <GitBranch className="h-4 w-4 shrink-0 text-accent" />
          <span className="truncate font-mono text-xs font-semibold text-text">
            {status?.branch ?? 'Git'}
          </span>
          {status && (status.ahead > 0 || status.behind > 0) ? (
            <span className="flex items-center gap-1 font-mono text-[11px] text-text-muted">
              {status.ahead > 0 ? <span className="text-success">↑{status.ahead}</span> : null}
              {status.behind > 0 ? <span className="text-warning">↓{status.behind}</span> : null}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1">
          {(
            [
              { id: 'changes', label: `变更 (${totalChanges})` },
              { id: 'branches', label: `分支 (${repoState?.branches.length ?? 0})` },
              { id: 'worktrees', label: `Worktree (${repoState?.worktrees.length ?? 0})` },
            ] as const
          ).map(tab => (
            <Button
              key={tab.id}
              data-git-tab={tab.id}
              variant={activeTab === tab.id ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => setActiveTab(tab.id)}
              className="h-7 px-2.5 text-xs"
            >
              {tab.label}
            </Button>
          ))}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void refreshGit(workspacePath)}
            title="刷新 Git 状态"
            className="h-7 w-7"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', repoState?.loading && 'animate-spin')} />
          </Button>
        </div>
      </header>

      {repoState?.error ? (
        <div className="shrink-0 p-2.5">
          <ErrorCard title="Git 操作异常" detail={repoState.error} />
        </div>
      ) : null}

      {repoState && !repoState.loading && !repoState.isRepo ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            icon={<FolderGit2 className="h-6 w-6" />}
            title="当前目录不是 Git 仓库"
            description={workspacePath}
            className="max-w-md"
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex h-full w-80 shrink-0 flex-col border-r-[length:var(--flint-hairline)] border-border bg-sidebar">
            {activeTab === 'changes' && status ? (
              <GitChangesPanel
                status={status}
                busy={Boolean(repoState?.busy)}
                selectedFile={repoState?.selectedFile ?? null}
                onSelectFile={file => void selectGitFile(workspacePath, file)}
                onStageFiles={files => void stageFiles(workspacePath, files)}
                onUnstageFiles={files => void unstageFiles(workspacePath, files)}
                onCommit={msg => commitChanges(workspacePath, msg)}
              />
            ) : activeTab === 'branches' ? (
              <GitBranchesPanel
                branches={repoState?.branches ?? []}
                busy={Boolean(repoState?.busy)}
                onCheckout={name => void checkoutBranch(workspacePath, name)}
                onCreateBranch={(name, start) => createBranch(workspacePath, name, start)}
              />
            ) : activeTab === 'worktrees' ? (
              <GitWorktreesPanel
                worktrees={repoState?.worktrees ?? []}
                busy={Boolean(repoState?.busy)}
                onAddWorktree={async (branch, create) => {
                  await addWorktree(workspacePath, branch, create);
                }}
                onRemoveWorktree={(wtPath, force) => removeWorktree(workspacePath, wtPath, force)}
              />
            ) : (
              <div className="flex flex-1 items-center justify-center text-xs text-text-muted">
                正在读取仓库状态…
              </div>
            )}
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-code-bg">
            {repoState?.selectedFile ? (
              <>
                {onOpenPreview ? (
                  <div className="flex shrink-0 items-center justify-end border-b-[length:var(--flint-hairline)] border-border bg-surface px-3 py-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        const sel = repoState.selectedFile;
                        if (!sel) return;
                        onOpenPreview({
                          kind: 'diff-preview',
                          workspaceId: workspaceId ?? '',
                          path: sel.path,
                          staged: sel.staged,
                          diffText: repoState.selectedDiff,
                        });
                      }}
                      className="h-6 px-2 text-[11px]"
                    >
                      <Eye className="h-3 w-3" />
                      <span>在右侧槽位打开</span>
                    </Button>
                  </div>
                ) : null}

                {repoState.diffLoading ? (
                  <div className="flex flex-1 items-center justify-center text-xs text-text-muted">
                    正在加载 Diff…
                  </div>
                ) : repoState.selectedDiff ? (
                  <UnifiedDiffViewer
                    filePath={repoState.selectedFile.path}
                    diffText={repoState.selectedDiff}
                    className="min-h-0 flex-1"
                  />
                ) : (
                  <div className="flex flex-1 items-center justify-center p-6">
                    <EmptyState
                      icon={<GitCompareArrows className="h-6 w-6" />}
                      title="暂无可展示的文本差异"
                      description={repoState.selectedFile.path}
                    />
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center p-6">
                <EmptyState
                  icon={<GitCompareArrows className="h-6 w-6" />}
                  title="选择变更文件查看 Diff"
                  description="点击左侧 Staged / Unstaged / Untracked 列表中的任意文件即可内联预览差异。"
                  className="max-w-md"
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default GitScene;
