import { Check, Minus, Plus } from 'lucide-react';
import { useState } from 'react';
import type { GitStatusSnapshot } from '@/daemon-sdk/types/git';
import type { SelectedGitChange } from '@/domains/stores/engineeringSceneStore';
import { Button, cn } from '@/ui';

export interface GitChangesPanelProps {
  status: GitStatusSnapshot;
  busy: boolean;
  selectedFile: SelectedGitChange | null;
  onSelectFile: (file: SelectedGitChange) => void;
  onStageFiles: (files: string[]) => void;
  onUnstageFiles: (files: string[]) => void;
  onCommit: (message: string) => Promise<void>;
}

interface ChangeRowProps {
  path: string;
  badge: string;
  badgeTone: 'success' | 'warning' | 'info';
  active: boolean;
  actionLabel: string;
  actionIcon: 'stage' | 'unstage';
  disabled: boolean;
  onSelect: () => void;
  onAction: () => void;
}

function ChangeRow({
  path,
  badge,
  badgeTone,
  active,
  actionLabel,
  actionIcon,
  disabled,
  onSelect,
  onAction,
}: ChangeRowProps) {
  return (
    <div
      data-git-change-row={path}
      className={cn(
        'group flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors',
        active ? 'bg-selection text-text' : 'text-text-muted hover:bg-surface-elevated hover:text-text',
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
        title={path}
      >
        <span
          className={cn(
            'w-4 shrink-0 text-center font-mono text-[10px] font-semibold uppercase',
            badgeTone === 'success' && 'text-success',
            badgeTone === 'warning' && 'text-warning',
            badgeTone === 'info' && 'text-info',
          )}
        >
          {badge}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{path}</span>
      </button>
      <button
        type="button"
        disabled={disabled}
        aria-label={actionLabel}
        title={actionLabel}
        onClick={onAction}
        className="rounded p-1 text-text-muted hover:bg-surface hover:text-text disabled:opacity-40 cursor-pointer"
      >
        {actionIcon === 'stage' ? <Plus className="h-3 w-3" /> : <Minus className="h-3 w-3" />}
      </button>
    </div>
  );
}

export function GitChangesPanel({
  status,
  busy,
  selectedFile,
  onSelectFile,
  onStageFiles,
  onUnstageFiles,
  onCommit,
}: GitChangesPanelProps) {
  const [commitMessage, setCommitMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const canCommit = status.staged.length > 0 && commitMessage.trim().length > 0 && !busy && !submitting;

  const handleCommit = async () => {
    if (!canCommit) return;
    setSubmitting(true);
    try {
      await onCommit(commitMessage.trim());
      setCommitMessage('');
    } finally {
      setSubmitting(false);
    }
  };

  const isSelected = (path: string, staged: boolean, untracked = false): boolean =>
    Boolean(
      selectedFile &&
        selectedFile.path === path &&
        selectedFile.staged === staged &&
        Boolean(selectedFile.untracked) === untracked,
    );

  return (
    <div data-git-changes-panel="true" className="flex min-h-0 flex-1 flex-col">
      <div className="border-b-[length:var(--flint-hairline)] border-border p-2.5">
        <textarea
          value={commitMessage}
          onChange={e => setCommitMessage(e.target.value)}
          placeholder="输入提交信息…"
          aria-label="Commit 提交信息"
          rows={2}
          className="w-full resize-none rounded-lg border border-border bg-canvas px-2.5 py-1.5 text-xs text-text placeholder:text-text-muted/70 focus:border-accent focus:outline-none"
        />
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-[11px] text-text-muted">已暂存 {status.staged.length} 个文件</span>
          <Button
            variant="primary"
            size="sm"
            disabled={!canCommit}
            onClick={() => void handleCommit()}
            className="h-7 px-3 text-xs"
          >
            <Check className="h-3.5 w-3.5" />
            <span>{submitting ? '提交中…' : '提交'}</span>
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2">
        <section data-git-group="staged">
          <div className="mb-1 flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-success">
              已暂存 Staged ({status.staged.length})
            </span>
            {status.staged.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => onUnstageFiles(status.staged.map(f => f.path))}
                className="h-5 px-1.5 text-[10px]"
              >
                全部取消暂存
              </Button>
            ) : null}
          </div>
          {status.staged.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-text-muted/70">暂无已暂存变更</div>
          ) : (
            <div className="space-y-0.5">
              {status.staged.map(file => (
                <ChangeRow
                  key={`staged:${file.path}`}
                  path={file.path}
                  badge={file.status.slice(0, 1) || 'M'}
                  badgeTone="success"
                  active={isSelected(file.path, true)}
                  actionLabel={`取消暂存 ${file.path}`}
                  actionIcon="unstage"
                  disabled={busy}
                  onSelect={() => onSelectFile({ path: file.path, staged: true })}
                  onAction={() => onUnstageFiles([file.path])}
                />
              ))}
            </div>
          )}
        </section>

        <section data-git-group="unstaged">
          <div className="mb-1 flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-warning">
              未暂存 Unstaged ({status.unstaged.length})
            </span>
            {status.unstaged.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => onStageFiles(status.unstaged.map(f => f.path))}
                className="h-5 px-1.5 text-[10px]"
              >
                全部暂存
              </Button>
            ) : null}
          </div>
          {status.unstaged.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-text-muted/70">工作区干净</div>
          ) : (
            <div className="space-y-0.5">
              {status.unstaged.map(file => (
                <ChangeRow
                  key={`unstaged:${file.path}`}
                  path={file.path}
                  badge={file.status.slice(0, 1) || 'M'}
                  badgeTone="warning"
                  active={isSelected(file.path, false)}
                  actionLabel={`暂存 ${file.path}`}
                  actionIcon="stage"
                  disabled={busy}
                  onSelect={() => onSelectFile({ path: file.path, staged: false })}
                  onAction={() => onStageFiles([file.path])}
                />
              ))}
            </div>
          )}
        </section>

        <section data-git-group="untracked">
          <div className="mb-1 flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-info">
              未追踪 Untracked ({status.untracked.length})
            </span>
            {status.untracked.length > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => onStageFiles(status.untracked)}
                className="h-5 px-1.5 text-[10px]"
              >
                全部暂存
              </Button>
            ) : null}
          </div>
          {status.untracked.length === 0 ? (
            <div className="px-2 py-1 text-[11px] text-text-muted/70">无未追踪文件</div>
          ) : (
            <div className="space-y-0.5">
              {status.untracked.map(path => (
                <ChangeRow
                  key={`untracked:${path}`}
                  path={path}
                  badge="?"
                  badgeTone="info"
                  active={isSelected(path, false, true)}
                  actionLabel={`暂存 ${path}`}
                  actionIcon="stage"
                  disabled={busy}
                  onSelect={() => onSelectFile({ path, staged: false, untracked: true })}
                  onAction={() => onStageFiles([path])}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
