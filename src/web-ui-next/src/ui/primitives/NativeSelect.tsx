import { Children, type ComponentPropsWithRef } from 'react';
import { cn } from './cn';
import { field } from './styles';

/** Native menu, including keyboard search, option groups and fieldset rules. */
export interface NativeSelectProps extends ComponentPropsWithRef<'select'> {
  emptyLabel?: string;
}
export function NativeSelect({ className, emptyLabel = '暂无可选项', children, disabled, ...props }: NativeSelectProps) {
  const empty = !props.dangerouslySetInnerHTML && Children.toArray(children).length === 0;
  return <select data-slot="native-select" disabled={disabled || empty} className={cn(field,
    'h-8 w-auto max-w-full min-w-0 cursor-pointer truncate pe-2 ps-2', className)} {...props}>
    {/* The select is disabled; the fallback option must remain selectable so its label is painted. */}
    {empty ? <option value="">{props['aria-busy'] === true || props['aria-busy'] === 'true' ? '正在读取选项…' : emptyLabel}</option> : children}
  </select>;
}
