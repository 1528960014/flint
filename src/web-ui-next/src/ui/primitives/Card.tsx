import { useRender } from '@base-ui/react/use-render';
import type { ComponentPropsWithRef } from 'react';
import { cn } from './cn';

export interface CardProps extends useRender.ComponentProps<'div'> { variant?: 'flat' | 'outlined' }
export function Card({ variant = 'flat', className, render, ref, ...props }: CardProps) {
  return useRender({ defaultTagName: 'div', ref, render, props: {
    'data-slot': 'card', 'data-variant': variant, className: cn(
    'min-w-0 max-w-full rounded-xl [overflow-wrap:anywhere] bg-surface text-text',
    variant === 'outlined' && 'border-[length:var(--flint-hairline)] border-border shadow-control', className,
  ), ...props } });
}

export type CardHeaderProps = ComponentPropsWithRef<'div'>;
export function CardHeader({ className, ...props }: CardHeaderProps) {
  return <div data-slot="card-header" className={cn('space-y-1 px-4 pt-4', className)} {...props} />;
}

export interface CardTitleProps extends ComponentPropsWithRef<'h3'> { level?: 2 | 3 | 4 }
export function CardTitle({ level = 3, className, ...props }: CardTitleProps) {
  const Heading = ({ 2: 'h2', 3: 'h3', 4: 'h4' } as const)[level];
  return <Heading data-slot="card-title" className={cn('text-base/6 font-semibold', className)} {...props} />;
}

export type CardDescriptionProps = ComponentPropsWithRef<'p'>;
export function CardDescription({ className, ...props }: CardDescriptionProps) {
  return <p data-slot="card-description" className={cn('text-sm leading-relaxed text-text-muted', className)} {...props} />;
}

export type CardContentProps = ComponentPropsWithRef<'div'>;
export function CardContent({ className, ...props }: CardContentProps) {
  return <div data-slot="card-content" className={cn('p-4', className)} {...props} />;
}

export type CardFooterProps = ComponentPropsWithRef<'div'>;
export function CardFooter({ className, ...props }: CardFooterProps) {
  return <div data-slot="card-footer" className={cn('flex min-w-0 flex-wrap items-center gap-2 px-4 pb-4', className)} {...props} />;
}
