import type { ReactNode } from 'react';
import { ControlScope } from '../feedback/OverflowHint';
import { cn } from '../primitives/cn';
import { Dialog, DialogContent } from '../primitives/Dialog';

export interface ModalShellProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canClose?: () => boolean;
  sidebar?: ReactNode;
  sidebarLabel?: string;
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
  sidebarLabel,
  children,
  className,
}: ModalShellProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} canClose={canClose}>
      <DialogContent
        className={cn(
          'flex h-[calc(100vh-96px)] w-[min(1060px,calc(100vw-64px))] max-w-none max-h-none overflow-hidden rounded-[16px] border-[length:var(--flint-hairline)] border-border bg-surface-elevated p-0 shadow-modal max-[580px]:h-[calc(100dvh-32px)] max-[580px]:w-full max-[580px]:flex-col',
          className,
        )}
      >
        <ControlScope>
          {sidebar ? (
            <nav data-slot="modal-shell-nav" aria-label={sidebarLabel} className="flex min-w-0 [contain:layout_style] [overflow-wrap:anywhere] w-[236px] shrink-0 flex-col bg-sidebar border-r-[length:var(--flint-hairline)] border-border p-3 overflow-y-auto max-[900px]:w-[200px] max-[760px]:w-[180px] max-[580px]:max-h-[38%] max-[580px]:w-full max-[580px]:border-r-0 max-[580px]:border-b-[length:var(--flint-hairline)] max-[580px]:p-2">
              {sidebar}
            </nav>
          ) : null}
          <div data-slot="modal-shell-body" className="[contain:layout_style] [overflow-wrap:anywhere] min-h-0 min-w-0 flex-1 overflow-y-auto p-6 max-[900px]:p-5 max-[580px]:p-4">{children}</div>
        </ControlScope>
      </DialogContent>
    </Dialog>
  );
}
