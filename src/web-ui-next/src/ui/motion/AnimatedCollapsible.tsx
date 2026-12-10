import { CollapsiblePanel, type CollapsiblePanelProps } from '../primitives/Collapsible';

export type AnimatedCollapsibleProps = CollapsiblePanelProps;
/** Use in a Collapsible in place of its Panel (not around it). AccordionPanel
 * uses the same CSS recipe with its own measured height. */
export function AnimatedCollapsible(props: AnimatedCollapsibleProps) {
  return <CollapsiblePanel data-slot="animated-collapsible" {...props} />;
}
