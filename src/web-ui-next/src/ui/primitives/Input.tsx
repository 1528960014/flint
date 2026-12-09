import type { InputHTMLAttributes } from 'react';
import { cn } from './cn';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
}

export function Input({ invalid = false, className, ...props }: InputProps) {
  return (
    <input
      aria-invalid={invalid || undefined}
      className={cn(
        'flex h-8 w-full rounded-lg bg-surface px-3 text-sm text-text placeholder:text-text-muted/70 border transition-colors duration-[var(--flint-duration-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:opacity-50 disabled:cursor-not-allowed',
        invalid ? 'border-danger focus-visible:ring-danger/50' : 'border-border focus-visible:border-border-strong',
        className,
      )}
      {...props}
    />
  );
}
