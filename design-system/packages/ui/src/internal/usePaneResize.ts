import { useCallback, useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

interface PaneResizeOptions {
  container: HTMLElement;
  cancelValue: () => number;
  axis?: 'x' | 'y';
  valueAt: (delta: number) => number;
  paint: (value: number, final: boolean) => void;
  commit: (value: number, delta: number) => void;
  onResizeStateChange?: (resizing: boolean) => void;
}

/** One pointer owns the document until release. Pointer updates only schedule DOM writes. */
export function usePaneResize() {
  const cancelRef = useRef<(() => void) | null>(null);
  const cancelResize = useCallback(() => cancelRef.current?.(), []);
  useLayoutEffect(() => cancelResize, [cancelResize]);

  const startResize = useCallback((event: ReactPointerEvent<HTMLElement>, {
    container, cancelValue, axis = 'x', valueAt, paint, commit, onResizeStateChange,
  }: PaneResizeOptions) => {
    const target = event.currentTarget;
    const { body, defaultView: view } = target.ownerDocument;
    if (event.button !== 0 || !view || body.hasAttribute('data-pane-resizing')) return;
    event.preventDefault();
    target.focus({ preventScroll: true });
    const pointerId = event.pointerId;
    const origin = axis === 'x' ? event.clientX : event.clientY;
    const cursor = body.style.getPropertyValue('cursor');
    const cursorPriority = body.style.getPropertyPriority('cursor');
    const userSelect = body.style.getPropertyValue('user-select');
    const userSelectPriority = body.style.getPropertyPriority('user-select');
    const listeners = new AbortController();
    let delta = 0;
    let frame: number | null = null;

    const finish = (save: boolean) => {
      if (!cancelRef.current) return;
      cancelRef.current = null;
      listeners.abort();
      if (frame !== null) view.cancelAnimationFrame(frame);
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
      const value = save ? valueAt(delta) : cancelValue();
      paint(value, true);
      body.style.setProperty('cursor', cursor, cursorPriority);
      body.style.setProperty('user-select', userSelect, userSelectPriority);
      body.removeAttribute('data-pane-resizing');
      target.removeAttribute('data-resize-active');
      container.removeAttribute('data-resizing');
      if (save) commit(value, delta);
      onResizeStateChange?.(false);
    };
    const { signal } = listeners;
    cancelRef.current = () => finish(false);
    view.addEventListener('pointermove', e => {
      if (e.pointerId !== pointerId) return;
      delta = (axis === 'x' ? e.clientX : e.clientY) - origin;
      if (frame !== null) return;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        paint(valueAt(delta), false);
      });
    }, { capture: true, signal });
    view.addEventListener('pointerup', e => {
      if (e.pointerId !== pointerId) return;
      delta = (axis === 'x' ? e.clientX : e.clientY) - origin;
      finish(true);
    }, { capture: true, signal });
    // A cancel event may have no usable coordinates. Commit the last tracked position.
    view.addEventListener('pointercancel', e => { if (e.pointerId === pointerId) finish(true); }, { capture: true, signal });
    target.addEventListener('lostpointercapture', e => { if ((e as PointerEvent).pointerId === pointerId) finish(false); }, { signal });
    view.addEventListener('blur', () => finish(false), { signal });
    view.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }, { capture: true, signal });
    target.setPointerCapture?.(pointerId);
    body.style.setProperty('cursor', axis === 'x' ? 'col-resize' : 'row-resize', 'important');
    body.style.setProperty('user-select', 'none', 'important');
    body.setAttribute('data-pane-resizing', 'true');
    container.setAttribute('data-resizing', 'true');
    target.setAttribute('data-resize-active', 'true');
    onResizeStateChange?.(true);
  }, []);

  return { startResize, cancelResize };
}
