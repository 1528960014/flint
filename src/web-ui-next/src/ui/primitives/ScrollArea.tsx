import { ScrollArea as BaseScrollArea } from '@base-ui/react/scroll-area';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cn } from './cn';
import { partClass } from './styles';

export interface ScrollAreaProps extends ComponentPropsWithRef<typeof BaseScrollArea.Root> {
  children: ReactNode;
  className?: string;
  viewportClassName?: string;
  viewportProps?: ComponentPropsWithRef<typeof BaseScrollArea.Viewport>;
}

export function ScrollArea({
  children,
  className,
  viewportClassName,
  viewportProps,
  ...props
}: ScrollAreaProps) {
  return (
    <BaseScrollArea.Root data-slot="scroll-area" className={cn('group/scroll relative min-h-0 min-w-0 max-w-full overflow-hidden', className)} {...props}>
      <BaseScrollArea.Viewport {...viewportProps} data-slot="scroll-area-viewport"
        className={partClass(cn('flint-focus-inset h-full w-full scroll-p-1 overscroll-contain [&_.flint-focus:focus-visible]:outline-offset-[-2px]', viewportClassName), viewportProps?.className)}>
        {children}
      </BaseScrollArea.Viewport>
      <BaseScrollArea.Scrollbar
        data-slot="scroll-area-scrollbar"
        orientation="vertical"
        className="flex w-2 select-none touch-none p-0.5 transition-opacity opacity-0 group-hover/scroll:opacity-100 group-focus-within/scroll:opacity-100 data-[scrolling]:opacity-100"
      >
        <BaseScrollArea.Thumb data-slot="scroll-area-thumb" className="w-full rounded-full bg-control-mark hover:bg-text" />
      </BaseScrollArea.Scrollbar>
    </BaseScrollArea.Root>
  );
}
