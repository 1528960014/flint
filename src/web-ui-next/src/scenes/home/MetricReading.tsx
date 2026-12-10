import { memo, useLayoutEffect, useRef } from 'react';
import { NumberTicker } from '@/ui/motion';
import { whileVisible } from '@/ui/motion/activity';

/** The ink settles by a few pixels; the value itself never springs past a
 * receipt (important for money / percentages). NumberTicker owns formatting,
 * rapid updates and the screen-reader copy. Never fabricate a first zero. */
export const MetricReading = memo(function MetricReading({ value, format }: {
  value: number | null; format: Intl.NumberFormat; pending: boolean;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const previous = useRef(value);
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = value;
    const node = host.current;
    if (!node?.animate || from === null || value === null || from === value) return;
    let animation: Animation | undefined;
    const release = whileVisible(node, () => animation?.cancel());
    if (!release) return;
    const css = getComputedStyle(node);
    const duration = parseFloat(css.getPropertyValue('--flint-spring-bouncy-duration'));
    if (!(duration > 0)) { release(); return; }
    animation = node.animate([{transform:'translateY(3px)'}, {transform:'translateY(0)'}], {
      duration, easing: css.getPropertyValue('--flint-spring-bouncy').trim(),
    });
    void animation.finished.then(release, release);
    return () => { animation?.cancel(); release(); };
  }, [value]);
  return <span ref={host} className="inline-block"><NumberTicker value={value} format={format} /></span>;
}, (previous, next) => next.pending || (previous.value === next.value && previous.format === next.format));
