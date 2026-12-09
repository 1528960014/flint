import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { cn } from './cn';

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Optional close guard (e.g. unsaved settings draft prompt or IME composition). */
  canClose?: () => boolean;
  children: ReactNode;
}

export function Dialog({
  open,
  defaultOpen,
  onOpenChange,
  canClose,
  children,
}: DialogProps) {
  const handleOpenChange: ComponentPropsWithoutRef<typeof BaseDialog.Root>['onOpenChange'] = (
    nextOpen,
    eventDetails,
  ) => {
    if (!nextOpen) {
      const nativeEvent = eventDetails.event as KeyboardEvent | undefined;
      if (nativeEvent && 'isComposing' in nativeEvent && nativeEvent.isComposing) {
        eventDetails.cancel();
        return;
      }
      if (canClose && !canClose()) {
        eventDetails.cancel();
        return;
      }
    }
    onOpenChange?.(nextOpen);
  };

  return (
    <BaseDialog.Root open={open} defaultOpen={defaultOpen} onOpenChange={handleOpenChange}>
      {children}
    </BaseDialog.Root>
  );
}

export const DialogTrigger = BaseDialog.Trigger;
export const DialogClose = BaseDialog.Close;

export interface DialogContentProps {
  children: ReactNode;
  className?: string;
  backdropClassName?: string;
}

export function DialogContent({
  children,
  className,
  backdropClassName,
}: DialogContentProps) {
  return (
    <BaseDialog.Portal>
      <BaseDialog.Backdrop
        className={cn(
          'fixed inset-0 z-50 bg-[var(--flint-scrim)] backdrop-blur-[2px] animate-[flint-fade-in_var(--flint-duration-normal)_var(--flint-ease-standard)]',
          backdropClassName,
        )}
      />
      <BaseDialog.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <BaseDialog.Popup
          className={cn(
            'relative max-h-[calc(100vh-64px)] w-full max-w-lg rounded-2xl bg-surface-elevated text-text border-[length:var(--flint-hairline)] border-border shadow-2xl outline-none animate-[flint-modal-enter_var(--flint-duration-modal)_var(--flint-ease-standard)]',
            className,
          )}
        >
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Viewport>
    </BaseDialog.Portal>
  );
}

export function DialogTitle({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof BaseDialog.Title>) {
  return (
    <BaseDialog.Title
      className={cn('text-base font-semibold text-text leading-tight', className)}
      {...props}
    />
  );
}

export function DialogDescription({
  className,
  ...props
}: ComponentPropsWithoutRef<typeof BaseDialog.Description>) {
  return (
    <BaseDialog.Description
      className={cn('text-sm text-text-muted', className)}
      {...props}
    />
  );
}
