import type { ReactNode } from 'react';
import { cn } from '../primitives/cn';
import { Dialog, DialogContent } from '../primitives/Dialog';

export interface ModalShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canClose?: () => boolean;
  sidebar?: ReactNode;
  children: ReactNode;
  className?: string;
}

/**
 * Kettu-style centered floating modal shell (`min(1060px, calc(100%-64px))` x `calc(100%-96px)`),
 * preserving 72% scrim visibility of the underlying workspace and hairline framing.
 */
export function ModalShell({
  open,
  onOpenChange,
  canClose,
  sidebar,
  children,
  className,
}: ModalShellProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} canClose={canClose}>
      <DialogContent
        className={cn(
          'flex h-[calc(100vh-96px)] w-[min(1060px,calc(100vw-64px))] max-w-none max-h-none overflow-hidden rounded-[16px] bg-surface-elevated p-0 shadow-[0_24px_80px_rgba(0,0,0,0.48),inset_0_1px_0_color-mix(in_srgb,var(--flint-text)_8%,transparent)]',
          className,
        )}
      >
        {sidebar ? (
          <nav className="flex w-[236px] shrink-0 flex-col bg-sidebar border-r-[length:var(--flint-hairline)] border-border p-3 overflow-y-auto max-[760px]:w-[180px]">
            {sidebar}
          </nav>
        ) : null}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-6">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
