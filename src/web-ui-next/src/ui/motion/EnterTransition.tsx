import type { ComponentPropsWithRef } from 'react';
import { cn } from '../primitives/cn';

export interface EnterTransitionProps extends ComponentPropsWithRef<'div'> {
  variant?: 'surface' | 'popover' | 'modal';
}
export function EnterTransition({ variant = 'surface', className, ...props }: EnterTransitionProps) {
  return <div data-slot="enter-transition" data-variant={variant} className={cn('flint-enter', className)} {...props} />;
}
