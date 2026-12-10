import { Check, Minus, Plus } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { MotionProvider, SharedElement } from '@/ui/motion';
import type { GitStatusSnapshot } from '@/daemon-sdk/types/git';
import type { SelectedGitChange } from '@/domains/stores/engineeringSceneStore';
import { Textarea, Button, cn } from '@/ui';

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
  projection?: string;
  badge: string;
  badgeTone: 'success' | 'warning' | 'info';
  active: boolean;
  actionLabel: string;
  actionIcon: 'stage' | 'unstage';
  disabled: boolean;
  onSelect: () => void;
  onAction: () => void;
}

function RowSurface({ projection, children, ...props }: {
  projection?: string; children: ReactNode; className: string; 'data-git-change-row': string;
}) {
  return projection ? <SharedElement layout="position" layoutId={projection} {...props}>{children}</SharedElement>
    : <div {...props}>{children}</div>;
}

function ChangeRow({
  path, projection,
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
    <RowSurface projection={projection}
      data-git-change-row={path}
      className={cn(
        'group flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors',
        active ? 'bg-selection text-text' : 'text-text-muted hover:bg-surface-elevated hover:text-text',
      )}
    >
      <button
        type="button"
        aria-pressed={active}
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
        data-git-row-action
        aria-label={actionLabel}
        title={actionLabel}
        onClick={onAction}
        className="flint-focus-inset grid size-6 shrink-0 place-items-center rounded text-text-muted hover:bg-surface hover:text-text disabled:opacity-40 cursor-pointer"
      >
        {actionIcon === 'stage' ? <Plus className="h-3 w-3" /> : <Minus className="h-3 w-3" />}
      </button>
    </RowSurface>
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

  const scope = useId();
  const panel = useRef<HTMLDivElement>(null);
  const pending = useRef<{ path: string; target: string; control: Element } | null>(null);
  const total = status.staged.length + status.unstaged.length + status.untracked.length;
  const staged = new Set(status.staged.map(f => f.path));
  const working = new Set([...status.unstaged.map(f => f.path), ...status.untracked]);
  // Partially staged paths are distinct actors; skip bulk layout projection.
  const projection = (path: string, group: string) => total <= 80
    ? JSON.stringify([scope, path, staged.has(path) && working.has(path) ? group : 'file']) : undefined;
  const transfer = (path: string, stage: boolean) => {
    const control = document.activeElement;
    if (control && panel.current?.contains(control)) pending.current = { path, target: stage ? 'staged' : 'working', control };
    (stage ? onStageFiles : onUnstageFiles)([path]);
  };
  useLayoutEffect(() => {
    const next = pending.current;
    if (!next || busy) return;
    pending.current = null;
    const active = document.activeElement;
    if (active !== document.body && active !== next.control) return;
    const group = next.target === 'staged' ? '[data-git-group="staged"]' : '[data-git-group]:not([data-git-group="staged"])';
    const row = Array.from(panel.current?.querySelectorAll<HTMLElement>(group + ' [data-git-change-row]') ?? [])
      .find(el => el.dataset.gitChangeRow === next.path);
    row?.querySelector<HTMLElement>('[data-git-row-action]')?.focus({ preventScroll: true });
  }, [status, busy]);

  const canCommit = status.staged.length > 0 && commitMessage.trim().length > 0 && !busy && !submitting;

  const handleCommit = async () => {
    if (!canCommit) return;
    setSubmitting(true);
    try {
      await onCommit(commitMessage.trim());
      setCommitMessage('');
    } catch {
      // runGitOp exposes the daemon error; keep the draft for retry.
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
    <MotionProvider features="max"><div ref={panel} data-git-changes-panel="true" className="flex min-h-0 flex-1 flex-col">
      <div className="border-b-[length:var(--flint-hairline)] border-border p-2.5">
        <Textarea
          value={commitMessage}
          onChange={e => setCommitMessage(e.target.value)}
          placeholder="输入提交信息…"
          aria-label="Commit 提交信息"
          rows={2}
          className="resize-none text-xs"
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
            <div className="px-2 py-1 text-[11px] text-text-muted">暂无已暂存变更</div>
          ) : (
            <div className="space-y-0.5">
              {status.staged.map(file => (
                <ChangeRow
                  key={`staged:${file.path}`} projection={projection(file.path, 'staged')}
                  path={file.path}
                  badge={file.status.slice(0, 1) || 'M'}
                  badgeTone="success"
                  active={isSelected(file.path, true)}
                  actionLabel={`取消暂存 ${file.path}`}
                  actionIcon="unstage"
                  disabled={busy}
                  onSelect={() => onSelectFile({ path: file.path, staged: true })}
                  onAction={() => transfer(file.path, false)}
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
            <div className="px-2 py-1 text-[11px] text-text-muted">工作区干净</div>
          ) : (
            <div className="space-y-0.5">
              {status.unstaged.map(file => (
                <ChangeRow
                  key={`unstaged:${file.path}`} projection={projection(file.path, 'unstaged')}
                  path={file.path}
                  badge={file.status.slice(0, 1) || 'M'}
                  badgeTone="warning"
                  active={isSelected(file.path, false)}
                  actionLabel={`暂存 ${file.path}`}
                  actionIcon="stage"
                  disabled={busy}
                  onSelect={() => onSelectFile({ path: file.path, staged: false })}
                  onAction={() => transfer(file.path, true)}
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
            <div className="px-2 py-1 text-[11px] text-text-muted">无未追踪文件</div>
          ) : (
            <div className="space-y-0.5">
              {status.untracked.map(path => (
                <ChangeRow
                  key={`untracked:${path}`} projection={projection(path, 'untracked')}
                  path={path}
                  badge="?"
                  badgeTone="info"
                  active={isSelected(path, false, true)}
                  actionLabel={`暂存 ${path}`}
                  actionIcon="stage"
                  disabled={busy}
                  onSelect={() => onSelectFile({ path, staged: false, untracked: true })}
                  onAction={() => transfer(path, true)}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </div></MotionProvider>
  );
}
