import type { ComponentPropsWithRef } from 'react';
import { cn } from '../primitives/cn';

export type BorderBeamProps = ComponentPropsWithRef<'div'>;
/** The masked edge is decorative; focus and hit testing stay on the control. */
export function BorderBeam({ className, children, ...props }: BorderBeamProps) {
  const rootProps = { 'data-slot': 'border-beam', className: cn('flint-focus-within relative rounded-lg', className), ...props };
  if (props.dangerouslySetInnerHTML) return <div {...rootProps} />;
  return <div {...rootProps}>{children}<span data-slot="border-beam-track" aria-hidden /></div>;
}
