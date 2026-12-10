import type { ReactNode } from 'react';
import { ControlScope } from '../feedback/OverflowHint';
import { cn } from '../primitives/cn';

export interface SidebarFrameProps {
  id?: string;
  header?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  collapsed?: boolean;
  className?: string;
}

export function SidebarFrame({
  id,
  header,
  children,
  footer,
  width = 252,
  collapsed = false,
  className,
}: SidebarFrameProps) {
  if (collapsed) {
    // Keep the disclosure target addressable, without hidden focus targets or open menu portals.
    return <aside data-slot="sidebar-frame" id={id} hidden />;
  }

  return (
    <ControlScope><aside data-slot="sidebar-frame"
      id={id}
      style={{ width }}
      className={cn(
        'flex h-full min-h-0 min-w-0 max-w-full shrink-0 [overflow-wrap:anywhere] flex-col overflow-y-auto bg-sidebar text-text border-r-[length:var(--flint-hairline)] border-border select-none',
        className,
      )}
    >
      {header ? <div data-slot="sidebar-header" className="shrink-0">{header}</div> : null}
      <div data-slot="sidebar-body" className="min-h-16 flex-1 overflow-y-auto">{children}</div>
      {footer ? (
        <div data-slot="sidebar-footer" className="shrink-0 border-t-[length:var(--flint-hairline)] border-border">
          {footer}
        </div>
      ) : null}
    </aside></ControlScope>
  );
}
