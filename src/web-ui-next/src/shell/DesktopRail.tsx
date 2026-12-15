import { animate, useMotionValue, visualElementStore } from 'motion/react';
import * as m from 'motion/react-m';
import { ChevronRight } from 'lucide-react';
import { memo, useCallback, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction, type RefObject } from 'react';
import { springPresets, useMotionReduced } from '@/ui/motion';
import { presenceExitSpring } from '@/ui/motion/presets';
import { Sidebar } from './Sidebar';

export type Peek = 'hover' | 'manual' | null;
interface Props {
  fixed: boolean;
  width: number;
  blocked: boolean;
  peek: Peek;
  setPeek: Dispatch<SetStateAction<Peek>>;
  toggle: RefObject<HTMLButtonElement | null>;
  onCreateSession?: () => Promise<void> | void;
}

const RailContent = memo(Sidebar);

export const DesktopRail = memo(function DesktopRail({ fixed, width, blocked, peek, setPeek, toggle, onCreateSession }: Props) {
  const mode = fixed ? 'fixed' : !blocked && peek ? 'peek' : 'hidden';
  const shown = mode !== 'hidden';
  const previous = useRef(mode);
  const [painted, setPainted] = useState(shown);
  const face = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const dwell = useRef<number | undefined>(undefined);
  const reduced = useMotionReduced();
  const x = useMotionValue(0), opacity = useMotionValue(shown ? 1 : 0);
  const cancelDwell = useCallback(() => {
    if (dwell.current !== undefined) cancelAnimationFrame(dwell.current);
    dwell.current = undefined;
  }, []);
  useLayoutEffect(() => cancelDwell, [fixed, blocked, cancelDwell]);

  useLayoutEffect(() => {
    const node = face.current;
    if (!node) return;
    const last = previous.current;
    previous.current = mode;
    const sign = getComputedStyle(node).direction === 'rtl' ? 1 : -1;
    const end = shown ? 0 : sign * (last === 'peek' ? 8 : width);
    let live = true;
    if (shown) setPainted(true);
    const renderer = visualElementStore.get(node);
    if (reduced || !renderer || (mode === last && !shown)) {
      x.jump(end); opacity.jump(shown ? 1 : 0);
      renderer?.render();
      setPainted(shown);
    } else {
      // If the old face still exists, reversing an exit inherits both values
      // and velocities. Only a genuinely hidden rail needs a fresh start.
      if (shown && node.dataset.painted === 'false') {
        x.jump(sign * (mode === 'peek' ? 16 : width)); opacity.jump(mode === 'peek' ? 0 : 1);
        renderer.render();
      }
      const token = mode === 'fixed' ? springPresets.layout : shown ? springPresets.snappy : presenceExitSpring;
      const tracks = [animate(x, end, token), animate(opacity, shown ? 1 : 0, token)];
      if (!shown) void Promise.all(tracks).then(() => { if (live) setPainted(false); });
    }
    return () => { live = false; x.stop(); opacity.stop(); };
  }, [mode, width, reduced, shown, x, opacity]);

  const dismiss = useCallback(() => {
    if (previous.current !== 'peek') return;
    cancelDwell();
    if (face.current?.contains(document.activeElement)) (handle.current ?? toggle.current)?.focus({ preventScroll: true });
    setPeek(null);
  }, [cancelDwell, setPeek, toggle]);
  return <div data-slot="desktop-rail" style={{ width: fixed ? width : 0 }} className="relative z-10 shrink-0"
    onPointerLeave={e => {
      cancelDwell();
      if (e.pointerType !== 'touch' && peek === 'hover') dismiss();
    }}
    onBlur={e => {
      if (!e.relatedTarget || e.currentTarget.contains(e.relatedTarget)) return;
      // Base portals can own focus outside the physical rail. Their own
      // triggers restore it; don't tear down a menu under keyboard navigation.
      if (e.relatedTarget instanceof Element && e.relatedTarget.closest('[data-base-ui-portal]')) return;
      if (peek === 'manual') setPeek(null);
    }}
    onKeyDown={e => {
      if (peek && e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing &&
          e.currentTarget.contains(e.target as Node)) { e.stopPropagation(); dismiss(); }
    }}>
    {!fixed && !blocked && <div data-slot="sidebar-peek-edge"
      className="absolute inset-y-0 start-0 z-10 w-2" onPointerEnter={e => {
        if (document.hidden || e.pointerType === 'touch' || peek || !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return;
        cancelDwell();
        // Require an actual dwell across a paint; a fly-by schedules no entry.
        dwell.current = requestAnimationFrame(() => { dwell.current = undefined; setPeek('hover'); });
      }}>
      <button ref={handle} type="button" data-slot="sidebar-peek-trigger" aria-controls="flint-rail-surface"
        aria-expanded={mode === 'peek'} aria-label={peek ? '收起临时导航' : '查看临时导航'}
        onClick={() => { cancelDwell(); setPeek(p => p ? null : 'manual'); }}
        className="flint-focus absolute start-0 top-1/2 grid h-8 w-5 -translate-y-1/2 place-items-center rounded-e-lg border-[length:var(--flint-hairline)] border-s-0 border-control-edge bg-surface-elevated/90 text-text-muted shadow-control transition-colors hover:border-control-hover hover:text-text">
        <ChevronRight aria-hidden size={14} className={peek ? 'rotate-180 rtl:rotate-0' : 'rtl:rotate-180'} />
      </button>
    </div>}
    <m.div ref={face} id="flint-rail-surface" data-slot="desktop-rail-face" data-mode={mode}
      data-painted={painted} {...{ inert: !shown }} aria-hidden={!shown || undefined}
      hidden={!shown && !painted} style={{ x, opacity, width, pointerEvents: shown ? undefined : 'none' }}
      className={mode === 'peek'
        ? 'flint-space-glass absolute inset-y-1.5 start-1.5 overflow-hidden rounded-xl border-[length:var(--flint-hairline)] border-border shadow-popup'
        : 'absolute inset-y-0 start-0 bg-transparent'}>
      <RailContent visible interactive={shown} onCreateSession={onCreateSession} onNavigate={dismiss} />
    </m.div>
  </div>;
});
