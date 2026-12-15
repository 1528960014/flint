import { ChatWelcome } from './ChatWelcome';
import { shallow } from 'zustand/shallow';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown } from 'lucide-react';
import { SpringPresence } from '@/ui/motion';
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ContentRef } from '@/domains/contracts/layout';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import type { TranscriptRow } from './transcriptRows';
import { makeTranscriptSelector } from './transcriptSelector';
import { readBookmark, useTranscriptScroll } from './useTranscriptScroll';
import { TranscriptHost } from './TranscriptHost';
import { useAdmissions } from './transcriptMotion';
import { PrepareDisclosure, useDisclosureProjection } from './transcriptProjection';
import { SearchTurnWindow } from './SearchTurnWindow';
import { clearSearchTarget, useSearchTarget, type SearchTarget } from '@/domains/stores/searchTarget';
import { Button, Skeleton } from '@/ui';
import { ExplorationGroup } from './ExplorationGroup';
import { MessageBubble } from './MessageBubble';

export interface VirtualMessageListProps {
  sessionId: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  onOpenPreview?: (contentRef: ContentRef) => void;
}

export function VirtualMessageList(props: VirtualMessageListProps) {
  const scope = JSON.stringify([props.workspaceId, props.workspacePath, props.sessionId]);
  return <LiveList key={scope} scope={scope} {...props} />;
}

type Scoped = VirtualMessageListProps & { scope: string };
type Projection = ReturnType<ReturnType<typeof makeTranscriptSelector>>;

function LiveList(props: Scoped) {
  const select = useMemo(() => makeTranscriptSelector(props.sessionId), [props.sessionId]);
  const data = useChatStreamStore(select);
  // Keep urgent editor/stop controls ahead of mounting a burst of rich rows.
  // Hydration and removals stay authoritative; only live additions can defer.
  const deferred = useDeferredValue(data);
  const phase = useChatStreamStore.getState().sessionsById[props.sessionId]?.phase;
  const projection = phase === 'streaming' && data.messages.length > deferred.messages.length &&
    deferred.messages.at(-1) === data.messages[deferred.messages.length - 1] ? deferred : data;
  return <Transcript projection={projection} {...props} />;
}

