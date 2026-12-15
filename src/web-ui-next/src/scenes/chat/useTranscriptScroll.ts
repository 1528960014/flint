import { animate } from 'motion';
import type { Virtualizer } from '@tanstack/react-virtual';
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { springPresets, useMotionReduced } from '@/ui/motion';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import type { TranscriptRow } from './transcriptRows';

interface ReadMark { id?: string; length: number; count: number }
interface Bookmark { top: number; pinned: boolean; anchor?: string; within: number; mark?: ReadMark }
// Keep geometry and IDs, not transcripts/DOM/virtualizer instances.
const bookmarks = new Map<string, Bookmark>();
const END_PX = 2;
export function readBookmark(scope: string) { return bookmarks.get(scope); }
function remember(scope: string, bookmark: Bookmark) {
  bookmarks.delete(scope);
  bookmarks.set(scope, bookmark);
  if (bookmarks.size > 32) bookmarks.delete(bookmarks.keys().next().value!);
}

function readMark(ids: string[]): ReadMark {
  const id = ids.at(-1);
  return { id, length: id ? useChatStreamStore.getState().itemsById[id]?.text.length ?? 0 : 0, count: ids.length };
}

export function useTranscriptScroll(
  scope: string, viewport: RefObject<HTMLDivElement | null>,
  virtual: Virtualizer<HTMLDivElement, HTMLDivElement>, rows: TranscriptRow[], ids: string[],
  total: number, searching: boolean, loading: boolean,
) {
  const [initial] = useState(() => readBookmark(scope));
  const [pinned, setPinned] = useState(initial?.pinned ?? true);
  const following = useRef(pinned);
  const mark = useRef(initial?.mark);
  const top = useRef(initial?.top ?? 0);
  const latest = useRef<Bookmark | undefined>(initial);
  const restore = useRef(initial?.pinned ? undefined : initial);
  const aligning = useRef(false);
  const cancelAlignment = useRef<(() => void) | undefined>(undefined);
  const flight = useRef<ReturnType<typeof animate> | null>(null);
  const reduced = useMotionReduced();
  const idsRef = useRef(ids);
  useLayoutEffect(() => { idsRef.current = ids; }, [ids]);
  const stop = useCallback(() => { flight.current?.stop(); flight.current = null; }, []);
  const detach = useCallback(() => {
    stop();
    cancelAlignment.current?.();
    restore.current = undefined;
    if (!following.current) return;
    mark.current = readMark(idsRef.current);
    following.current = false; setPinned(false);
  }, [stop]);
  const attach = useCallback(() => {
    following.current = true; setPinned(true); mark.current = undefined;
  }, []);
  const save = useCallback(() => {
    const el = viewport.current;
    if (!el || restore.current) return;
    const y = el.scrollTop;
    const row = !following.current && virtual.getVirtualItemForOffset?.(y);
    latest.current = { top: y, pinned: following.current, anchor: row ? String(row.key) : undefined,
      within: row ? y - row.start : 0, mark: mark.current };
  }, [viewport, virtual]);

  const settle = useCallback(() => {
    const el = viewport.current;
    if (!el || !following.current || flight.current) return;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    // A native thumb/keyboard scroll can precede delivery of its scroll event.
    if (el.scrollTop < top.current - END_PX && max - el.scrollTop > END_PX) { detach(); save(); return; }
    if (Math.abs(el.scrollTop - max) > 0.5) el.scrollTop = max;
    top.current = el.scrollTop;
  }, [viewport, detach, save]);

  const onScroll = useCallback(() => {
    const el = viewport.current;
    if (!el) return;
    const y = el.scrollTop, gap = el.scrollHeight - el.clientHeight - y;
    if (!flight.current && !aligning.current && !restore.current) {
      if (y < top.current - END_PX && gap > END_PX) detach();
      else if (!searching && y >= top.current - END_PX && gap <= END_PX) attach();
    }
    top.current = y; save();
  }, [viewport, searching, attach, detach, save]);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !rows.length) return;
    if (searching) { detach(); save(); return; }
    if (following.current) settle();
    save();
  }, [total, rows, searching, viewport, settle, save, detach]);

  useLayoutEffect(() => {
    const el = viewport.current, saved = restore.current;
    if (!el || !saved || searching || loading || !rows.length) return;
    const index = rows.findIndex(row => row.key === saved.anchor);
    if (index < 0) { restore.current = undefined; el.scrollTop = saved.top; top.current = el.scrollTop; save(); return; }
    // Keep the request until two measured frames agree. A StrictMode remount,
    // late history restore or a virtualizer's initial offset may replace the
    // very first estimate. Don't mark the bookmark consumed on that estimate.
    let frame = 0, quiet = 0, attempts = 0;
    const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    const cleanup = () => {
      cancelAnimationFrame(frame); aligning.current = false; cancelAlignment.current = undefined;
      for (const event of inputs) el.removeEventListener(event, finish);
      document.removeEventListener('visibilitychange', visibility);
    };
    const finish = () => { cleanup(); restore.current = undefined; top.current = el.scrollTop; save(); };
    const align = () => {
      if (document.hidden) return;
      const node = virtual.elementsCache?.get(saved.anchor!);
      const rect = node?.isConnected ? node.getBoundingClientRect() : undefined;
      const dest = rect ? el.scrollTop + rect.top - el.getBoundingClientRect().top + Math.min(saved.within, rect.height - 1)
        : (virtual.measurementsCache?.[index]?.start ?? saved.top);
      const clamped = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, dest));
      if (rect && Math.abs(clamped - el.scrollTop) < 1) quiet++;
      else { quiet = 0; el.scrollTop = clamped; }
      top.current = el.scrollTop;
      if (quiet >= 2 || ++attempts >= 40) finish();
      else frame = requestAnimationFrame(align);
    };
    const visibility = () => { cancelAnimationFrame(frame); if (!document.hidden) frame = requestAnimationFrame(align); };
    aligning.current = true; cancelAlignment.current = finish;
    for (const event of inputs) el.addEventListener(event, finish, { passive: true });
    document.addEventListener('visibilitychange', visibility);
    align();
    return cleanup;
  }, [viewport, virtual, rows, loading, searching, save]);

  const interrupt = useCallback(() => { if (flight.current) detach(); }, [detach]);
  const mounted = rows.length > 0;
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !mounted) return;
    // Resizes from wrapped input, disclosures, images and late Shiki are not
    // necessarily accompanied by a token or even a new virtual range.
    const ro = typeof ResizeObserver !== 'undefined' && new ResizeObserver(() => { settle(); save(); });
    if (ro) ro.observe(el);
    return () => { if (ro) ro.disconnect(); };
  }, [mounted, viewport, settle, save]);

  useLayoutEffect(() => () => { stop(); cancelAlignment.current?.(); if (latest.current) remember(scope, latest.current); }, [scope, stop]);
  useLayoutEffect(() => {
    if (reduced && flight.current) { stop(); settle(); }
  }, [reduced, stop, settle]);

  const returnToEnd = useCallback(() => {
    const el = viewport.current;
    if (!el) return;
    stop(); cancelAlignment.current?.(); restore.current = undefined; attach();
    el.focus({ preventScroll: true });
    // On a jump across hundreds of rows, project only the final viewport;
    // don't mount every page between the old and new reading positions.
    const max = () => Math.max(0, el.scrollHeight - el.clientHeight);
    const distance = Math.min(el.clientHeight, Math.max(0, max() - el.scrollTop));
    function paint(remaining: number) {
      if (!el || !following.current) return;
      el.scrollTop = max() - Math.max(0, remaining);
      top.current = el.scrollTop;
    }
    if (reduced || distance <= END_PX) { paint(0); save(); return; }
    paint(distance);
    flight.current = animate(distance, 0, { ...springPresets.layout, onUpdate: paint,
      onComplete: () => { flight.current = null; settle(); save(); } });
  }, [attach, reduced, save, settle, stop, viewport]);

  // The current live message also counts once if its body grew after we left.
  const lastSeen = !pinned && mark.current;
  const index = lastSeen && lastSeen.id ? ids.lastIndexOf(lastSeen.id) : -1;
  const unread = useChatStreamStore(s => !lastSeen ? 0 : index < 0 ? Math.max(0, ids.length - lastSeen.count)
    : ids.length - index - 1 + Number((s.itemsById[lastSeen.id!]?.text.length ?? 0) > lastSeen.length));
  return { pinned, following, unread, detach, returnToEnd, onScroll, interrupt };
}
