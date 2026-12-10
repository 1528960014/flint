import { Switch as BaseSwitch } from '@base-ui/react/switch';
import type { ComponentPropsWithRef } from 'react';
import { useMarkSpring } from '../feedback/useMarkSpring';
import { cn } from './cn';
import { useJoinedRef } from './useJoinedRef';

export interface SwitchProps extends Omit<ComponentPropsWithRef<typeof BaseSwitch.Root>, 'className' | 'onCheckedChange'> {
  ariaLabel?: string;
  className?: string;
  onCheckedChange?: (checked: boolean) => void;
}

function ThumbMark({ checked, disabled, ref, style, ...props }: ComponentPropsWithRef<'span'> & Pick<BaseSwitch.Thumb.State, 'checked' | 'disabled'>) {
  const mark = useMarkSpring(checked ? 1 : 0, 'snappy', disabled);
  const attach = useJoinedRef(mark, ref);
  return <span {...props} aria-hidden ref={attach}
    style={{ ...style, transform: `translateX(calc(var(--switch-sign) * (2px + 16px * var(--flint-mark, ${checked ? 1 : 0}))))` }} />;
}

export function Switch({ onCheckedChange, disabled = false, ariaLabel, className, ...props }: SwitchProps) {
  return <BaseSwitch.Root data-slot="switch" disabled={disabled} aria-label={ariaLabel}
    onCheckedChange={next => onCheckedChange?.(next)}
    className={cn('flint-focus relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-[length:var(--flint-hairline)] border-control-edge bg-surface before:absolute before:-inset-y-1 before:inset-x-0 not-data-[disabled]:hover:border-control-hover not-data-[disabled]:active:border-accent data-[checked]:border-accent data-[checked]:bg-accent data-[disabled]:pointer-events-none data-[disabled]:opacity-45 aria-invalid:border-danger', className)}
    {...props}>
    <BaseSwitch.Thumb data-slot="switch-thumb" className="pointer-events-none block size-3.5 rounded-full bg-text [--switch-sign:1] rtl:[--switch-sign:-1] data-[checked]:bg-accent-fg"
      render={(attributes, state) => <ThumbMark {...attributes} checked={state.checked} disabled={state.disabled} />} />
  </BaseSwitch.Root>;
}
