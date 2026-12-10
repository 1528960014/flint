import { animate } from 'motion/react';
import { createContext, useContext, useLayoutEffect, useMemo, useRef } from 'react';
import { springPresets } from '@/ui/motion';
import { whileVisible } from '@/ui/motion/activity';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { ComposerOrigin } from './composerFlight';

// A virtual mount is not an admission. Only the first visible consumption of a
// newly appended ID may animate. Never enqueue animations while reading history.
export interface Arrival { delay: number; consumed?: boolean }
export const Retiring = createContext(false);
export function useAdmissions(sessionId: string, messages: string[], loading: boolean, pinned: boolean) {
  const prev = useRef<{ ids: string[]; loading: boolean; live: boolean } | null>(null);
  const phase = useChatStreamStore.getState().sessionsById[sessionId]?.phase;
  const live = !!phase && phase !== 'idle' && phase !== 'error';
  const admitted = useMemo(() => {
    const old = prev.current;
    if (!old || loading || old.loading || !pinned || (!live && !old.live) || document.hidden) return null;
    const tail = old.ids.at(-1);
    const at = tail ? messages.lastIndexOf(tail) : -1;
    if ((tail && at < 0) || messages.length === at + 1) return null;
    const suffix = messages.slice(at + 1);
    // Initial historical snapshots (including a reconnect) aren't live arrivals.
    if (!tail && !useChatStreamStore.getState().turnsById[
      useChatStreamStore.getState().itemsById[suffix[0]!]?.turnId ?? ''
    ]?.clientTurnId) return null;
    return new Map<string, Arrival>(suffix.map((id, i) => [id, { delay: suffix.length <= 3 ? i * 0.012 : 0 }]));
  }, [messages, pinned, loading, live]);
  useLayoutEffect(() => { prev.current = { ids: messages, loading, live }; }, [messages, loading, live]);
  return admitted;
}

/** Animate the bubble, not the absolute host owned by TanStack. The source is
 * the real textarea rect captured on send; content isn't scaled or reparented. */
export function useMessageEntry(id: string, sessionId: string, user: boolean, arrival?: Arrival) {
  const host = useRef<HTMLDivElement>(null);
  const origin = useContext(ComposerOrigin);
  const lease = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => () => lease.current?.(), []);
  useLayoutEffect(() => {
    const node = host.current;
    if (!node || !arrival || arrival.consumed) return;
    const { delay } = arrival;
    // Parent layout effects first measure the mounted row and pin the viewport.
    // One microtask, not a recurring animation frame or a new React commit.
    let disposed = false;
    // Don't flash the final pose while Motion resolves its first keyframe.
    const clearPose = () => { node.style.removeProperty('transform'); node.style.removeProperty('opacity'); };
    node.style.opacity = '0';
    lease.current = () => { disposed = true; clearPose(); };
    queueMicrotask(() => {
      if (disposed || !node.isConnected || arrival.consumed) return;
      arrival.consumed = true;
      const source = user && origin?.current;
      if (source && origin) origin.current = null;
      const stop = () => { controls.cancel(); clearPose(); release?.(); };
      // The *projected* bubble starts behind the editor/clip. Visibility is
      // about its destination row, not that transient off-screen start pose.
      const release = whileVisible(node.closest<HTMLElement>('[data-transcript-key]') ?? node, stop);
      if (!release) { clearPose(); return; }
      const rect = node.getBoundingClientRect();
      const s = useChatStreamStore.getState();
      const tid = s.itemsById[id]?.turnId;
      const fly = source && source.sessionId === sessionId && source.doc === node.ownerDocument &&
        source.rect.width > 0 && source.rect.height > 0 && source.rect.top < source.doc.documentElement.clientHeight &&
        source.rect.bottom > 0 && tid && tid !== source.previousTurn && s.turnsById[tid]?.clientTurnId;
      const controls = animate(node, { opacity: [0, 1],
        x: [fly ? source.rect.right - rect.right : 0, 0],
        y: [fly ? source.rect.top - rect.top : 4, 0] },
      { ...(fly ? springPresets.layout : springPresets.gentle), delay: user ? 0 : delay,
        onComplete: () => { release(); clearPose(); } });
      lease.current = stop;
    });
  }, [arrival, id, origin, sessionId, user]);
  return host;
}
