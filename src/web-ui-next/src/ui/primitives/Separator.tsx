import type { ComponentPropsWithRef } from 'react';
import { cn } from './cn';

export interface SeparatorProps extends ComponentPropsWithRef<'div'> {
  orientation?: 'horizontal' | 'vertical';
  decorative?: boolean;
}
export function Separator({ orientation = 'horizontal', decorative = true, className, ...props }: SeparatorProps) {
  return <div data-slot="separator" data-orientation={orientation} role={decorative ? undefined : 'separator'}
    aria-hidden={decorative || undefined} aria-orientation={decorative ? undefined : orientation}
    className={cn('min-w-0 max-w-full shrink-0 bg-border', orientation === 'horizontal'
      ? 'h-[var(--flint-hairline)] w-full' : 'w-[var(--flint-hairline)] self-stretch', className)} {...props} />;
}
