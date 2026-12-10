import { surfaceRender } from './DialogSurface.motion';
import { Menu as Base } from '@base-ui/react/menu';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { divider, menuPopup, menuRow, partClass } from './styles';

export const Menu = Base.Root;
export type MenuProps<Payload = unknown> = Base.Root.Props<Payload>;

export type MenuTriggerProps<Payload = unknown> = ComponentPropsWithRef<typeof Base.Trigger<Payload>>;
export function MenuTrigger<Payload = unknown>({ className, ...props }: MenuTriggerProps<Payload>) {
  return <Base.Trigger<Payload> data-slot="menu-trigger" className={partClass('flint-focus', className)} {...props} />;
}

export interface MenuContentProps extends ComponentPropsWithRef<typeof Base.Popup> {
  children: ReactNode;
  className?: string;
  sideOffset?: number;
  align?: 'start' | 'center' | 'end';
}

export function MenuContent({ className, sideOffset = 4, align = 'start', render, ...props }: MenuContentProps) {
  return (
    <Base.Portal>
      <Base.Positioner data-slot="menu-positioner" sideOffset={sideOffset} align={align} className="z-50">
        <Base.Popup render={surfaceRender('menu', render)} data-slot="menu-content" className={partClass(menuPopup + ' animate-none', className)} {...props} />
      </Base.Positioner>
    </Base.Portal>
  );
}

export type MenuItemProps = ComponentPropsWithRef<typeof Base.Item>;
export function MenuItem({ className, ...props }: MenuItemProps) {
  return <Base.Item data-slot="menu-item" className={partClass(menuRow, className)} {...props} />;
}

export type MenuSeparatorProps = ComponentPropsWithRef<typeof Base.Separator>;
export function MenuSeparator({ className, ...props }: MenuSeparatorProps) {
  return <Base.Separator data-slot="menu-separator" className={partClass(divider, className)} {...props} />;
}
