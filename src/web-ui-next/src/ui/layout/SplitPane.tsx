import type { ReactNode } from 'react';
import { ControlScope } from '../feedback/OverflowHint';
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
    <ControlScope><div data-slot="split-pane" className={cn('flex h-full min-h-0 min-w-0 flex-1 overflow-hidden', className)}>
      <section data-slot="split-primary" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
        {primary}
      </section>
      {secondaryVisible && secondary ? (
        <section data-slot="split-secondary"
          style={{ width: secondaryWidth }}
          className="flex h-full min-w-0 max-w-[calc(100%-min(12rem,50%))] [overflow-wrap:anywhere] shrink-0 flex-col overflow-hidden bg-surface border-l-[length:var(--flint-hairline)] border-border"
        >
          {secondary}
        </section>
      ) : null}
    </div></ControlScope>
  );
}
