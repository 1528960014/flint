import { FolderGit2, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { GitWorktreeInfo } from '@/daemon-sdk/types/git';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  Badge,
  Button,
  Card,
  Input,
  Switch,
} from '@/ui';

export interface GitWorktreesPanelProps {
  worktrees: readonly GitWorktreeInfo[];
  busy: boolean;
  onAddWorktree: (branch: string, createBranch: boolean) => Promise<void>;
  onRemoveWorktree: (worktreePath: string, force: boolean) => Promise<void>;
}

export function GitWorktreesPanel({
  worktrees,
  busy,
  onAddWorktree,
  onRemoveWorktree,
}: GitWorktreesPanelProps) {
  const [branch, setBranch] = useState('');
  const [createBranch, setCreateBranch] = useState(true);
  const [creating, setCreating] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<GitWorktreeInfo | null>(null);
  const [removing, setRemoving] = useState(false);

  const handleAdd = async () => {
    const trimmed = branch.trim();
    if (!trimmed || busy || creating) return;
    setCreating(true);
    try {
      await onAddWorktree(trimmed, createBranch);
      setBranch('');
    } catch {
      // runGitOp exposes the daemon error; keep the draft for retry.
    } finally {
      setCreating(false);
    }
  };

  return (
    <div data-git-worktrees-panel="true" className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b-[length:var(--flint-hairline)] border-border p-2.5">
        <div className="text-meta font-semibold uppercase tracking-wider text-text-muted">
          新建 Worktree
        </div>
        <div className="flex items-center gap-1.5">
          <Input
            value={branch}
            onChange={e => setBranch(e.target.value)}
            placeholder="分支名称，例如 wt/phase-3"
            aria-label="Worktree 分支名"
            className="h-7 flex-1 text-xs"
          />
          <Button
            variant="primary"
            size="sm"
            disabled={!branch.trim() || busy || creating}
            onClick={() => void handleAdd()}
            className="h-7 shrink-0 px-2.5 text-xs"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建</span>
          </Button>
        </div>
        <div className="flex items-center justify-between text-meta text-text-muted">
          <span>同时创建新分支 (-b)</span>
          <Switch
            checked={createBranch}
            onCheckedChange={setCreateBranch}
            aria-label="同时创建新分支"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
        {worktrees.length === 0 ? (
          <div className="px-2 py-4 text-center text-xs text-text-muted">暂无 Worktree 记录</div>
        ) : (
          worktrees.map(wt => (
            <Card variant="outlined"
              key={wt.path}
              data-git-worktree={wt.path}
              className="flex items-start justify-between gap-2 p-2.5 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-1.5">
                  <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-accent" />
                  <span className="truncate font-mono font-medium text-text">
                    {wt.branch || '(detached)'}
                  </span>
                  {wt.isMain ? (
                    <Badge tone="info">
                      主工作区
                    </Badge>
                  ) : null}
                  {wt.isLocked || wt.isPrunable || wt.bare ? (
                    <Badge>
                      {wt.isLocked ? 'locked' : wt.isPrunable ? 'prunable' : 'bare'}
                    </Badge>
                  ) : null}
                </div>
                <div className="truncate font-mono text-meta text-text-muted" title={wt.path}>
                  {wt.path}
                </div>
                {wt.head ? (
                  <div className="font-mono text-meta text-text-muted">
                    HEAD {wt.head.slice(0, 8)}
                  </div>
                ) : null}
              </div>

              {!wt.isMain ? (
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={busy || wt.isLocked}
                  aria-label={`移除 Worktree ${wt.path}`}
                  title="移除 Worktree"
                  onClick={() => setPendingRemove(wt)}
                  className="h-7 w-7 shrink-0 text-danger hover:bg-danger/5"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </Card>
          ))
        )}
      </div>

      <AlertDialog
        open={Boolean(pendingRemove)}
        busy={removing}
        onOpenChange={open => { if (!open && !removing) setPendingRemove(null); }}
      >
        <AlertDialogContent className="max-w-md space-y-3 p-5">
          <AlertDialogTitle>移除 Worktree？</AlertDialogTitle>
          <AlertDialogDescription>
            即将移除分支 <span className="font-mono text-text">{pendingRemove?.branch || '(detached)'}</span> 对应的 Worktree 目录：
            <span className="mt-1 block break-all font-mono text-xs text-text">{pendingRemove?.path}</span>
          </AlertDialogDescription>
          <div className="flex justify-end gap-2">
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              size="sm"
              variant="danger"
              disabled={!pendingRemove || removing}
              onConfirm={async () => {
                const target = pendingRemove;
                if (!target) return;
                setRemoving(true);
                try {
                  await onRemoveWorktree(target.path, false).catch(() => { /* shown by GitScene */ });
                  setPendingRemove(null);
                } finally {
                  setRemoving(false);
                }
              }}
            >
              确认移除
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
