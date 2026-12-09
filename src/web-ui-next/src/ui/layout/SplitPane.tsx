import type { ReactNode } from 'react';
import { cn } from '../primitives/cn';

export interface SplitPaneProps {
  primary: ReactNode;
  secondary?: ReactNode;
  secondaryVisible?: boolean;
  secondaryWidth?: number;
  className?: string;
}

export function SplitPane({
  primary,
  secondary,
  secondaryVisible = false,
  secondaryWidth = 420,
  className,
}: SplitPaneProps) {
  return (
    <div className={cn('flex h-full min-h-0 min-w-0 flex-1 overflow-hidden', className)}>
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
        {primary}
      </section>
      {secondaryVisible && secondary ? (
        <section
          style={{ width: secondaryWidth }}
          className="flex h-full shrink-0 flex-col overflow-hidden bg-surface border-l-[length:var(--flint-hairline)] border-border"
        >
          {secondary}
        </section>
      ) : null}
    </div>
  );
}
