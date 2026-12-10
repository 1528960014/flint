import { surfaceRender } from './DialogSurface.motion';
import { Popover as Base } from '@base-ui/react/popover';
import { forwardRef, type ComponentPropsWithRef, type ReactNode } from 'react';
import { cn } from './cn';
import { partClass, popup } from './styles';

export const Popover = Base.Root;
export type PopoverProps<Payload = unknown> = Base.Root.Props<Payload>;

export type PopoverTriggerProps<Payload = unknown> = ComponentPropsWithRef<typeof Base.Trigger<Payload>>;
export function PopoverTrigger<Payload = unknown>({ className, ...props }: PopoverTriggerProps<Payload>) {
  return <Base.Trigger<Payload> data-slot="popover-trigger" className={partClass('flint-focus', className)} {...props} />;
}

export type PopoverCloseProps = ComponentPropsWithRef<typeof Base.Close>;
export const PopoverClose: typeof Base.Close = forwardRef<HTMLButtonElement, PopoverCloseProps>(function PopoverClose({ className, ...props }, ref) {
  return <Base.Close data-slot="popover-close" ref={ref} className={partClass('flint-focus', className)} {...props} />;
});

export interface PopoverContentProps extends ComponentPropsWithRef<typeof Base.Popup> {
  children: ReactNode;
  className?: string;
  sideOffset?: number;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom' | 'left' | 'right';
}

export function PopoverContent({ className, sideOffset = 6, align = 'center', side = 'bottom', render, ...props }: PopoverContentProps) {
  return (
    <Base.Portal>
      <Base.Positioner data-slot="popover-positioner" sideOffset={sideOffset} align={align} side={side} className="z-50">
        <Base.Popup render={surfaceRender('menu', render)} data-slot="popover-content" className={partClass(cn(popup, 'animate-none p-3'), className)} {...props} />
      </Base.Positioner>
    </Base.Portal>
  );
}
