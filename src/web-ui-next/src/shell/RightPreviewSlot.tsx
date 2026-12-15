import { FileCode2, FileDiff, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ContentRef, PaneSlot } from '@/domains/contracts/layout';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { Button, EmptyState, ScrollArea } from '@/ui';
import { resolvePreviewRenderer } from './sceneRegistry';

export interface RightPreviewSlotProps {
  /** Immutable content of this presented face, including its inert exit. */
  snapshot?: PaneSlot;
  /** Optional renderer callback injected by Phase 2B (e.g. lightweight file/diff viewer). */
  renderContent?: (slot: PaneSlot) => ReactNode;
}

function describeContentRef(ref: ContentRef): { title: string; subtitle: string; isDiff: boolean } {
  switch (ref.kind) {
    case 'file-preview':
    case 'file':
      return {
        title: ref.path.split(/[\\/]/).pop() || ref.path,
        subtitle: ref.line ? `${ref.path}:${ref.line}` : ref.path,
        isDiff: false,
      };
    case 'diff-preview':
    case 'diff':
      return {
        title: `${ref.path.split(/[\\/]/).pop() || ref.path} (Diff)`,
        subtitle: `${ref.path}${ref.staged ? ' · staged' : ''}`,
        isDiff: true,
      };
    case 'visual': return {title:ref.title || '回合卡片',subtitle:ref.itemId,isDiff:false};
    case 'session':
      return { title: '会话预览', subtitle: ref.sessionId, isDiff: false };
    case 'terminal':
      return { title: '终端槽位', subtitle: ref.terminalId, isDiff: false };
    case 'git':
      return { title: 'Git 变更', subtitle: ref.workspaceId, isDiff: true };
    case 'super-agent':
      return { title: 'Super Agent', subtitle: '编排总览', isDiff: false };
    case 'spark':
      return { title: 'Spark 预览', subtitle: ref.sparkId, isDiff: false };
  }
}

export function RightPreviewSlot({ renderContent, snapshot }: RightPreviewSlotProps) {
  const { secondarySlot, closeSecondaryPane } = useWorkbenchLayoutStore(
    useShallow(s => ({
      secondarySlot: snapshot ?? s.panesById.secondary,
      closeSecondaryPane: s.closeSecondaryPane,
    })),
  );

  const contentRef = secondarySlot?.contentRef ?? null;
  if (!secondarySlot || !contentRef) {
    return null;
  }

  const meta = describeContentRef(contentRef);
  const registeredRenderer = resolvePreviewRenderer(contentRef.kind);
  const customBody = renderContent
    ? renderContent(secondarySlot)
    : registeredRenderer
      ? registeredRenderer(secondarySlot)
      : null;

  return (
    <div
      data-pane-id={secondarySlot.paneId}
      data-resource-id={secondarySlot.resourceId ?? ''}
      className="flex h-full min-h-0 flex-col bg-surface text-text"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border px-3">
        <div className="flex min-w-0 items-center gap-2">
          {meta.isDiff ? (
            <FileDiff className="h-4 w-4 shrink-0 text-accent" />
          ) : (
            <FileCode2 className="h-4 w-4 shrink-0 text-info" />
          )}
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold text-text">{meta.title}</div>
            <div className="truncate font-mono text-meta text-text-muted">{meta.subtitle}</div>
          </div>
        </div>

        <Button
          variant="ghost"
          size="icon"
          aria-label="关闭右侧预览"
          onClick={closeSecondaryPane}
          className="h-6 w-6 shrink-0"
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      {customBody ? (
        <div className="min-h-0 flex-1 overflow-hidden">{customBody}</div>
      ) : (
        <ScrollArea className="min-h-0 flex-1" viewportClassName="p-3">
          {contentRef.kind === 'diff-preview' && contentRef.diffText ? (
            <pre className="overflow-x-auto rounded-xl border-[length:var(--flint-hairline)] border-code-border bg-code-bg p-3 font-mono text-xs leading-relaxed text-text">
              {contentRef.diffText}
            </pre>
          ) : (
            <EmptyState
              title="只读预览槽位已就绪"
              description={`已绑定 ${contentRef.kind}（资源句柄：${secondarySlot.resourceId ?? '—'}），等待 Phase 2B 只读文件/Diff 渲染器接入。`}
              className="my-4"
            />
          )}
        </ScrollArea>
      )}
    </div>
  );
}
