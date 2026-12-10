import { Collapsible as Base } from '@base-ui/react/collapsible';
import { ChevronRight } from 'lucide-react';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { DisclosureBody, disclosureButton, disclosureIcon } from './DisclosureBody';
import { partClass } from './styles';

export type CollapsibleProps = Omit<ComponentPropsWithRef<typeof Base.Root>, 'onOpenChange'> & {
  onOpenChange?: (open: boolean) => void;
};
export function Collapsible({ onOpenChange, ...props }: CollapsibleProps) {
  return <Base.Root data-slot="collapsible" onOpenChange={open => onOpenChange?.(open)} {...props} />;
}

export type CollapsibleTriggerProps = ComponentPropsWithRef<typeof Base.Trigger> & { indicator?: ReactNode };
export function CollapsibleTrigger({ className, children, indicator = <ChevronRight aria-hidden className={disclosureIcon} />, ...props }: CollapsibleTriggerProps) {
  return <Base.Trigger data-slot="collapsible-trigger" className={partClass(disclosureButton, className)} {...props}>
    {indicator}{children}
  </Base.Trigger>;
}

export type CollapsiblePanelProps = Omit<ComponentPropsWithRef<typeof Base.Panel>, 'render'>;
export function CollapsiblePanel({ className, ...props }: CollapsiblePanelProps) {
  return <Base.Panel data-slot="collapsible-panel" className={partClass('flint-disclosure-panel', className)} {...props}
    render={(domProps, state) => <DisclosureBody {...domProps} open={state.open} />} />;
}
