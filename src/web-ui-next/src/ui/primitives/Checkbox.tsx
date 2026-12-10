import { Checkbox as Base } from '@base-ui/react/checkbox';
import { Check, Minus } from 'lucide-react';
import type { ComponentPropsWithRef } from 'react';
import '../feedback/feedback.css';
import { partClass } from './styles';

export type CheckboxProps = Omit<ComponentPropsWithRef<typeof Base.Root>, 'onCheckedChange'> & {
  onCheckedChange?: (checked: boolean) => void;
};
export function Checkbox({ className, children, onCheckedChange, ...props }: CheckboxProps) {
  return <Base.Root data-slot="checkbox" className={partClass(
    'flint-focus relative inline-flex cursor-pointer before:absolute before:-inset-1 not-data-[disabled]:hover:border-accent not-data-[disabled]:active:outline-1 aria-invalid:border-danger size-4 shrink-0 items-center justify-center rounded border border-control-mark bg-surface text-accent-fg data-[checked]:border-accent data-[checked]:bg-accent data-[indeterminate]:border-accent data-[indeterminate]:bg-accent data-[disabled]:pointer-events-none data-[disabled]:opacity-45',
    className,
  )} onCheckedChange={value => onCheckedChange?.(value)} {...props}>
    {children ?? <CheckboxIndicator keepMounted />}
  </Base.Root>;
}

export type CheckboxIndicatorProps = ComponentPropsWithRef<typeof Base.Indicator>;
export function CheckboxIndicator({ className, children, ...props }: CheckboxIndicatorProps) {
  return <Base.Indicator data-slot="checkbox-indicator" aria-hidden className={partClass('group/check pointer-events-none inline-flex data-[unchecked]:opacity-0', className)} {...props}>
    {children ?? <><Check data-slot="checkbox-mark" className="size-3.5 group-data-[indeterminate]/check:hidden" />
      <Minus data-slot="checkbox-mark" className="hidden size-3.5 group-data-[indeterminate]/check:block" /></>}
  </Base.Indicator>;
}
