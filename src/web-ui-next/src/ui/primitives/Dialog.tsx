import { Dialog as Base } from '@base-ui/react/dialog';
import { forwardRef, useContext, useRef, type ComponentPropsWithRef, type ReactNode } from 'react';
import { composing } from './keyboard';
import { DialogSurface, type SurfaceProps } from './DialogSurface';
import { DialogActions, DialogPresentation, OverlayPresentation } from './DialogSurface.scope';
import { partClass } from './styles';

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Optional close guard (e.g. an unsaved draft). */
  canClose?: () => boolean;
  children: ReactNode;
}

export function Dialog({ canClose, onOpenChange, children, ...props }: DialogProps) {
  const presentation = useContext(OverlayPresentation);
  const actions = useRef<Base.Root.Actions>(null);
  return <Base.Root actionsRef={actions} {...props} onOpenChange={(open, details) => {
    if (!open && (composing(details.event) || (canClose && !canClose()))) {
      details.cancel();
      return;
    }
    onOpenChange?.(open);
  }}><OverlayPresentation.Provider value={null}><DialogPresentation.Provider value={presentation}>
    <DialogActions.Provider value={actions}>{children}</DialogActions.Provider>
  </DialogPresentation.Provider></OverlayPresentation.Provider></Base.Root>;
}

export type DialogTriggerProps<Payload = unknown> = ComponentPropsWithRef<typeof Base.Trigger<Payload>>;
export function DialogTrigger<Payload = unknown>({ className, ...props }: DialogTriggerProps<Payload>) {
  return <Base.Trigger<Payload> data-slot="dialog-trigger" className={partClass('flint-focus', className)} {...props} />;
}

export type DialogCloseProps = ComponentPropsWithRef<typeof Base.Close>;
export const DialogClose: typeof Base.Close = forwardRef<HTMLButtonElement, DialogCloseProps>(function DialogClose({ className, ...props }, ref) {
  return <Base.Close data-slot="dialog-close" ref={ref} className={partClass('flint-focus', className)} {...props} />;
});

export interface DialogContentProps extends SurfaceProps { children: ReactNode; className?: string }
export function DialogContent(props: DialogContentProps) {
  return <DialogSurface kind="dialog" {...props} />;
}

export type DialogTitleProps = ComponentPropsWithRef<typeof Base.Title>;
export function DialogTitle({ className, ...props }: DialogTitleProps) {
  return <Base.Title data-slot="dialog-title" className={partClass('text-base font-semibold leading-tight text-text', className)} {...props} />;
}

export type DialogDescriptionProps = ComponentPropsWithRef<typeof Base.Description>;
export function DialogDescription({ className, ...props }: DialogDescriptionProps) {
  return <Base.Description data-slot="dialog-description" className={partClass('text-sm text-text-muted', className)} {...props} />;
}
