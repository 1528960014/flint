import React, { createContext, forwardRef, useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef } from 'react';
import { useStore } from 'zustand';
import { effortVisualsStore } from '@/infrastructure/appearance/preferences/effortVisualsStore';
import type { EffortPaint } from '../reasoningPresetPresentation';
import './EffortMaterial.scss';
import './ComposerEffortSurface.scss';


interface EffortFeedback {
  select: (owner: symbol, paint: EffortPaint | null) => void;
  preview: (owner: symbol, paint: EffortPaint | null, dragging?: boolean) => void;
  settle: () => void;
}

const Context = createContext<EffortFeedback | null>(null);
export const useComposerEffort = () => useContext(Context);

/** One controller per real input box. React context crosses Portal boundaries without
 * window events; pointer moves do not re-render the editor or another session. */
export const ComposerEffortSurface = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  function ComposerEffortSurface({ children, ...props }, forwardedRef) {
    const enabled = useStore(effortVisualsStore, state => state.enabled);
    const root = useRef<HTMLDivElement>(null);
    useImperativeHandle(forwardedRef, () => root.current!);
    const state = useRef({
      enabled,
      selectedBy: null as symbol | null, selected: null as EffortPaint | null,
      gesture: null as symbol | null, preview: null as EffortPaint | null, dragging: false,
      frame: 0, timer: 0, beat: false,
    });
    state.current.enabled = enabled;
    const feedback = useMemo<EffortFeedback>(() => {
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
          if (!s.enabled) return;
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
    return <Context.Provider value={feedback}><div data-openbitfun-component="chat-input" data-openbitfun-part="effortSurface" {...props} ref={root}>
      {children}
      {enabled && <span aria-hidden="true" className="openbitfun-effort-surface__light" />}
    </div></Context.Provider>;
  },
);
