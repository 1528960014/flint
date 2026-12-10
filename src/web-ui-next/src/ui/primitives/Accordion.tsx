import { Accordion as Base } from '@base-ui/react/accordion';
import { ChevronRight } from 'lucide-react';
import type { ComponentPropsWithRef } from 'react';
import { DisclosureBody, disclosureButton, disclosureIcon } from './DisclosureBody';
import { partClass } from './styles';

export type AccordionProps = Omit<ComponentPropsWithRef<typeof Base.Root<string>>, 'onValueChange'> & {
  onValueChange?: (value: string[]) => void;
};
export function Accordion({ className, orientation = 'vertical', loopFocus = true, onKeyDown, onValueChange, ...props }: AccordionProps) {
  return <Base.Root<string> data-slot="accordion" orientation={orientation} className={partClass('divide-y divide-border', className)}
    onValueChange={value => onValueChange?.(value)} {...props}
    onKeyDown={event => {
      onKeyDown?.(event);
      // Base 1.9 uses independent disclosure buttons; preserve Tab stops and
      // scope optional APG header navigation to this (possibly nested) root.
      const root = event.currentTarget;
      const target = event.target;
      if (event.defaultPrevented || event.baseUIHandlerPrevented || !(target instanceof HTMLElement) ||
        !target.matches('[data-slot="accordion-trigger"]') || target.closest('[data-slot="accordion"]') !== root) return;
      const vertical = orientation === 'vertical';
      const rtl = !vertical && getComputedStyle(root).direction === 'rtl';
      const next = vertical ? 'ArrowDown' : rtl ? 'ArrowLeft' : 'ArrowRight';
      const prev = vertical ? 'ArrowUp' : rtl ? 'ArrowRight' : 'ArrowLeft';
      if (![prev, next, 'Home', 'End'].includes(event.key)) return;
      const buttons = Array.from(root.querySelectorAll<HTMLElement>('[data-slot="accordion-trigger"]:not([data-disabled])'))
        .filter(button => button.closest('[data-slot="accordion"]') === root);
      if (!buttons.length) return;
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : buttons.indexOf(target) + (event.key === next ? 1 : -1);
      event.preventDefault();
      buttons[loopFocus ? (index + buttons.length) % buttons.length : Math.min(buttons.length - 1, Math.max(0, index))]?.focus();
    }} />;
}

export type AccordionItemProps = Omit<ComponentPropsWithRef<typeof Base.Item>, 'value'> & { value: string };
export function AccordionItem(props: AccordionItemProps) {
  return <Base.Item data-slot="accordion-item" {...props} />;
}

export type AccordionHeaderProps = ComponentPropsWithRef<typeof Base.Header>;
export function AccordionHeader({ className, ...props }: AccordionHeaderProps) {
  return <Base.Header data-slot="accordion-header" className={partClass('text-sm', className)} {...props} />;
}

export type AccordionTriggerProps = ComponentPropsWithRef<typeof Base.Trigger>;
export function AccordionTrigger({ className, children, ...props }: AccordionTriggerProps) {
  return <Base.Trigger data-slot="accordion-trigger" className={partClass(disclosureButton, className)} {...props}>
    <ChevronRight aria-hidden className={disclosureIcon} />{children}
  </Base.Trigger>;
}

export type AccordionPanelProps = Omit<ComponentPropsWithRef<typeof Base.Panel>, 'render'>;
export function AccordionPanel({ className, ...props }: AccordionPanelProps) {
  return <Base.Panel data-slot="accordion-panel" className={partClass('flint-disclosure-panel', className)} {...props}
    render={(domProps, state) => <DisclosureBody {...domProps} open={state.open} />} />;
}
