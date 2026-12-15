import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cn } from './cn';

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
export interface BadgeProps extends ComponentPropsWithRef<'span'> {
  tone?: Tone;
  size?: 'sm' | 'md';
  icon?: ReactNode;
}

const tones = {
  neutral: 'bg-hover-wash text-text-muted',
  accent: 'bg-accent/10 text-accent',
  success: 'bg-success/10 text-success',
  warning: 'bg-warning/10 text-warning',
  danger: 'bg-danger/10 text-danger',
  info: 'bg-info/10 text-info',
} satisfies Record<Tone, string>;

export function Badge({ tone = 'neutral', size = 'sm', className, icon, children, ...props }: BadgeProps) {
  if ((children == null || typeof children === 'boolean' || (typeof children === 'string' && !children.trim())) && !icon) return null;
  return <span data-slot="badge" data-tone={tone} data-size={size} className={cn(
    'inline-flex min-w-0 max-w-full items-center gap-1 rounded-full font-medium',
    tones[tone], size === 'sm' ? 'px-1.5 text-meta' : 'px-2 text-label', className,
  )} {...props}>
    {icon != null && <span data-slot="badge-icon" aria-hidden className="shrink-0 [&_svg]:size-3">{icon}</span>}
    <span data-slot="badge-label" className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
  </span>;
}
