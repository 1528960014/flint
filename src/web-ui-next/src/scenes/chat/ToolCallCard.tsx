import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitCompareArrows,
  Loader2,
  Wrench,
  XCircle,
} from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import type { ContentRef } from '@/domains/contracts/layout';
import type { NormalizedChatItem } from '@/domains/contracts/chat';
import { Button, cn } from '@/ui';

export interface ToolCallCardProps {
  item: NormalizedChatItem;
  workspaceId?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
}

function extractFilePath(input?: Record<string, unknown>): string | null {
  if (!input) return null;
  for (const key of ['filePath', 'file_path', 'path', 'targetFile', 'TargetFile', 'Path']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return null;
}

function extractDiffText(output: unknown): string | null {
  if (typeof output === 'string' && (output.includes('@@ ') || output.startsWith('diff --git '))) {
    return output;
  }
  if (output && typeof output === 'object') {
    const rec = output as Record<string, unknown>;
    for (const key of ['diff', 'patch', 'unifiedDiff', 'unified_diff']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) return val;
    }
  }
  return null;
}

export const ToolCallCard = memo(function ToolCallCard({
  item,
  workspaceId,
  onOpenPreview,
}: ToolCallCardProps) {
  const [expanded, setExpanded] = useState(false);

  const filePath = useMemo(() => extractFilePath(item.toolInput), [item.toolInput]);
  const diffText = useMemo(() => extractDiffText(item.toolOutput), [item.toolOutput]);

  const statusIcon =
    item.status === 'streaming' ? (
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
    ) : item.status === 'failed' ? (
      <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" />
    ) : item.status === 'cancelled' ? (
      <XCircle className="h-3.5 w-3.5 shrink-0 text-warning" />
    ) : (
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
    );

  return (
    <div className="my-1.5 overflow-hidden rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface/80">
      <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
        <button
          type="button"
          onClick={() => setExpanded(prev => !prev)}
          className="flex min-w-0 flex-1 items-center gap-2 bg-transparent border-0 p-0 text-left text-text cursor-pointer"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          )}
          <Wrench className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          <span className="font-mono font-medium text-text">{item.toolName ?? 'tool'}</span>
          {filePath ? (
            <span className="truncate font-mono text-[11px] text-text-muted" title={filePath}>
              {filePath}
            </span>
          ) : item.text ? (
            <span className="truncate text-[11px] text-text-muted">{item.text}</span>
          ) : null}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {diffText && onOpenPreview ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() =>
                onOpenPreview({
                  kind: 'diff-preview',
                  workspaceId: workspaceId ?? 'default',
                  path: filePath ?? item.toolName ?? 'diff',
                  diffText,
                })
              }
            >
              <GitCompareArrows className="h-3 w-3" />
              <span>Diff</span>
            </Button>
          ) : null}
          {filePath && onOpenPreview ? (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() =>
                onOpenPreview({
                  kind: 'file-preview',
                  workspaceId: workspaceId ?? 'default',
                  path: filePath,
                })
              }
            >
              <FileCode2 className="h-3 w-3" />
              <span>预览</span>
            </Button>
          ) : null}
          {statusIcon}
        </div>
      </div>

      {expanded ? (
        <div
          className={cn(
            'space-y-2 border-t-[length:var(--flint-hairline)] border-border bg-code-bg/70 px-3 py-2.5 font-mono text-[11.5px] text-text-muted',
          )}
        >
          {item.toolInput ? (
            <div>
              <div className="mb-1 text-[10px] uppercase tracking-wider text-text-muted/80">
                Input
              </div>
              <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-all text-text">
                {JSON.stringify(item.toolInput, null, 2)}
              </pre>
            </div>
          ) : null}
          {item.toolOutput !== undefined ? (
            <div>
              <div className="mb-1 text-[10px] uppercase tracking-wider text-text-muted/80">
                Output
              </div>
              <pre className="m-0 max-h-56 overflow-auto whitespace-pre-wrap break-all text-text">
                {typeof item.toolOutput === 'string'
                  ? item.toolOutput
                  : JSON.stringify(item.toolOutput, null, 2)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
