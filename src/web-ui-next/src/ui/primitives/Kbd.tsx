import type { ComponentPropsWithRef } from 'react';
import { cn } from './cn';

export type KbdProps = ComponentPropsWithRef<'kbd'>;
export function Kbd({ className, children, ...props }: KbdProps) {
  if (children == null || typeof children === 'boolean' || (typeof children === 'string' && !children.trim())) return null;
  return <kbd data-slot="kbd" className={cn('inline-block max-w-full align-middle [overflow-wrap:anywhere] rounded border-[length:var(--flint-hairline)] border-control-edge bg-field px-1 font-mono text-xs/4 text-text-muted', className)} {...props}>{children}</kbd>;
}
