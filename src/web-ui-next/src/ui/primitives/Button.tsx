import { Children, type ComponentPropsWithRef } from 'react';
import { BusyMark } from '../feedback/BusyMark';
import { ControlScope, OverflowHint } from '../feedback/OverflowHint';
import { PressScale } from '../motion/GestureRecipes';
import { cn } from './cn';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon';

export interface ButtonProps extends ComponentPropsWithRef<'button'> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  faceClassName?: string;
  /** Full label for a custom truncated face (mark its label with data-overflow-label). */
  overflowLabel?: string;
}

const face = {
  primary: 'border-transparent bg-accent shadow-control group-enabled/button:group-hover/button:brightness-105',
  secondary: 'border-control-edge bg-surface-elevated shadow-control group-enabled/button:group-hover/button:border-control-hover',
  ghost: 'border-transparent group-enabled/button:group-hover/button:bg-hover-wash',
  danger: 'border-danger/20 bg-danger/5 group-enabled/button:group-hover/button:underline',
} satisfies Record<ButtonVariant, string>;
const ink = { primary: 'text-accent-fg', secondary: 'text-text', ghost: 'text-text-muted enabled:hover:text-text', danger: 'text-danger' };
const sizeClass = {
  sm: 'h-7 gap-1.5 rounded-md text-label', md: 'h-8 gap-2 rounded-lg text-control',
  lg: 'h-10 gap-2 rounded-lg text-control', icon: 'size-8 rounded-lg',
};
const padding = { sm: 'px-2.5', md: 'px-3', lg: 'px-4', icon: 'p-0' };

export function Button({ variant = 'secondary', size = 'md', type = 'button', loading = false,
  disabled, className, faceClassName, overflowLabel, children, onClick, dangerouslySetInnerHTML, ...props }: ButtonProps) {
  const content = children ?? props['aria-label'] ?? props.title;
  const unavailable = props['aria-disabled'] === true || props['aria-disabled'] === 'true';
  if (!Children.toArray(content).some(child => typeof child !== 'string' || child.trim()) &&
      !dangerouslySetInnerHTML && !props['aria-labelledby']) return null;
  const host = <PressScale data-slot="button" data-variant={variant} data-size={size}
    type={type} disabled={disabled || loading}
    className={cn('group/button flint-focus inline-flex min-w-0 max-w-full cursor-pointer items-center justify-center font-medium select-none disabled:pointer-events-none disabled:text-text-muted aria-disabled:text-text-muted',
      ink[variant], sizeClass[size], className)}
    faceClassName={cn('relative h-full w-full min-w-0 rounded-[inherit] border-[length:var(--flint-hairline)] transition-colors duration-[var(--flint-duration-fast)] group-disabled/button:border-transparent group-disabled/button:bg-surface group-disabled/button:shadow-none group-aria-disabled/button:border-transparent group-aria-disabled/button:bg-surface group-aria-disabled/button:shadow-none [justify-content:inherit]',
      face[variant], padding[size], faceClassName)}
    onClick={event => {
      if (unavailable) { event.preventDefault(); event.stopPropagation(); return; }
      onClick?.(event);
    }} {...props} aria-busy={loading || props['aria-busy']}>
    <span data-slot="button-label" className={cn('inline-flex min-w-0 max-w-full items-center gap-[inherit] [justify-content:inherit] [&>svg]:shrink-0', loading && 'opacity-0')} dangerouslySetInnerHTML={dangerouslySetInnerHTML}>
      {dangerouslySetInnerHTML ? undefined : Children.map(content, child => typeof child === 'string' || typeof child === 'number'
        ? <span data-overflow-label="" className="min-w-0 truncate">{child}</span> : child)}
    </span>
    {loading && <span aria-hidden className="absolute inset-0 grid place-items-center"><BusyMark /></span>}
  </PressScale>;
  // No extra DOM/interactive host. Static form behavior also works before the
  // small animation tier loads; never import domMax for a press.
  // Respect an explicit outer tooltip/title. Otherwise every clipped label,
  // including a mixed icon/text face, has a hover AND keyboard equivalent.
  return <ControlScope>{'data-base-ui-tooltip-trigger' in props
    ? host : <OverflowHint disabled={!!props.title || !!disabled || loading} text={overflowLabel ?? (typeof content === 'string' ? content : undefined)}>{host}</OverflowHint>}</ControlScope>;
}
