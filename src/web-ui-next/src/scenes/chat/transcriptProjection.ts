import { animate } from 'motion/react';
import { createContext, useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { springPresets, useMotionReduced } from '@/ui/motion';
import { whileVisible } from '@/ui/motion/activity';

export const PrepareDisclosure = createContext<() => void>(() => {});

/** Only a discrete disclosure takes a First snapshot. Text growth and
 * ordinary scrolling never measure a column of rectangles. Each Last rect
 * belongs to a final, auto-sized layout; only the face translates. */
export function useDisclosureProjection(view: RefObject<HTMLElement | null>, total: number) {
  const reduced = useMotionReduced();
  const pending = useRef(new Map<HTMLElement, number>());
  const tracks = useRef(new Map<HTMLElement, () => void>());
  const frame = useRef(0);
  const localTop = (node: HTMLElement) => {
    const y = node.getBoundingClientRect().top;
    const parent = node.hasAttribute('data-reply-body') && node.closest('[data-chat-row-face]');
    return parent ? y - parent.getBoundingClientRect().top : y;
  };
  const cancel = useCallback(() => {
    cancelAnimationFrame(frame.current); pending.current.clear();
    for (const stop of tracks.current.values()) stop();
    tracks.current.clear();
  }, []);
  const project = useCallback(() => {
    const moves: [HTMLElement, number][] = [];
    for (const [node, first] of pending.current) {
      if (!node.isConnected || node.closest('[inert]')) { pending.current.delete(node); continue; }
      const delta = first - localTop(node);
      if (Math.abs(delta) >= 1) { moves.push([node, delta]); pending.current.delete(node); }
    }
    for (const [node, delta] of moves) {
      const controls = animate(node, { y: [delta, 0] }, springPresets.layout);
      const finish = () => { controls.cancel(); node.style.removeProperty('transform'); unwatch?.(); tracks.current.delete(node); };
      const unwatch = whileVisible(node, finish);
      if (!unwatch) { finish(); continue; }
      tracks.current.set(node, finish);
      void controls.then(() => { if (tracks.current.get(node) === finish) finish(); });
    }
  }, []);
  useLayoutEffect(() => { project(); }, [total, project]);
  useLayoutEffect(() => cancel, [reduced, cancel]);
  return useCallback(() => {
    const viewport = view.current;
    if (reduced || !viewport) return;
    const { top, bottom } = viewport.getBoundingClientRect();
    const first = new Map<HTMLElement, number>();
    for (const el of viewport.querySelectorAll<HTMLElement>('[data-chat-row-face], [data-reply-body]')) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > top && rect.top < bottom) first.set(el, localTop(el));
    }
    cancel(); pending.current = first;
    // The Base commit and the virtualizer's ResizeObserver may land on
    // opposite sides of a paint. Stop after this one measurement boundary.
    frame.current = requestAnimationFrame(() => {
      project(); frame.current = requestAnimationFrame(() => { project(); pending.current.clear(); });
    });
  }, [view, reduced, cancel, project]);
}
