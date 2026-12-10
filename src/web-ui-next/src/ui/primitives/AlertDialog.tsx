import { AlertDialog as Base } from '@base-ui/react/alert-dialog';
import { createContext, useContext, useLayoutEffect, useRef, useState,
  type ComponentPropsWithRef, type ReactNode, type RefObject } from 'react';
import { Button, type ButtonProps } from './Button';
import { composing } from './keyboard';
import { DialogActions } from './DialogSurface.scope';
import { DialogSurface, type SurfaceProps } from './DialogSurface';
import { partClass } from './styles';
import { useJoinedRef } from './useJoinedRef';

type Confirmation = () => Promise<void> | void;
interface AlertState {
  busy: boolean;
  error: ReactNode;
  cancelRef: RefObject<HTMLButtonElement | null>;
  confirm: (action: Confirmation, closeOnSuccess: boolean) => Promise<void>;
}
const AlertContext = createContext<AlertState | null>(null);
function useAlert() {
  const context = useContext(AlertContext);
  if (!context) throw new Error('AlertDialog parts require an AlertDialog.');
  return context;
}

export interface AlertDialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  busy?: boolean;
  formatError?: (error: unknown) => ReactNode;
  children?: ReactNode;
}
export function AlertDialog({ open, defaultOpen, busy = false, formatError, onOpenChange, children }: AlertDialogProps) {
  const actions = useRef<Base.Root.Actions>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const flight = useRef<symbol | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ReactNode>(null);
  useLayoutEffect(() => {
    // A controlled owner can retire the whole confirmation while a promise is
    // pending. Its eventual resolution must not close a newer dialog.
    if (open === false) { setPending(false); setError(null); }
    return () => { flight.current = null; };
  }, [open]);

  async function confirm(action: Confirmation, closeOnSuccess: boolean) {
    if (busy || flight.current) return;
    const ticket = Symbol();
    flight.current = ticket;
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      if (flight.current === ticket) {
        flight.current = null;
        setPending(false);
        setError(formatError ? formatError(cause) : cause instanceof Error ? cause.message : String(cause));
      }
      return;
    }
    if (flight.current !== ticket) return;
    flight.current = null;
    setPending(false);
    if (closeOnSuccess) actions.current?.close();
  }

  return <AlertContext.Provider value={{ busy: busy || pending, cancelRef, confirm, error }}>
    <Base.Root actionsRef={actions} open={open} defaultOpen={defaultOpen} onOpenChange={(next, details) => {
      if (!next && (busy || flight.current || composing(details.event))) { details.cancel(); return; }
      setError(null);
      onOpenChange?.(next);
    }}><DialogActions.Provider value={actions}>{children}</DialogActions.Provider></Base.Root>
  </AlertContext.Provider>;
}

export type AlertDialogTriggerProps<Payload = unknown> = ComponentPropsWithRef<typeof Base.Trigger<Payload>>;
export function AlertDialogTrigger<Payload = unknown>({ className, ...props }: AlertDialogTriggerProps<Payload>) {
  return <Base.Trigger<Payload> data-slot="alert-dialog-trigger" className={partClass('flint-focus', className)} {...props} />;
}

export type AlertDialogContentProps = SurfaceProps;
export function AlertDialogContent({ children, ref, ...props }: AlertDialogContentProps) {
  const { busy, cancelRef, error } = useAlert();
  const popup = useRef<HTMLDivElement>(null);
  const joinedRef = useJoinedRef(popup, ref);
  return <DialogSurface kind="alert-dialog" aria-busy={busy || undefined} ref={joinedRef}
    initialFocus={() => cancelRef.current && !cancelRef.current.disabled ? cancelRef.current : popup.current} {...props}>
    {children}{error != null && <p data-slot="alert-dialog-error" role="alert" className="text-sm text-danger">{error}</p>}
  </DialogSurface>;
}

export type AlertDialogTitleProps = ComponentPropsWithRef<typeof Base.Title>;
export function AlertDialogTitle({ className, ...props }: AlertDialogTitleProps) {
  return <Base.Title data-slot="alert-dialog-title" className={partClass('text-base font-semibold text-text', className)} {...props} />;
}

export type AlertDialogDescriptionProps = ComponentPropsWithRef<typeof Base.Description>;
export function AlertDialogDescription({ className, ...props }: AlertDialogDescriptionProps) {
  return <Base.Description data-slot="alert-dialog-description" className={partClass('text-sm text-text-muted', className)} {...props} />;
}

export type AlertDialogCancelProps = ComponentPropsWithRef<typeof Base.Close>;
export function AlertDialogCancel({ ref, disabled, render = <Button />, ...props }: AlertDialogCancelProps) {
  const { busy, cancelRef } = useAlert();
  const joinedRef = useJoinedRef<HTMLButtonElement>(cancelRef, ref);
  return <Base.Close data-slot="alert-dialog-cancel" ref={joinedRef} disabled={busy || disabled} render={render} {...props} />;
}

export type AlertDialogActionProps = ButtonProps & { onConfirm: Confirmation; /** Use false when a domain receipt owns closure. */ closeOnSuccess?: boolean };
export function AlertDialogAction({ onConfirm, closeOnSuccess = true, onClick, onKeyDown, disabled, ...props }: AlertDialogActionProps) {
  const { busy, confirm } = useAlert();
  return <Button data-slot="alert-dialog-action" variant="danger" disabled={busy || disabled} {...props} onKeyDown={event => {
    onKeyDown?.(event);
    if (composing(event.nativeEvent) && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  }} onClick={event => {
    onClick?.(event);
    if (!event.defaultPrevented) void confirm(onConfirm, closeOnSuccess);
  }} />;
}
