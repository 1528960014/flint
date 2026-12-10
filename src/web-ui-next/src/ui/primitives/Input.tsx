import type { ComponentPropsWithRef } from 'react';
import { cn } from './cn';
import { useImeGuard } from './keyboard';
import { field } from './styles';

export interface InputProps extends ComponentPropsWithRef<'input'> {
  invalid?: boolean;
}

export function Input({ invalid = false, className, ...props }: InputProps) {
  const ime = useImeGuard<HTMLInputElement>(props);
  return <input data-slot="input" aria-invalid={invalid || undefined}
    className={cn(field, 'flex h-8', className)} {...props} {...ime} />;
}
