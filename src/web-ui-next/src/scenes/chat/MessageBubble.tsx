import { Brain, ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import { memo, useCallback, useState } from 'react';
import type { ContentRef } from '@/domains/contracts/layout';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { Button, ErrorCard } from '@/ui';
import { MarkdownRenderer } from '@/ui/markdown';
import { ToolCallCard } from './ToolCallCard';

export interface MessageBubbleProps {
  sessionId: string;
  itemId: string;
  workspaceId?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
}

export const MessageBubble = memo(function MessageBubble({
  sessionId,
  itemId,
  workspaceId,
  onOpenPreview,
}: MessageBubbleProps) {
  const item = useChatStreamStore(state => state.itemsById[itemId]);
  const checkpoints = useChatStreamStore(
    state => state.sessionsById[sessionId]?.checkpoints,
  );
  const openRewindDialog = useChatInteractionStore(state => state.openRewindDialog);
  const [thinkingOpen, setThinkingOpen] = useState(false);

  const handleOpenFileLink = useCallback(
    (filePath: string, line?: number) => {
      onOpenPreview?.({
        kind: 'file-preview',
        workspaceId: workspaceId ?? 'default',
        path: filePath,
        line,
      });
    },
    [onOpenPreview, workspaceId],
  );

  if (!item) return null;

  if (item.kind === 'user_text') {
    const matchedCheckpoint = Array.isArray(checkpoints)
      ? checkpoints.find(cp => cp.turnId === item.turnId)
      : undefined;
    return (
      <div className="group flex justify-end py-1.5">
        <div className="relative max-w-[82%] rounded-2xl border-[length:var(--flint-hairline)] border-border bg-user-msg-surface px-4 py-2.5 text-[13.5px] leading-[1.6] text-text whitespace-pre-wrap break-words">
          {item.text}
          <div className="mt-1.5 flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100">
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() =>
                openRewindDialog({
                  sessionId,
                  turnId: item.turnId,
                  checkpointId: matchedCheckpoint?.checkpointId,
                  turnPreview: item.text.slice(0, 120),
                  filesChanged: matchedCheckpoint?.filesChanged,
                })
              }
            >
              <RotateCcw className="h-3 w-3" />
              <span>回滚到此回合</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (item.kind === 'thinking') {
    const isStreaming = item.status === 'streaming';
    return (
      <div className="my-1.5 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface/50">
        <button
          type="button"
          onClick={() => setThinkingOpen(prev => !prev)}
          className="flex w-full items-center gap-2 bg-transparent border-0 px-3 py-2 text-left text-xs text-text-muted hover:text-text cursor-pointer"
        >
          {thinkingOpen ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <Brain className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span>{isStreaming ? '正在思考…' : '思考过程'}</span>
        </button>
        {thinkingOpen ? (
          <div className="border-t-[length:var(--flint-hairline)] border-border px-3 py-2 text-xs leading-relaxed text-text-muted whitespace-pre-wrap">
            {item.text}
          </div>
        ) : null}
      </div>
    );
  }

  if (item.kind === 'tool_call') {
    return (
      <ToolCallCard
        item={item}
        workspaceId={workspaceId}
        onOpenPreview={onOpenPreview}
      />
    );
  }

  if (item.kind === 'error_card') {
    return (
      <div className="my-2">
        <ErrorCard title="执行失败" detail={item.text} />
      </div>
    );
  }

  return (
    <div className="py-2 text-text">
      <div className="rounded-xl bg-msg-surface">
        <MarkdownRenderer
          content={item.text}
          streaming={item.status === 'streaming'}
          onOpenFileLink={onOpenPreview ? handleOpenFileLink : undefined}
        />
      </div>
    </div>
  );
});
