import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, MessageSquare } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ContentRef } from '@/domains/contracts/layout';
import {
  flattenSessionItemIds,
  useChatStreamStore,
} from '@/domains/stores/chatStreamStore';
import { Button, EmptyState, Skeleton } from '@/ui';
import { MessageBubble } from './MessageBubble';

export interface VirtualMessageListProps {
  sessionId: string;
  workspaceId?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
}

const PIN_BOTTOM_THRESHOLD_PX = 48;

export function VirtualMessageList({
  sessionId,
  workspaceId,
  onOpenPreview,
}: VirtualMessageListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);

  const sessionSlice = useChatStreamStore(state => state.sessionsById[sessionId]);
  const turnsById = useChatStreamStore(state => state.turnsById);
  const roundsById = useChatStreamStore(state => state.roundsById);
  const itemsById = useChatStreamStore(state => state.itemsById);
  const isLoading = useChatStreamStore(state => Boolean(state.loadingBySession[sessionId]));

  const itemIds = useMemo(
    () =>
      sessionSlice
        ? flattenSessionItemIds(
            {
              sessionsById: { [sessionId]: sessionSlice },
              turnsById,
              roundsById,
              itemsById,
            },
            sessionId,
          )
        : [],
    [itemsById, roundsById, sessionId, sessionSlice, turnsById],
  );

  const virtualizer = useVirtualizer({
    count: itemIds.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 96,
    overscan: 8,
    getItemKey: index => itemIds[index] ?? index,
  });

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedToBottom(distanceToBottom <= PIN_BOTTOM_THRESHOLD_PX);
  }, []);

  const scrollToBottom = useCallback(() => {
    setPinnedToBottom(true);
    if (itemIds.length > 0) {
      virtualizer.scrollToIndex(itemIds.length - 1, { align: 'end' });
    }
  }, [itemIds.length, virtualizer]);

  // Reset bottom lock when switching sessions.
  useEffect(() => {
    setPinnedToBottom(true);
  }, [sessionId]);

  // Keep viewport anchored to bottom while streaming if user has not scrolled up.
  const lastItemId = itemIds[itemIds.length - 1];
  const lastUpdatedAt = lastItemId ? itemsById[lastItemId]?.updatedAt : 0;
  useEffect(() => {
    if (!pinnedToBottom || itemIds.length === 0) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [itemIds.length, lastUpdatedAt, pinnedToBottom]);

  if (isLoading && itemIds.length === 0) {
    return (
      <div className="flex-1 space-y-3 overflow-hidden p-6">
        <Skeleton className="h-12 w-2/3 ml-auto rounded-2xl" />
        <Skeleton className="h-24 w-4/5 rounded-xl" />
        <Skeleton className="h-16 w-3/4 rounded-xl" />
      </div>
    );
  }

  if (itemIds.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<MessageSquare className="h-6 w-6" />}
          title="开始新对话"
          description="输入问题、粘贴代码或引用工作区文件，Flint 将流式响应并支持工具调用与回滚。"
          className="max-w-md"
        />
      </div>
    );
  }

  const virtualRows = virtualizer.getVirtualItems();

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="h-full w-full overflow-y-auto px-5 py-4"
      >
        <div
          className="relative mx-auto w-full max-w-3xl"
          style={{ height: `${virtualizer.getTotalSize()}px` }}
        >
          {virtualRows.map(virtualRow => {
            const itemId = itemIds[virtualRow.index];
            if (!itemId) return null;
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                <MessageBubble
                  sessionId={sessionId}
                  itemId={itemId}
                  workspaceId={workspaceId}
                  onOpenPreview={onOpenPreview}
                />
              </div>
            );
          })}
        </div>
      </div>

      {!pinnedToBottom ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <Button
            variant="secondary"
            size="sm"
            onClick={scrollToBottom}
            className="pointer-events-auto rounded-full shadow-lg"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            <span>回到底部</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
