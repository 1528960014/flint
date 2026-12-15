import { Tabs as Base } from '@base-ui/react/tabs';
import { Children, forwardRef, isValidElement, useId, useMemo, type ComponentPropsWithRef } from 'react';
import { SlidingPill, type SlidingPillProps } from '../motion/SlidingPill';
import { MotionProvider } from '../motion/MotionProvider';
import { SelectionScope, useSelectionRender } from './Tabs.pill';
import { partClass } from './styles';

export type TabsProps = ComponentPropsWithRef<typeof Base.Root>;
export const Tabs: typeof Base.Root = forwardRef<HTMLDivElement, TabsProps>(function Tabs({ className, ...props }, ref) {
  return <Base.Root data-slot="tabs" ref={ref} className={partClass('', className)} {...props} />;
});

export type TabsListProps = ComponentPropsWithRef<typeof Base.List>;
export function TabsList({ className, children, ...props }: TabsListProps) {
  const id = useId();
  // Honour the original explicit <SlidingPill .../> slot, without painting
  // a second indicator or scaling the labels during projection.
  const parts = Children.toArray(children);
  const indicator = parts.find(child => isValidElement(child) && child.type === SlidingPill);
  const legacy = isValidElement<SlidingPillProps>(indicator) ? indicator.props : undefined;
  const pillClassName = legacy?.className;
  const pillStyle = legacy?.style;
  const external = !!legacy?.targetRef;
  const scope = useMemo(() => {
    if (external) return null;
    if (!legacy) return { id, pill: undefined };
    const pill = { ...legacy };
    delete pill.activeKey;
    delete pill.targetRef;
    return { id, pill };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stabilize pill by visual identity across parent renders
  }, [external, id, !!legacy, pillClassName, pillStyle]);
  return (
    <MotionProvider features="max"><SelectionScope.Provider value={scope}>
      <Base.List data-slot="tabs-list" className={partClass(
        'relative isolate inline-flex items-center gap-0.5 rounded-xl bg-field p-1 data-[orientation=vertical]:flex-col', className,
      )} {...props}>
        {indicator && !external ? parts.filter(child => child !== indicator) : children}
      </Base.List>
    </SelectionScope.Provider></MotionProvider>
  );
}

export type TabsTriggerProps = ComponentPropsWithRef<typeof Base.Tab>;
export function TabsTrigger({ className, render, ...props }: TabsTriggerProps) {
  return <Base.Tab render={useSelectionRender<Base.Tab.State>(state => state.active, render)} data-slot="tabs-trigger" className={partClass('flint-focus relative isolate rounded-md px-2.5 py-1 text-xs font-medium text-text-muted transition-colors select-none cursor-pointer hover:bg-hover-wash hover:text-text data-[disabled]:pointer-events-none data-[disabled]:text-text-muted data-[active]:bg-transparent data-[active]:font-semibold data-[active]:text-text', className)} {...props} />;
}

export type TabsPanelProps = ComponentPropsWithRef<typeof Base.Panel>;
export function TabsPanel({ className, ...props }: TabsPanelProps) {
  return <Base.Panel data-slot="tabs-panel" className={partClass('flint-focus-inset', className)} {...props} />;
}
