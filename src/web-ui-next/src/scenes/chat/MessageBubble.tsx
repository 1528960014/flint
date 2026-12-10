import { RotateCcw } from 'lucide-react';
import { useSceneSlots } from '@/domains/contracts/sceneSlots';
import { InspectMessage } from './inspectContext';
import { Suspense, memo, useCallback, useContext, useLayoutEffect, useRef } from 'react';
import { Retiring, useMessageEntry, type Arrival } from './transcriptMotion';
import type { ContentRef } from '@/domains/contracts/layout';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { Button, ErrorCard } from '@/ui';
import { MarkdownRenderer } from '@/ui/markdown';
import { ThinkingDisclosure } from './ThinkingDisclosure';
import { ToolCallCard } from './ToolCallCard';

export interface MessageBubbleProps {
  sessionId: string;
  itemId: string;
  bodyId?: string;
  arrival?: Arrival;
  bodyArrival?: Arrival;
  workspaceId?: string | null;
  workspacePath?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
}

export const MessageBubble = memo(function Bubble({
  sessionId,
  itemId,
  bodyId, arrival, bodyArrival,
  workspaceId,
  workspacePath,
  onOpenPreview,
}: MessageBubbleProps) {
  const inspect = useContext(InspectMessage);
  const { renderFence, reply: Reply, widget: Widget } = useSceneSlots();
  const live = useChatStreamStore(state => state.itemsById[itemId]);
  const last = useRef(live);
  useLayoutEffect(() => { if (live) last.current = live; }, [live]);
  const retiring = useContext(Retiring);
  const item = live ?? (retiring ? last.current : undefined);
  const entry = useMessageEntry(itemId, sessionId, item?.kind === 'user_text', arrival);
  const matchedCheckpoint = useChatStreamStore(state => item?.kind === 'user_text'
    ? state.sessionsById[sessionId]?.checkpoints?.find(cp => cp.sessionId === sessionId && cp.turnId === item.turnId && cp.boundary === 'before_turn')
    : undefined);
  const conversationOnly = useChatStreamStore(state => !!matchedCheckpoint && !!state.sessionsById[sessionId]?.conversationOnlyRewind);
  const idle = useChatStreamStore(state => !!matchedCheckpoint &&
    state.sessionsById[sessionId]?.phase === 'idle');
  const openRewindDialog = useChatInteractionStore(state => state.openRewindDialog);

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
    const canRestoreFiles = !!matchedCheckpoint?.checkpointCommit && matchedCheckpoint.quality !== 'unavailable';
    return (
      <div className="group flex justify-end py-1.5">
        <div ref={entry} data-slot="chat-user-bubble" className="relative max-w-[82%] rounded-2xl border-[length:var(--flint-hairline)] border-border bg-user-msg-surface px-4 py-2.5 text-[13.5px] leading-[1.6] text-text whitespace-pre-wrap break-words">
          {item.text}
          <div className="mt-1.5 flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
            {inspect && <Button size="sm" variant="ghost" onClick={e=>inspect(itemId,item.turnId,e.currentTarget)}>回合详情</Button>}
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={!workspacePath || !idle || !matchedCheckpoint || (!canRestoreFiles && !conversationOnly)}
              onClick={() =>
                workspacePath && matchedCheckpoint && openRewindDialog({
                  sessionId,
                  turnId: item.turnId,
                  checkpointId: matchedCheckpoint?.checkpointId,
                  turnPreview: item.text.slice(0, 120),
                  targetTurnIndex: matchedCheckpoint.turnIndex,
                  workspacePath, workspaceId: workspaceId ?? undefined,
                  canRestoreFiles, canRewindConversation: conversationOnly,
                })
              }
            >
              <RotateCcw className="h-3 w-3" />
              <span>回退到此回合之前</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (item.kind === 'thinking') {
    return <><ThinkingDisclosure item={item} ref={entry} />{bodyId ? <MessageBubble sessionId={sessionId} itemId={bodyId} arrival={bodyArrival}
      workspaceId={workspaceId} workspacePath={workspacePath} onOpenPreview={onOpenPreview} /> : null}</>;
  }

  if (item.kind === 'tool_call') {
    return (
      <><ToolCallCard
        item={item}
        workspaceId={workspaceId}
        onOpenPreview={onOpenPreview}
      />{Widget && workspaceId && /(?:GenerativeUI|CallDeferredTool)$/i.test(item.toolName ?? '') &&
        <Suspense fallback={null}><Widget item={item} sessionId={sessionId} workspaceId={workspaceId} /></Suspense>}</>
    );
  }

  if (item.kind === 'error_card') {
    return (
      <div className="my-2">
        <ErrorCard title="执行失败" detail={item.text} />
      </div>
    );
  }

  const markdown = (source: string) => <MarkdownRenderer content={source} renderFence={renderFence}
    streaming={item.status === 'streaming'} onOpenFileLink={onOpenPreview ? handleOpenFileLink : undefined} />;
  return (
    <div data-reply-body className="py-2 text-[0.9375rem]/6 text-text">
      <div ref={entry} className="rounded-xl bg-msg-surface">
        {Reply && workspaceId ? <Suspense fallback={markdown(item.text)}><Reply item={item} markdown={markdown}
          workspaceId={workspaceId} sessionId={sessionId} /></Suspense> : markdown(item.text)}
      </div>
    </div>
  );
});
