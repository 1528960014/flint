import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import { cloneElement, Fragment, isValidElement, useId, useLayoutEffect, useState,
  type ComponentProps, type ReactNode } from 'react';
import { surfaceRender } from './DialogSurface.motion';
import { Button } from './Button';
import { cn } from './cn';
import { Input } from './Input';

export const TooltipProvider = BaseTooltip.Provider;
export type TooltipProviderProps = ComponentProps<typeof TooltipProvider>;

export interface TooltipProps {
  content: ReactNode;
  children: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  sideOffset?: number;
  className?: string;
}

export function Tooltip({ content, children, side = 'top', sideOffset = 6, className }: TooltipProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [leaf, setLeaf] = useState<HTMLElement | null>(null);
  const element = isValidElement<{ disabled?: boolean; 'aria-describedby'?: string }>(children) && children.type !== Fragment
    ? children : null;
  const describedBy = [element?.props['aria-describedby'], open ? id : null].filter(Boolean).join(' ') || undefined;
  // Legacy children can be fragments or components that don't forward props/ref.
  // Keep their hover anchor, but describe the actual focused leaf, not a new tab stop.
  useLayoutEffect(() => {
    if (!open || !leaf) return;
    const previous = leaf.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? [];
    if (previous.includes(id)) return;
    leaf.setAttribute('aria-describedby', [...previous, id].join(' '));
    return () => {
      const rest = leaf.getAttribute('aria-describedby')?.split(/\s+/).filter(part => part && part !== id);
      if (rest?.length) leaf.setAttribute('aria-describedby', rest.join(' '));
      else leaf.removeAttribute('aria-describedby');
    };
  }, [leaf, open, id]);
  const direct = element && !element.props.disabled &&
    (typeof element.type === 'string' || element.type === Button || element.type === Input);

  return (
    <BaseTooltip.Root open={open} onOpenChange={setOpen}>
      <BaseTooltip.Trigger data-slot="tooltip-trigger"
        onFocusCapture={event => setLeaf(event.target !== event.currentTarget ? event.target : null)}
        onBlurCapture={() => setLeaf(null)}
        render={direct ? cloneElement(element, { 'aria-describedby': describedBy }) : (
          <span className="inline-flex">
            {element?.props.disabled ? cloneElement(element, { 'aria-describedby': describedBy }) : children}
          </span>
        )} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner data-slot="tooltip-positioner" side={side} sideOffset={sideOffset} className="z-50">
          <BaseTooltip.Popup render={surfaceRender('tooltip')} data-slot="tooltip-content" role="tooltip" id={id} className={cn(
            'max-w-[var(--available-width)] rounded-md border-[length:var(--flint-hairline)] border-border bg-surface-elevated px-2 py-1 text-xs text-text shadow-popup',
            className,
          )}>{content}</BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
