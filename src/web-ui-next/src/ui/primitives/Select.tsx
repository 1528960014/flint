import { Select as BaseSelect } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import type { AriaAttributes, ReactNode, Ref } from 'react';
import { Button } from './Button';
import { cn } from './cn';
import { menuPopup, menuRow } from './styles';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends Pick<AriaAttributes, 'aria-invalid' | 'aria-describedby' | 'aria-labelledby' | 'aria-busy'> {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string;
  emptyLabel?: string;
  loading?: boolean;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  ref?: Ref<HTMLButtonElement>;
}

export function Select({ value, defaultValue, onValueChange, options, placeholder = 'Select…',
  emptyLabel = '暂无可选项', loading = false, disabled = false, className, ariaLabel, ref, ...aria }: SelectProps) {
  const empty = !options.length;
  const prompt = loading && empty ? '正在读取选项…' : empty ? emptyLabel : placeholder;
  const labelFor = (v: unknown) => v == null ? prompt : options.find(o => o.value === v)?.label ?? '原选项已不可用';
  return <BaseSelect.Root items={options} value={value} defaultValue={defaultValue} disabled={disabled || loading || empty}
    onValueChange={next => { if (typeof next === 'string') onValueChange?.(next); }}>
    <BaseSelect.Trigger data-slot="select-trigger" ref={ref} aria-label={ariaLabel} {...aria}
      className={cn('min-w-[min(8.75rem,100%)] justify-between [&_[data-slot=button-label]]:w-full', className)}
      render={(attributes, state) => <Button {...attributes} loading={loading}
        faceClassName="bg-field shadow-none transition-[background-color,border-color,box-shadow] group-focus-visible/button:border-accent/60 group-focus-visible/button:ring-2 group-focus-visible/button:ring-accent/25 group-aria-invalid/button:border-danger"
        overflowLabel={labelFor(state.value)} />}>
      <BaseSelect.Value data-slot="select-value" data-overflow-label="" className="min-w-0 truncate text-start">
        {labelFor}
      </BaseSelect.Value>
      <BaseSelect.Icon data-slot="select-icon" aria-hidden className="shrink-0">
        <ChevronDown className="size-3.5 text-text-muted" />
      </BaseSelect.Icon>
    </BaseSelect.Trigger>
    <BaseSelect.Portal>
      <BaseSelect.Positioner data-slot="select-positioner" sideOffset={4} className="z-50">
        <BaseSelect.Popup data-slot="select-content" className={cn(menuPopup, 'min-w-[min(var(--anchor-width),var(--available-width))]')}>
          <BaseSelect.List data-slot="select-list">{options.map(option =>
            <BaseSelect.Item data-slot="select-item" key={option.value} value={option.value} disabled={option.disabled}
              className={cn(menuRow, 'justify-between active:bg-selection data-[disabled]:line-through')}>
              <BaseSelect.ItemText data-slot="select-item-text" className="min-w-0 [overflow-wrap:anywhere]">{option.label}</BaseSelect.ItemText>
              <BaseSelect.ItemIndicator data-slot="select-item-indicator" aria-hidden className="shrink-0">
                <Check className="size-3.5 text-accent" />
              </BaseSelect.ItemIndicator>
            </BaseSelect.Item>)}</BaseSelect.List>
        </BaseSelect.Popup>
      </BaseSelect.Positioner>
    </BaseSelect.Portal>
  </BaseSelect.Root>;
}

export type SelectChildren = ReactNode;
