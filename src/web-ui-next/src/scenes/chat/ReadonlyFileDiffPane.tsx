import { useWorkbenchFiles } from '@/domains/parity-extras/workbenchFiles';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  loadReadonlyDiffPreview,
  loadReadonlyFilePreview,
} from '@/domains/chat-engine';
import { Button, ErrorCard, Skeleton, cn } from '@/ui';
import { ReadonlyCodeViewer, UnifiedDiffViewer } from '@/ui/markdown';
import type { ReadonlyFileDiffPaneProps } from './types';

interface LoadedPreviewState {
  loading: boolean;
  error: string | null;
  text: string;
}

/**
 * Phase 2B zero-Monaco readonly file / unified diff preview pane.
 * Fetches content through domain chat actions (`read_file_content` / `git_get_diff`)
 * and renders via lazy `shiki/core`.
 */
export function ReadonlyFileDiffPane({
  contentRef,
  workspacePath,
  onClose,
  className,
}: ReadonlyFileDiffPaneProps) {
  const [state, setState] = useState<LoadedPreviewState>({
    loading: true,
    error: null,
    text: '',
  });
  const [reloadNonce, setReloadNonce] = useState(0);

  const workspace = useWorkspaceStore(selectActiveWorkspace);
  const binding = useWorkbenchFiles(workspace, contentRef.workspaceId, workspacePath);
  const inlineDiffText = contentRef.kind === 'diff-preview' ? contentRef.diffText : undefined;
  const stagedFlag = contentRef.kind === 'diff-preview' ? contentRef.staged : undefined;

  const triggerReload = useCallback(() => {
    setReloadNonce(n => n + 1);
  }, []);

  useEffect(() => {
    if (contentRef.kind === 'diff-preview' && inlineDiffText !== undefined) {
      setState({ loading: false, error: null, text: inlineDiffText });
      return;
    }

    const controller = new AbortController();
    setState(prev => ({ ...prev, loading: true, error: null }));

    const run = async () => {
      try {
        const { owner } = binding;
        if (!owner) throw Error(binding.error);
        owner.assertCurrent();
        if (contentRef.kind === 'file-preview') {
          const result = await loadReadonlyFilePreview(contentRef.path, controller.signal, undefined, {
            workspacePath,
            workspaceId: contentRef.workspaceId,
          });
          if (controller.signal.aborted) return;
          owner.assertCurrent();
          setState({ loading: false, error: null, text: result.content });
          return;
        }

        const repoPath = workspacePath || contentRef.workspaceId;
        const diff = await loadReadonlyDiffPreview(
          repoPath,
          { filePath: contentRef.path, staged: stagedFlag },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        owner.assertCurrent();
        setState({ loading: false, error: null, text: diff });
      } catch (error) {
        if (controller.signal.aborted) return;
        setState({
          loading: false,
          error: error instanceof Error ? error.message : String(error),
          text: '',
        });
      }
    };

    void run();
    return () => {
      controller.abort();
    };
  }, [contentRef.kind, contentRef.path, contentRef.workspaceId, inlineDiffText, reloadNonce, stagedFlag, workspacePath, binding]);

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-surface', className)}>
      <div className="flex items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border px-3 py-2 text-xs">
        <span className="font-medium text-text-muted">
          {contentRef.kind === 'diff-preview' ? '只读 Diff 预览' : '只读文件预览'}
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={triggerReload}
            aria-label="刷新预览"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          {onClose ? (
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={onClose}
              aria-label="关闭预览"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {state.loading ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-5/6" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-3/4" />
          </div>
        ) : state.error ? (
          <div className="p-4">
            <ErrorCard title="无法加载只读预览" detail={state.error} />
          </div>
        ) : contentRef.kind === 'diff-preview' ? (
          <UnifiedDiffViewer filePath={contentRef.path} diffText={state.text} />
        ) : (
          <ReadonlyCodeViewer
            filePath={contentRef.path}
            content={state.text}
            highlightLine={contentRef.line}
          />
        )}
      </div>
    </div>
  );
}
