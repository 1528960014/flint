import { Check, GitBranch, Plus } from 'lucide-react';
import { useState } from 'react';
import type { GitBranchInfo } from '@/daemon-sdk/types/git';
import { Badge, Button, Input, cn } from '@/ui';

export interface GitBranchesPanelProps {
  branches: readonly GitBranchInfo[];
  busy: boolean;
  onCheckout: (branchName: string) => void;
  onCreateBranch: (branchName: string, startPoint?: string) => Promise<void>;
}

export function GitBranchesPanel({
  branches,
  busy,
  onCheckout,
  onCreateBranch,
}: GitBranchesPanelProps) {
  const [newBranchName, setNewBranchName] = useState('');
  const [baseBranch, setBaseBranch] = useState('');
  const [creating, setCreating] = useState(false);

  const handleCreate = async () => {
    const trimmed = newBranchName.trim();
    if (!trimmed || busy || creating) return;
    setCreating(true);
    try {
      await onCreateBranch(trimmed, baseBranch.trim() || undefined);
      setNewBranchName('');
      setBaseBranch('');
    } catch {
      // runGitOp exposes the daemon error; keep the draft for retry.
    } finally {
      setCreating(false);
    }
  };

  return (
    <div data-git-branches-panel="true" className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b-[length:var(--flint-hairline)] border-border p-2.5">
        <div className="text-meta font-semibold uppercase tracking-wider text-text-muted">
          新建分支
        </div>
        <Input
          value={newBranchName}
          onChange={e => setNewBranchName(e.target.value)}
          placeholder="分支名称，例如 feat/editor"
          aria-label="新分支名称"
          className="h-7 text-xs"
        />
        <div className="flex items-center gap-1.5">
          <Input
            value={baseBranch}
            onChange={e => setBaseBranch(e.target.value)}
            placeholder="基准分支（可选，默认 HEAD）"
            aria-label="基准分支"
            className="h-7 flex-1 text-xs"
          />
          <Button
            variant="primary"
            size="sm"
            disabled={!newBranchName.trim() || busy || creating}
            onClick={() => void handleCreate()}
            className="h-7 shrink-0 px-2.5 text-xs"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>创建</span>
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        {branches.length === 0 ? (
          <div className="px-2 py-4 text-center text-xs text-text-muted">未检测到分支</div>
        ) : (
          branches.map(branch => (
            <div
              key={branch.name}
              data-git-branch={branch.name}
              className={cn(
                'flex items-center justify-between gap-2 rounded-lg border-[length:var(--flint-hairline)] px-2.5 py-2 text-xs transition-colors',
                branch.current
                  ? 'border-accent/50 bg-selection text-text'
                  : 'border-border bg-surface text-text-muted hover:border-control-hover hover:text-text',
              )}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <GitBranch className="h-3.5 w-3.5 shrink-0 text-accent" />
                  <span className="truncate font-mono font-medium text-text">{branch.name}</span>
                  {branch.current ? (
                    <Badge tone="accent">
                      <Check className="h-2.5 w-2.5" />
                      当前
                    </Badge>
                  ) : null}
                </div>
                {branch.remote || branch.ahead || branch.behind ? (
                  <div className="mt-0.5 flex items-center gap-2 text-meta text-text-muted">
                    {branch.remote ? <span>{branch.remote}</span> : null}
                    {branch.ahead ? <span className="text-success">↑{branch.ahead}</span> : null}
                    {branch.behind ? <span className="text-warning">↓{branch.behind}</span> : null}
                  </div>
                ) : null}
              </div>

              {!branch.current ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => onCheckout(branch.name)}
                  className="h-6 shrink-0 px-2 text-meta"
                >
                  切换
                </Button>
              ) : null}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
