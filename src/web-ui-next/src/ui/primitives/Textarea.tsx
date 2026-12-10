import type { ComponentPropsWithRef } from 'react';
import { cn } from './cn';
import { useImeGuard } from './keyboard';
import { field } from './styles';

export interface TextareaProps extends ComponentPropsWithRef<'textarea'> {
  invalid?: boolean;
  resize?: 'vertical' | 'none';
}
export function Textarea({ invalid = false, resize = 'vertical', rows = 3, className, ...props }: TextareaProps) {
  const ime = useImeGuard<HTMLTextAreaElement>(props);
  return <textarea data-slot="textarea" aria-invalid={invalid || undefined} rows={rows} className={cn(
    field, 'block py-2 leading-[1.375rem]', resize === 'none' ? 'resize-none' : 'resize-y', className,
  )} {...props} {...ime} />;
}
