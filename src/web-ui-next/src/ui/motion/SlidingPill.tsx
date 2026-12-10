import { Tabs } from '@base-ui/react/tabs';
import { useLayoutEffect, useRef, type ComponentPropsWithRef, type RefObject } from 'react';
import { cn } from '../primitives/cn';
import { useJoinedRef } from '../primitives/useJoinedRef';

export interface SlidingPillProps extends Omit<ComponentPropsWithRef<'span'>, 'children'> {
  /** Omit inside TabsList. For navigation, put the pill in a relative,
   * isolated parent and pass the current row's ref and selection key. */
  targetRef?: RefObject<HTMLElement | null>;
  activeKey?: string | number;
}
export function SlidingPill({ targetRef, activeKey, className, ref, ...props }: SlidingPillProps) {
  const element = useRef<HTMLSpanElement>(null);
  const joinedRef = useJoinedRef(element, ref);
  useLayoutEffect(() => {
    if (!targetRef) return;
    const pill = element.current;
    const parent = pill?.parentElement;
    const target = targetRef.current;
    if (!pill || !parent) return;
    if (!target) { pill.hidden = true; return; }
    function position() {
      const rect = target!.getBoundingClientRect();
      const bounds = parent!.getBoundingClientRect();
      const left = rect.left - bounds.left - parent!.clientLeft + parent!.scrollLeft;
      const top = rect.top - bounds.top - parent!.clientTop + parent!.scrollTop;
      pill!.style.setProperty('--active-tab-left', left + 'px');
      pill!.style.setProperty('--active-tab-top', top + 'px');
      pill!.style.setProperty('--active-tab-width', rect.width + 'px');
      pill!.style.setProperty('--active-tab-height', rect.height + 'px');
      pill!.hidden = !rect.width || !rect.height;
    }
    position();
    const Resize = parent.ownerDocument.defaultView?.ResizeObserver;
    if (!Resize) return;
    const resize = new Resize(position);
    resize.observe(parent);
    resize.observe(target);
    return () => resize.disconnect();
  }, [activeKey, targetRef]);
  const classes = cn('flint-sliding-pill pointer-events-none absolute -z-10 rounded-md bg-surface-elevated', className);
  return targetRef
    ? <span data-slot="sliding-pill" aria-hidden ref={joinedRef} className={classes} {...props} />
    : <Tabs.Indicator data-slot="sliding-pill" aria-hidden ref={joinedRef} className={classes} {...props} />;
}
