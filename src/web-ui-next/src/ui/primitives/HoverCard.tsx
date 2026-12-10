import { surfaceRender } from './DialogSurface.motion';
import { PreviewCard as Base } from '@base-ui/react/preview-card';
import type { ComponentPropsWithRef } from 'react';
import { cn } from './cn';
import { partClass, popup } from './styles';

export type HoverCardProps<Payload = unknown> = Omit<Base.Root.Props<Payload>, 'onOpenChange'> & {
  onOpenChange?: (open: boolean) => void;
};
export function HoverCard<Payload = unknown>({ onOpenChange, ...props }: HoverCardProps<Payload>) {
  return <Base.Root<Payload> {...props} onOpenChange={open => onOpenChange?.(open)} />;
}

export type HoverCardTriggerProps<Payload = unknown> = ComponentPropsWithRef<typeof Base.Trigger<Payload>>;
export function HoverCardTrigger<Payload = unknown>({ className, ...props }: HoverCardTriggerProps<Payload>) {
  return <Base.Trigger<Payload> data-slot="hover-card-trigger" delay={600} closeDelay={300} className={partClass('flint-focus', className)} {...props} />;
}

export type HoverCardContentProps = ComponentPropsWithRef<typeof Base.Popup> &
  Pick<Base.Positioner.Props, 'side' | 'align' | 'sideOffset'>;
export function HoverCardContent({ side = 'bottom', align = 'start', sideOffset = 6, className, render, ...props }: HoverCardContentProps) {
  return <Base.Portal>
    <Base.Positioner data-slot="hover-card-positioner" side={side} align={align} sideOffset={sideOffset} className="z-50">
      <Base.Popup render={surfaceRender('menu', render)} data-slot="hover-card-content" className={partClass(cn(popup, 'animate-none w-72 p-3 text-sm'), className)} {...props} />
    </Base.Positioner>
  </Base.Portal>;
}
