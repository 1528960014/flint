import { Dialog as Base } from '@base-ui/react/dialog';
import type { ComponentPropsWithRef } from 'react';
import { Dialog, type DialogProps } from './Dialog';
import { DialogSurface, type SurfaceProps } from './DialogSurface';
import { partClass } from './styles';

export const Sheet = Dialog;
export type SheetProps = DialogProps;

export type SheetTriggerProps<Payload = unknown> = ComponentPropsWithRef<typeof Base.Trigger<Payload>>;
export function SheetTrigger<Payload = unknown>({ className, ...props }: SheetTriggerProps<Payload>) {
  return <Base.Trigger<Payload> data-slot="sheet-trigger" className={partClass('flint-focus', className)} {...props} />;
}

export type SheetContentProps = SurfaceProps & { side?: 'start' | 'end' };
export function SheetContent(props: SheetContentProps) {
  return <DialogSurface kind="sheet" {...props} />;
}

export type SheetTitleProps = ComponentPropsWithRef<typeof Base.Title>;
export function SheetTitle({ className, ...props }: SheetTitleProps) {
  return <Base.Title data-slot="sheet-title" className={partClass('text-base font-semibold text-text', className)} {...props} />;
}

export type SheetDescriptionProps = ComponentPropsWithRef<typeof Base.Description>;
export function SheetDescription({ className, ...props }: SheetDescriptionProps) {
  return <Base.Description data-slot="sheet-description" className={partClass('text-sm text-text-muted', className)} {...props} />;
}

export type SheetCloseProps = ComponentPropsWithRef<typeof Base.Close>;
export function SheetClose({ className, ...props }: SheetCloseProps) {
  return <Base.Close data-slot="sheet-close" className={partClass('flint-focus', className)} {...props} />;
}