const Transcript = memo(function Transcript({ scope, projection,
  sessionId,
  workspaceId,
  workspacePath,
  onOpenPreview,
}: Scoped & { projection: Projection }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pending = useSearchTarget(s => s.target);
  const [target, setTarget] = useState<SearchTarget | null>(null);

  const { rows, messages } = projection;
  const isLoading = useChatStreamStore(state => Boolean(state.loadingBySession[sessionId]));

  const getItemKey = useCallback((index: number) => rows[index]?.key ?? index, [rows]);
  const keys = useMemo(() => new Set(rows.map(row => row.key)), [rows]);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 96,
    overscan: 4, paddingStart: 16, paddingEnd: 16, getItemKey,
    initialOffset: () => readBookmark(scope)?.top ?? 0,
  });

  const total = virtualizer.getTotalSize();
  const searching = !!target || (pending?.sessionId === sessionId && pending.workspaceId === workspaceId);
  const follow = useTranscriptScroll(scope, scrollRef, virtualizer, rows, messages, total, searching, isLoading);
  const prepareProjection = useDisclosureProjection(scrollRef, total);
  const arrivals = useAdmissions(sessionId, messages, isLoading, follow.pinned);
  const scrollToBottom = () => { setTarget(null); follow.returnToEnd(); };

  const [positioned, setPositioned] = useState(0);
  // Only retain a painted row on a real data deletion. Recycling an ordinary
  // virtual slot doesn't need a presence component, animation or extra commit.
  type Paint = { row: TranscriptRow; index: number; start: number; leaving?: boolean };
  const lastWindow = useRef<Paint[]>([]);
  const [, repaint] = useReducer(n => n + 1, 0);
  const releaseRow = useCallback((id: string) => {
    lastWindow.current = lastWindow.current.filter(entry => entry.row.key !== id);
    repaint();
  }, []);
  const paint: Paint[] = virtualizer.getVirtualItems().flatMap(v =>
    rows[v.index] ? [{ row: rows[v.index]!, index: v.index, start: v.start }] : []);
  if (!isLoading && rows.length) for (const old of lastWindow.current) {
    if (!keys.has(old.row.key)) paint.push({ ...old, leaving: true });
  }
  useLayoutEffect(() => { lastWindow.current = paint; });
  // Snapshot before an edit/rewind commits, not on append, watermark or scroll.
  // This also covers a final answer replacing (rather than extending) a draft.
  useLayoutEffect(() => useChatStreamStore.subscribe(s => ({
    turnIds: s.sessionsById[sessionId]?.turnIds, itemsById: s.itemsById, loading: !!s.loadingBySession[sessionId],
  }), (next, old) => {
    if (next.loading || old.loading) return;
    const ids = next.turnIds, before = old.turnIds;
    if (ids !== before && before?.length && !before.every((id, i) => id === ids?.[i])) {
      prepareProjection(); return;
    }
    if (next.itemsById === old.itemsById) return;
    const replaced = (id: string | undefined) => {
      if (!id) return false;
      const a = old.itemsById[id], b = next.itemsById[id];
      return a && b && a !== b && b.status !== 'streaming' && a.text !== b.text && !b.text.startsWith(a.text);
    };
    if (lastWindow.current.some(({row}) => replaced(row.key) || (row.kind === 'thinking' && replaced(row.bodyId)))) prepareProjection();
  }, { equalityFn: shallow }), [prepareProjection, sessionId]);
  useEffect(() => {
    if (!pending || pending.workspaceId !== workspaceId || pending.sessionId !== sessionId) return;
    setTarget(pending);
    clearSearchTarget(pending.nonce);
  }, [pending, workspaceId, sessionId]);
  const targetTurn = useChatStreamStore(s => target ? s.turnsById[target.turnId] : undefined);
  const targetIndex = targetTurn?.sessionId === sessionId ? rows.findIndex(row => row.key === targetTurn.userItemId) : -1;
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!target || isLoading || targetIndex < 0 || !viewport) return;
    let frame = 0, timer = 0, cancelled = false, stable = 0, attempts = 0;
    const clearPending = () => { window.cancelAnimationFrame(frame); window.clearTimeout(timer); };
    const stop = () => { cancelled = true; clearPending(); };
    const step = () => {
      if (cancelled) return false;
      const row = viewport.querySelector<HTMLElement>('[data-search-hit=true]');
      const top = viewport.getBoundingClientRect().top;
      const delta = row ? row.getBoundingClientRect().top - top : 0;
      const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      const destination = Math.max(0, Math.min(max, viewport.scrollTop + delta));
      // virtual rows above the hit are still acquiring real heights. An
      // estimated offset (and even a mounted row) is not proof of visibility.
      if (row && viewport.clientHeight > 0 && Math.abs(destination - viewport.scrollTop) < 1 &&
          delta < viewport.clientHeight && delta + row.offsetHeight > 0) {
        if (++stable >= 3) { setPositioned(target.nonce); stop(); return false; }
      } else {
        stable = 0;
        if (row) viewport.scrollTop = destination;
        else viewport.scrollTop = virtualizer.measurementsCache?.[targetIndex]?.start ?? 0;
      }
      return ++attempts < 60;
    };
    const schedule = () => {
      if (cancelled) return;
      if (document.hidden) timer = window.setTimeout(align, 32);
      else frame = window.requestAnimationFrame(align);
    };
    const align = () => {
      if (cancelled) return;
      if (step()) schedule();
    };
    // This short, cancellable measurement belongs to one reveal; never pin
    // the reader to a hit once they start navigating on their own.
    const inputs = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
    for (const event of inputs) viewport.addEventListener(event, stop, { passive: true });
    const resume = () => { clearPending(); schedule(); };
    document.addEventListener('visibilitychange', resume);
    resume();
    return () => {
      stop(); document.removeEventListener('visibilitychange', resume);
      for (const event of inputs) viewport.removeEventListener(event, stop);
    };
  }, [target, targetIndex, virtualizer, isLoading]);
  const notice = target && <>
    <div className="flex items-center justify-between px-3 text-xs">
      <span role="status">{isLoading ? '正在定位搜索结果…' : targetIndex < 0 ? '命中较早记录' : positioned === target.nonce ? '已定位命中回合' : '命中回合已标记'}</span>
      <Button size="sm" variant="ghost" onClick={() => setTarget(null)}>清除定位</Button>
    </div>
    {!isLoading && targetIndex < 0 && <SearchTurnWindow key={target.nonce} target={target} />}
  </>;
  if (isLoading && !rows.length) {
    return (
      <div className="flex-1 space-y-3 overflow-hidden p-6">
        <Skeleton className="h-12 w-2/3 ml-auto rounded-2xl" />
        <Skeleton className="h-24 w-4/5 rounded-xl" />
        <Skeleton className="h-16 w-3/4 rounded-xl" />
      </div>
    );
  }

  if (!rows.length) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        {notice}<ChatWelcome hasSession />
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {notice}
      <div
        ref={scrollRef}
        role="region" aria-label="对话记录" tabIndex={0} data-slot="chat-transcript"
        onScroll={follow.onScroll}
        onWheelCapture={e => {
          if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
          const el = e.currentTarget;
          // A scrollable tool receipt owns its wheel until its own boundary.
          for (let n = e.target instanceof HTMLElement ? e.target : null; n && n !== el; n = n.parentElement) {
            if (n.scrollHeight > n.clientHeight && /(auto|scroll)/.test(getComputedStyle(n).overflowY) &&
              (e.deltaY < 0 ? n.scrollTop > 0 : n.scrollHeight - n.clientHeight - n.scrollTop > 1)) return;
          }
          if (e.deltaY < 0 && el.scrollHeight > el.clientHeight) follow.detach();
          else if (e.deltaY !== 0) follow.interrupt();
        }}
        onTouchStartCapture={follow.interrupt} onPointerDownCapture={follow.interrupt}
        onKeyDownCapture={e => {
          if (e.target === e.currentTarget && (['ArrowUp', 'PageUp', 'Home'].includes(e.key) || e.key === ' ' && e.shiftKey)) follow.detach();
        }}
        className="flint-focus-inset min-h-0 flex-1 w-full overflow-y-auto overscroll-contain [overflow-anchor:none] ps-8 pe-5"
      >
        <div
          className="relative mx-auto w-full max-w-[76ch]"
          style={{ height: total }}
        >
          <PrepareDisclosure.Provider value={prepareProjection}>
          {paint.map(({ row, index, start, leaving }) => (
              <TranscriptHost key={row.key} id={row.key} index={index} start={start} leaving={!!leaving} onExit={releaseRow}
                hit={index === targetIndex} measure={virtualizer.measureElement}>
                {row.kind === 'exploration' ? <ExplorationGroup row={row} sessionId={sessionId} workspaceId={workspaceId}
                  workspacePath={workspacePath} onOpenPreview={onOpenPreview} /> : <MessageBubble
                  sessionId={sessionId}
                  itemId={row.key} arrival={arrivals?.get(row.key)}
                  bodyArrival={row.kind === 'thinking' && row.bodyId ? arrivals?.get(row.bodyId) : undefined}
                  bodyId={row.kind === 'thinking' ? row.bodyId : undefined}
                  workspacePath={workspacePath}
                  workspaceId={workspaceId}
                  onOpenPreview={onOpenPreview}
                />}
              </TranscriptHost>
          ))}
          </PrepareDisclosure.Provider>
        </div>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
        <SpringPresence present={!follow.pinned} preset="toast">
          <Button
            variant="secondary"
            size="sm"
            onClick={scrollToBottom}
            className="pointer-events-auto rounded-full shadow-popup"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            <span>回到底部</span>{follow.unread > 0 && <span aria-label={follow.unread + ' 条新消息'} className="rounded-full bg-accent px-1.5 text-accent-fg tabular-nums">{follow.unread}</span>}
          </Button>
        </SpringPresence>
      </div>
    </div>
  );
});
