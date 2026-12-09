import React, { createContext, forwardRef, useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react';
import './ComposerEffortSurface.scss';

const colors = ['accent-default', 'status-info-content', 'status-success-content', 'status-warning-content', 'status-danger-content'];
export function effortColor(position: number) {
  const x = Math.min(1, Math.max(0, position)) * (colors.length - 1);
  const i = Math.floor(x);
  return `color-mix(in oklab, var(--openbitfun-color-${colors[i]}) ${((1 - (x - i)) * 100).toFixed(1)}%, var(--openbitfun-color-${colors[Math.ceil(x)]}))`;
}

interface EffortFeedback {
  select: (owner: symbol, position: number | null) => void;
  preview: (owner: symbol, position: number | null, dragging?: boolean) => void;
  settle: () => void;
}

const Context = createContext<EffortFeedback | null>(null);
export const useComposerEffort = () => useContext(Context);

/** One controller per real input box. React context crosses Portal boundaries without
 * window events; pointer moves do not re-render the editor or another session. */
export const ComposerEffortSurface = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  function ComposerEffortSurface({ children, ...props }, forwardedRef) {
    const root = useRef<HTMLDivElement>(null);
    useImperativeHandle(forwardedRef, () => root.current!);
    const state = useRef({
      selectedBy: null as symbol | null, selected: null as number | null,
      gesture: null as symbol | null, preview: null as number | null, dragging: false,
      frame: 0, timer: 0, beat: false,
    });
    const feedback = useMemo<EffortFeedback>(() => {
      const s = state.current;
      const schedule = () => {
        if (s.frame) return;
        s.frame = requestAnimationFrame(() => {
          s.frame = 0;
          const node = root.current;
          if (!node) return;
          const p = s.preview ?? s.selected;
          node.toggleAttribute('data-effort', p !== null);
          node.toggleAttribute('data-effort-dragging', s.dragging);
          if (p === null) {
            node.style.removeProperty('--effort-tone');
            node.style.removeProperty('--effort-origin');
          } else {
            node.style.setProperty('--effort-tone', effortColor(p));
            node.style.setProperty('--effort-origin', `${p * 100}%`);
          }
        });
      };
      return {
        select(owner, position) {
          if (position === null && s.selectedBy !== owner) return;
          s.selectedBy = position === null ? null : owner;
          s.selected = position;
          schedule();
        },
        preview(owner, position, dragging = false) {
          if (position === null && s.gesture !== owner) return;
          s.gesture = position === null ? null : owner;
          s.preview = position;
          s.dragging = position !== null && dragging;
          schedule();
        },
        settle() {
          const node = root.current;
          if (!node) return;
          s.beat = !s.beat;
          node.dataset.effortPulse = s.beat ? 'a' : 'b';
          window.clearTimeout(s.timer);
          s.timer = window.setTimeout(() => { delete node.dataset.effortPulse; }, 520);
        },
      };
    }, []);
    useLayoutEffect(() => {
      const s = state.current;
      return () => {
        cancelAnimationFrame(s.frame);
        s.frame = 0;
        window.clearTimeout(s.timer);
      };
    }, []);
    return <Context.Provider value={feedback}><div {...props} ref={root}>
      {children}
      <span aria-hidden="true" className="openbitfun-effort-surface__light" />
    </div></Context.Provider>;
  },
);
