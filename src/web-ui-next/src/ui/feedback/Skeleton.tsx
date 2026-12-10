import type { ReactNode } from 'react';
import { cn } from '../primitives/cn';
import './feedback.css';

export interface SkeletonProps {
  className?: string;
  loading?: boolean;
  children?: ReactNode;
}

/** Bare Skeleton remains a decorative block. In reveal mode the real content
 * owns layout throughout; if its data isn't available yet, reserve its final
 * slot with className (height/aspect ratio). Never clone an interactive tree. */
export function Skeleton({ className, loading, children }: SkeletonProps) {
  if (loading === undefined && children == null) {
    return <div data-slot="skeleton" aria-hidden="true" className={cn('rounded-md bg-surface-elevated', className)} />;
  }
  return <div data-slot="skeleton" aria-busy={!!loading} className={cn('relative grid min-w-0 rounded-md', className)}>
    <div data-slot="skeleton-content" aria-hidden={loading || undefined} inert={loading || undefined}
      className={cn('min-w-0', loading && 'pointer-events-none opacity-0')}>{children}</div>
    <div data-slot="skeleton-mask" aria-hidden="true"
      className={cn('pointer-events-none absolute inset-0 rounded-[inherit] bg-surface-elevated', !loading && 'opacity-0')} />
  </div>;
}
