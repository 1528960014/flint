import { useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';
import { cn } from '../primitives/cn';
import { tween } from './activity';

export interface NumberTickerProps extends Omit<ComponentPropsWithRef<'span'>, 'children'> {
  value: number | null;
  /** Pass the owning surface's locale formatter (currency, unit, percent, …). */
  format?: Intl.NumberFormat;
  placeholder?: string;
}

const duration = 280;
export function NumberTicker({ value, format, placeholder = '—', className, ...props }: NumberTickerProps) {
  const visual = useRef<HTMLSpanElement>(null);
  const previous = useRef(value);
  const changedAt = useRef(-Infinity);
  const valid = value !== null && Number.isFinite(value);
  const label = valid ? (format?.format(value) ?? String(value)) : placeholder;

  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = value;
    const node = visual.current;
    if (!node) return;
    node.textContent = label;
    // First render, unavailable data, formatting-only changes: no invented zero.
    if (!valid || from === null || !Number.isFinite(from) || value === from) return;
    const now = node.ownerDocument.defaultView!.performance.now();
    const rapid = now - changedAt.current < duration;
    changedAt.current = now;
    if (rapid) return;
    return tween(node, t => {
      const n = from * (1 - t) + value * t;
      const text = t === 1 ? label : format?.format(n) ?? String(
        Number.isInteger(value) && Number.isInteger(from) ? Math.round(n) : Number(n.toFixed(3)),
      );
      if (node.textContent !== text) node.textContent = text;
    }, duration);
  }, [value, valid, format, label]);

  return <span data-slot="number-ticker" className={cn('tabular-nums', className)} {...props}>
    <span data-slot="number-ticker-value" ref={visual} aria-hidden>{label}</span>
    <span className="sr-only">{label}</span>
  </span>;
}
