import { ScrollArea as BaseScrollArea } from '@base-ui/react/scroll-area';
import type { ReactNode } from 'react';
import { cn } from './cn';

export interface ScrollAreaProps {
  children: ReactNode;
  className?: string;
  viewportClassName?: string;
}

export function ScrollArea({
  children,
  className,
  viewportClassName,
}: ScrollAreaProps) {
  return (
    <BaseScrollArea.Root className={cn('relative overflow-hidden', className)}>
      <BaseScrollArea.Viewport className={cn('h-full w-full overscroll-contain', viewportClassName)}>
        {children}
      </BaseScrollArea.Viewport>
      <BaseScrollArea.Scrollbar
        orientation="vertical"
        className="flex w-2 select-none touch-none p-0.5 transition-opacity opacity-0 hover:opacity-100 data-[scrolling]:opacity-100"
      >
        <BaseScrollArea.Thumb className="w-full rounded-full bg-border-strong/60 hover:bg-border-strong" />
      </BaseScrollArea.Scrollbar>
    </BaseScrollArea.Root>
  );
}
