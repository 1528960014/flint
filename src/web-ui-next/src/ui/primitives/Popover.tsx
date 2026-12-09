import { Popover as BasePopover } from '@base-ui/react/popover';
import type { ReactNode } from 'react';
import { cn } from './cn';

export const Popover = BasePopover.Root;
export const PopoverTrigger = BasePopover.Trigger;
export const PopoverClose = BasePopover.Close;

export interface PopoverContentProps {
  children: ReactNode;
  className?: string;
  sideOffset?: number;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom' | 'left' | 'right';
}

export function PopoverContent({
  children,
  className,
  sideOffset = 6,
  align = 'center',
  side = 'bottom',
}: PopoverContentProps) {
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner sideOffset={sideOffset} align={align} side={side} className="z-50">
        <BasePopover.Popup
          className={cn(
            'rounded-xl bg-surface-elevated text-text border-[length:var(--flint-hairline)] border-border shadow-xl p-3 outline-none animate-[flint-popover-enter_var(--flint-duration-fast)_var(--flint-ease-snappy)]',
            className,
          )}
        >
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
}
