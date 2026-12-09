import type { ReactNode } from 'react';
import { cn } from '../primitives/cn';

export interface SidebarFrameProps {
  header?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  collapsed?: boolean;
  className?: string;
}

export function SidebarFrame({
  header,
  children,
  footer,
  width = 252,
  collapsed = false,
  className,
}: SidebarFrameProps) {
  if (collapsed) {
    return null;
  }

  return (
    <aside
      style={{ width }}
      className={cn(
        'flex h-full shrink-0 flex-col bg-sidebar text-text border-r-[length:var(--flint-hairline)] border-border select-none',
        className,
      )}
    >
      {header ? <div className="shrink-0">{header}</div> : null}
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      {footer ? (
        <div className="shrink-0 border-t-[length:var(--flint-hairline)] border-border">
          {footer}
        </div>
      ) : null}
    </aside>
  );
}
