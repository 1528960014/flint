import { useEffect, useRef, type DOMAttributes, type FocusEventHandler } from 'react';

/** Safari may report a composition key as 229 rather than isComposing. */
export function composing(event: Event | undefined) {
  return !!event && (('isComposing' in event && event.isComposing === true) ||
    ('keyCode' in event && event.keyCode === 229));
}

type ImeEvents<T> = Pick<DOMAttributes<T>, 'onCompositionStart' | 'onCompositionEnd' | 'onKeyDownCapture' | 'onKeyUpCapture' | 'onPointerDownCapture'> & {
  onBlur?: FocusEventHandler<T>;
};

/** Stopping key propagation doesn't cancel HTML's implicit submit activation.
 * Cancel ONLY that activation (which may target a button outside the form);
 * leave the IME key's native default alone. The lease ends with this task,
 * not after an arbitrary post-composition debounce. */
function guardImplicitSubmit(node: HTMLElement) {
  const doc = node.ownerDocument, win = doc.defaultView;
  if (!win || !(node instanceof win.HTMLInputElement) || !node.form) return;
  const form = node.form;
  function cancel(event: Event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function click(event: MouseEvent) {
    if (event.detail !== 0 || !(event.target instanceof win!.Element)) return;
    const button = event.target.closest('button,input');
    if ((button instanceof win!.HTMLButtonElement || button instanceof win!.HTMLInputElement) &&
        button.form === form && (button.type === 'submit' || button.type === 'image')) cancel(event);
  }
  const clear = () => {
    win.clearTimeout(timer);
    form.removeEventListener('submit', cancel, true);
    doc.removeEventListener('click', click, true);
  };
  doc.addEventListener('click', click, true);
  form.addEventListener('submit', cancel, true);
  const timer = win.setTimeout(clear, 0);
  return clear;
}

/** Stop command handlers (including the field's own onKeyDown), never the
 * IME's native default. No timeout: a fresh Enter immediately after commit
 * belongs to the application. The confirming key's keyup still belongs to IME. */
export function useImeGuard<T extends HTMLElement>(events: ImeEvents<T>): ImeEvents<T> {
  const active = useRef(false);
  const held = useRef(new Set<string>());
  const clearSubmit = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => clearSubmit.current?.(), []);
  return {
    onCompositionStart(e) { active.current = true; events.onCompositionStart?.(e); },
    onCompositionEnd(e) { active.current = false; events.onCompositionEnd?.(e); },
    // Text fields match :focus-visible even after a mouse click in Chromium.
    // Suppress only this pointer-origin ring, never a subsequent key focus.
    onPointerDownCapture(e) { e.currentTarget.dataset.pointerFocus = ''; events.onPointerDownCapture?.(e); },
    onBlur(e) {
      clearSubmit.current?.();
      delete e.currentTarget.dataset.pointerFocus;
      active.current = false;
      held.current.clear();
      events.onBlur?.(e);
    },
    onKeyDownCapture(e) {
      delete e.currentTarget.dataset.pointerFocus;
      const key = e.code || e.key;
      clearSubmit.current?.();
      clearSubmit.current = undefined;
      if (active.current || composing(e.nativeEvent)) {
        if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter') clearSubmit.current = guardImplicitSubmit(e.currentTarget);
        held.current.add(key);
        e.stopPropagation();
        return;
      }
      held.current.delete(key);
      events.onKeyDownCapture?.(e);
    },
    onKeyUpCapture(e) {
      const consumed = held.current.delete(e.code || e.key);
      if (consumed || active.current || composing(e.nativeEvent)) { e.stopPropagation(); return; }
      events.onKeyUpCapture?.(e);
    },
  };
}
