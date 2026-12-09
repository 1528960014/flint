import { Menu as BaseMenu } from '@base-ui/react/menu';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { cn } from './cn';

export const Menu = BaseMenu.Root;
export const MenuTrigger = BaseMenu.Trigger;

export interface MenuContentProps {
  children: ReactNode;
  className?: string;
  sideOffset?: number;
  align?: 'start' | 'center' | 'end';
}

export function MenuContent({
  children,
  className,
  sideOffset = 4,
  align = 'start',
}: MenuContentProps) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner sideOffset={sideOffset} align={align} className="z-50">
        <BaseMenu.Popup
          className={cn(
            'min-w-[168px] rounded-xl bg-surface-elevated text-text border-[length:var(--flint-hairline)] border-border shadow-xl p-1 outline-none animate-[flint-popover-enter_var(--flint-duration-fast)_var(--flint-ease-snappy)]',
            className,
          )}
        >
          {children}
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

export function MenuItem({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof BaseMenu.Item>) {
  return (
    <BaseMenu.Item
      className={cn(
        'flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-text select-none outline-none cursor-pointer data-[highlighted]:bg-surface data-[disabled]:opacity-40 data-[disabled]:pointer-events-none',
        className,
      )}
      {...props}
    />
  );
}

export function MenuSeparator({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof BaseMenu.Separator>) {
  return <BaseMenu.Separator className={cn('my-1 h-px bg-border', className)} {...props} />;
}
