import { useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';
import { cn } from '../primitives/cn';
import { whileVisible } from './activity';

export interface TextShimmerProps extends Omit<ComponentPropsWithRef<'span'>, 'children'> {
  active: boolean;
  children: string;
}
export function TextShimmer({ active, children, className, ...props }: TextShimmerProps) {
  const beam = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const node = beam.current;
    if (!active || !node?.parentElement) return;
    // Measure the readable label, not its intentionally transparent light layer.
    const unwatch = whileVisible(node.parentElement, stop);
    function stop() {
      delete node!.dataset.running;
      node!.removeEventListener('animationend', stop);
      node!.removeEventListener('animationcancel', stop);
      unwatch?.();
    }
    if (!unwatch) return;
    node.dataset.running = '';
    node.addEventListener('animationend', stop);
    node.addEventListener('animationcancel', stop);
    return stop;
  }, [active]); // Streaming label edits must not restart a thinking phase.
  return <span data-slot="text-shimmer" className={cn('relative inline-block text-text-muted', className)} {...props}>
    {children}{active && <span data-slot="text-shimmer-light" aria-hidden ref={beam}>
      <span data-slot="text-shimmer-ink">{children}</span>
    </span>}
  </span>;
}
