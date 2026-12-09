import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { cn } from './cn';

export interface SwitchProps {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function Switch({
  checked,
  defaultChecked,
  onCheckedChange,
  disabled = false,
  ariaLabel,
  className,
}: SwitchProps) {
  return (
    <BaseSwitch.Root
      checked={checked}
      defaultChecked={defaultChecked}
      disabled={disabled}
      aria-label={ariaLabel}
      onCheckedChange={next => onCheckedChange?.(next)}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-border bg-surface transition-colors duration-[var(--flint-duration-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 data-[checked]:bg-accent data-[checked]:border-accent disabled:opacity-50 cursor-pointer',
        className,
      )}
    >
      <BaseSwitch.Thumb className="block h-3.5 w-3.5 translate-x-0.5 rounded-full bg-text transition-transform duration-[var(--flint-duration-fast)] data-[checked]:translate-x-[18px] data-[checked]:bg-accent-fg" />
    </BaseSwitch.Root>
  );
}
