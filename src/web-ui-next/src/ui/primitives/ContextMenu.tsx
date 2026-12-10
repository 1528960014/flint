import { surfaceRender } from './DialogSurface.motion';
import { ContextMenu as Base } from '@base-ui/react/context-menu';
import { createContext, useContext, useRef, type ComponentPropsWithRef, type RefObject } from 'react';
import { composing } from './keyboard';
import { divider, menuPopup, menuRow, partClass } from './styles';

const Owner = createContext<{ origin: RefObject<HTMLElement | null>; disabled: boolean } | null>(null);
export type ContextMenuProps = Omit<Base.Root.Props, 'onOpenChange'> & { onOpenChange?: (open: boolean) => void };
export function ContextMenu({ disabled = false, onOpenChange, ...props }: ContextMenuProps) {
  const origin = useRef<HTMLElement>(null);
  return <Owner.Provider value={{ origin, disabled }}><Base.Root disabled={disabled} onOpenChange={open => onOpenChange?.(open)} {...props} /></Owner.Provider>;
}
function inEditor(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable ||
    !!target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]'));
}

export type ContextMenuTriggerProps = ComponentPropsWithRef<typeof Base.Trigger>;
export function ContextMenuTrigger({ onKeyDown, onContextMenu, onTouchStart, className, ...props }: ContextMenuTriggerProps) {
  const owner = useContext(Owner);
  return <Base.Trigger data-slot="context-menu-trigger" tabIndex={0} className={partClass('flint-focus', className)} {...props}
    onTouchStart={event => {
      onTouchStart?.(event);
      if (inEditor(event.target)) event.preventBaseUIHandler();
    }}
    onContextMenu={event => {
      onContextMenu?.(event);
      if (inEditor(event.target)) {
        // Leave the native editing menu intact, including Base's document listener.
        event.preventBaseUIHandler();
        event.stopPropagation();
      } else if (owner) owner.origin.current = event.currentTarget;
    }}
    onKeyDown={event => {
      onKeyDown?.(event);
      if (event.defaultPrevented || event.baseUIHandlerPrevented || owner?.disabled || composing(event.nativeEvent) || inEditor(event.target)) return;
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      const target = event.currentTarget;
      const rect = target.getBoundingClientRect();
      // Same anchoring/selection path as a secondary click, no global key listener.
      target.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, clientX: rect.left, clientY: rect.bottom,
      }));
    }} />;
}

export type ContextMenuContentProps = ComponentPropsWithRef<typeof Base.Popup>;
export function ContextMenuContent({ className, render, ...props }: ContextMenuContentProps) {
  const owner = useContext(Owner);
  return <Base.Portal>
    <Base.Positioner data-slot="context-menu-positioner" className="z-50">
      <Base.Popup render={surfaceRender('menu', render)} data-slot="context-menu-content" finalFocus={() => owner?.origin.current ?? true}
        className={partClass(menuPopup + ' animate-none', className)} {...props} />
    </Base.Positioner>
  </Base.Portal>;
}

export type ContextMenuItemProps = ComponentPropsWithRef<typeof Base.Item>;
export function ContextMenuItem({ className, ...props }: ContextMenuItemProps) {
  return <Base.Item data-slot="context-menu-item" className={partClass(menuRow, className)} {...props} />;
}

export type ContextMenuSeparatorProps = ComponentPropsWithRef<typeof Base.Separator>;
export function ContextMenuSeparator({ className, ...props }: ContextMenuSeparatorProps) {
  return <Base.Separator data-slot="context-menu-separator" className={partClass(divider, className)} {...props} />;
}
