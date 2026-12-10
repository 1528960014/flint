import { animate } from 'motion/react';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useMotionReduced } from '@/ui/motion';
import { presenceExitSpring } from '@/ui/motion/presets';
import { Retiring } from './transcriptMotion';

interface HostProps {
  id: string; index: number; start: number; hit: boolean;
  leaving: boolean; onExit: (id: string) => void;
  measure: (node: HTMLDivElement | null) => void; children: ReactNode;
}
export function TranscriptHost({ id, index, start, hit, measure, children, leaving, onExit }: HostProps) {
  const present = !leaving;
  const reduced = useMotionReduced();
  const surface = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!leaving) return;
    const el = surface.current;
    let cancelled = false;
    const done = () => { if (!cancelled) onExit(id); };
    if (!el || reduced) {
      queueMicrotask(done);
      return () => { cancelled = true; };
    }
    const exit = animate(el, { opacity: 0 }, { ...presenceExitSpring, onComplete: done });
    return () => { cancelled = true; exit.cancel(); };
  }, [id, leaving, reduced, onExit]);
  return <div data-index={present ? index : -1} data-transcript-key={id}
    data-search-hit={present && hit || undefined} inert={!present} aria-hidden={!present || undefined}
    className={present && hit ? 'outline outline-1 outline-accent' : undefined}
    ref={present ? measure : undefined}
    style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: 'translateY(' + start + 'px)' }}>
    <div data-chat-row-face ref={surface}><Retiring.Provider value={leaving}>{children}</Retiring.Provider></div>
  </div>;
}
