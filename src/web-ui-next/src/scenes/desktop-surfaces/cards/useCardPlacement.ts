import { animate, useMotionValue } from 'motion/react';
import { useLayoutEffect, useRef } from 'react';
import type { DesktopCardRecord } from '@/domains/desktop-surfaces/cards';
import { whileVisible } from '@/ui/motion/activity';
import { releaseSpring } from '@/ui/motion/presets';

// Native non-client drag regions do not deliver pointerup to the page. Keep
// BrowserWindow as sole position writer. Invert only the small painted face
// inside its 4px gutter when the scoped feed confirms a new placement.
const GUTTER = 4;
const limit = (delta: number) => Math.max(-GUTTER, Math.min(GUTTER, delta));

export function useCardPlacement(card?: DesktopCardRecord) {
  const face = useRef<HTMLDivElement>(null);
  const id = card?.visible ? card.id : undefined;
  const left = card?.position?.x, top = card?.position?.y;
  const previous = useRef<{ id: string; x: number; y: number } | null>(null);
  const x = useMotionValue(0), y = useMotionValue(0);
  useLayoutEffect(() => {
    const last = previous.current;
    const el = face.current;
    // A freshly auto-placed native card need not have persisted coordinates.
    const win = el?.ownerDocument.defaultView;
    const next = id && win ? { id, x: left ?? win.screenX, y: top ?? win.screenY } : null;
    previous.current = next;
    const reset = () => { x.jump(0); y.jump(0); if (el) el.style.transform = ''; };
    if (!el || !next || last?.id !== next.id) { reset(); return; }
    const paint = () => { el.style.transform = `translate(${limit(x.get())}px, ${limit(y.get())}px)`; };
    let live = true;
    let unwatch: (() => void) | null = null;
    const offX = x.on('change', paint), offY = y.on('change', paint);
    function stop() {
      live = false;
      unwatch?.(); offX(); offY(); x.stop(); y.stop();
    }
    function finish() { if (live) { stop(); reset(); } }
    unwatch = whileVisible(el, finish);
    if (!unwatch) { finish(); return; }

    const settle = (axis: typeof x, delta: number) => {
      const start = limit(axis.get() + delta), speed = axis.getVelocity();
      axis.jump(start);
      return animate(axis, 0, releaseSpring(start, speed, GUTTER));
    };
    const horizontal = settle(x, last.x - next.x), vertical = settle(y, last.y - next.y);
    void Promise.all([horizontal, vertical]).then(finish);
    return stop;
  }, [id, left, top, x, y]);
  return face;
}
