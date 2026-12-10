import { ToggleGroup as Group } from '@base-ui/react/toggle-group';
import { Toggle } from '@base-ui/react/toggle';
import { useId, type ComponentPropsWithRef } from 'react';
import { MotionProvider } from '../motion/MotionProvider';
import { SelectionScope, useSelectionRender } from './Tabs.pill';
import { partClass } from './styles';

export type ToggleGroupProps = Omit<ComponentPropsWithRef<typeof Group<string>>, 'onValueChange'> & {
  onValueChange?: (value: string[]) => void;
};
export function ToggleGroup({ className, onValueChange, ...props }: ToggleGroupProps) {
  const id = useId();
  return <MotionProvider features="max"><SelectionScope.Provider value={{ id, multiple: props.multiple }}><Group data-slot="toggle-group" className={partClass(
    'inline-flex items-center gap-0.5 rounded-lg bg-field p-0.5 data-[orientation=vertical]:flex-col', className,
  )} onValueChange={value => onValueChange?.(value)} {...props} /></SelectionScope.Provider></MotionProvider>;
}

export type ToggleGroupItemProps = ComponentPropsWithRef<typeof Toggle> & { value: string };
export function ToggleGroupItem({ className, render, ...props }: ToggleGroupItemProps) {
  return <Toggle render={useSelectionRender<Toggle.State>(state => state.pressed, render, props.value)} data-slot="toggle-group-item" className={partClass(
    'flint-focus relative isolate min-h-7 rounded-md border-[length:var(--flint-hairline)] border-transparent px-2 text-sm text-text-muted hover:bg-hover aria-pressed:font-semibold aria-pressed:text-text data-[disabled]:text-text-muted data-[disabled]:cursor-not-allowed', className,
  )} {...props} />;
}
