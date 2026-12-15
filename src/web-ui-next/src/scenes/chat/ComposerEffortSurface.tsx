import {
  useLayoutEffect,
  useMemo,
  useRef,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { useEffortVisuals, type EffortPaint } from '@/domains/appearance/effortVisuals';
import { cn } from '@/ui';
import { ComposerEffortContext, type ComposerEffortFeedback } from './composerEffortContext';
import './effort-surface.css';

export interface ComposerEffortSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

/**
 * One lighting controller per composer card. Updates DOM attributes and CSS custom
 * properties via rAF so dragging the effort slider never re-renders the textarea.
 */
export function ComposerEffortSurface({
  children,
  className,
  ...props
}: ComposerEffortSurfaceProps) {
  const [enabled] = useEffortVisuals();
  const root = useRef<HTMLDivElement>(null);
  const state = useRef({
    enabled,
    selectedBy: null as symbol | null,
    selected: null as EffortPaint | null,
    gesture: null as symbol | null,
    preview: null as EffortPaint | null,
    dragging: false,
    frame: 0,
    timer: 0,
    beat: false,
  });
  state.current.enabled = enabled;

  const feedback = useMemo<ComposerEffortFeedback>(() => {
    const s = state.current;
    const paintNow = () => {
      const node = root.current;
      if (!node) return;
      const p = s.enabled ? (s.preview ?? s.selected) : null;
      node.toggleAttribute('data-effort', p !== null);
      node.toggleAttribute('data-effort-dragging', s.enabled && s.dragging);
      if (p === null) {
        delete node.dataset.effortBand;
        delete node.dataset.effortPulse;
        node.style.removeProperty('--effort-origin');
      } else {
        node.dataset.effortBand = p.band;
        node.style.setProperty('--effort-origin', `${p.position * 100}%`);
      }
    };
    const schedule = () => {
      if (s.frame) return;
      s.frame = requestAnimationFrame(() => {
        s.frame = 0;
        paintNow();
      });
    };
    return {
      select(owner, paint) {
        if (paint === null && s.selectedBy !== owner) return;
        s.selectedBy = paint === null ? null : owner;
        s.selected = paint;
        schedule();
      },
      preview(owner, paint, dragging = false) {
        if (paint === null && s.gesture !== owner) return;
        s.gesture = paint === null ? null : owner;
        s.preview = paint;
        s.dragging = paint !== null && dragging;
        schedule();
      },
      settle() {
        if (!s.enabled) return;
        const node = root.current;
        if (!node) return;
        s.beat = !s.beat;
        node.dataset.effortPulse = s.beat ? 'a' : 'b';
        window.clearTimeout(s.timer);
        s.timer = window.setTimeout(() => {
          delete node.dataset.effortPulse;
        }, 520);
      },
    };
  }, []);

  useLayoutEffect(() => {
    const s = state.current;
    const node = root.current;
    if (!node) return;
    if (!enabled) {
      cancelAnimationFrame(s.frame);
      s.frame = 0;
      window.clearTimeout(s.timer);
      node.removeAttribute('data-effort');
      node.removeAttribute('data-effort-dragging');
      delete node.dataset.effortBand;
      delete node.dataset.effortPulse;
      node.style.removeProperty('--effort-origin');
    } else {
      const p = s.preview ?? s.selected;
      node.toggleAttribute('data-effort', p !== null);
      node.toggleAttribute('data-effort-dragging', s.dragging);
      if (p !== null) {
        node.dataset.effortBand = p.band;
        node.style.setProperty('--effort-origin', `${p.position * 100}%`);
      }
    }
  }, [enabled]);

  useLayoutEffect(() => {
    const s = state.current;
    return () => {
      cancelAnimationFrame(s.frame);
      s.frame = 0;
      window.clearTimeout(s.timer);
    };
  }, []);

  return (
    <ComposerEffortContext.Provider value={feedback}>
      <div {...props} ref={root} className={cn('flint-effort-surface', className)}>
        {children}
        {enabled ? <span aria-hidden="true" className="flint-effort-surface__light" /> : null}
      </div>
    </ComposerEffortContext.Provider>
  );
}
