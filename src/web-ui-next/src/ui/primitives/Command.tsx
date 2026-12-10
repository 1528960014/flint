import { Autocomplete as Base } from '@base-ui/react/autocomplete';
import { createContext, useContext, type ComponentPropsWithRef, type ReactNode } from 'react';
import { cn } from './cn';
import { useImeGuard } from './keyboard';
import { field, menuRow, partClass } from './styles';

export interface CommandEntry { id: string; label: string; keywords?: readonly string[]; disabled?: boolean }
export interface CommandProps extends ComponentPropsWithRef<'div'> {
  items: readonly CommandEntry[];
  /** The owner already ranked/filtered these entries (e.g. async full-text hits). */
  prefiltered?: boolean;
  query?: string;
  defaultQuery?: string;
  onQueryChange?: (query: string) => void;
  onExecute: (id: string) => void;
}
const Execute = createContext<CommandProps['onExecute'] | null>(null);
function matches(entry: CommandEntry, query: string) {
  const needle = query.trim().toLowerCase();
  return [entry.label, ...(entry.keywords ?? [])].some(term => term.toLowerCase().includes(needle));
}
export function Command({ items, prefiltered, query, defaultQuery = '', onQueryChange, onExecute, className, children, ...props }: CommandProps) {
  return <div data-slot="command" className={cn('grid min-h-0 gap-2 rounded-xl bg-surface-elevated p-2 text-text', className)} {...props}>
    <Execute.Provider value={onExecute}>
      <Base.Root<CommandEntry> inline open autoHighlight="always" items={items} filteredItems={prefiltered ? items : undefined} filter={matches}
        itemToStringValue={entry => entry.label} value={query} defaultValue={defaultQuery}
        onValueChange={value => onQueryChange?.(value)}>{children}</Base.Root>
    </Execute.Provider>
  </div>;
}

export type CommandInputProps = ComponentPropsWithRef<typeof Base.Input>;
export function CommandInput({ className, ...props }: CommandInputProps) {
  const ime = useImeGuard<HTMLInputElement>(props);
  return <Base.Input data-slot="command-input" className={partClass(cn(field, 'h-9'), className)} {...props} {...ime} />;
}

export type CommandListProps = Omit<ComponentPropsWithRef<typeof Base.List>, 'children'> & {
  children: ReactNode | ((entry: CommandEntry, index: number) => ReactNode);
};
export function CommandList({ className, ...props }: CommandListProps) {
  return <Base.List data-slot="command-list" className={partClass('max-h-80 overflow-y-auto', className)} {...props} />;
}

export type CommandItemProps = Omit<ComponentPropsWithRef<typeof Base.Item>, 'value'> & { entry: CommandEntry };
export function CommandItem({ entry, disabled, className, children, onClick, ...props }: CommandItemProps) {
  const execute = useContext(Execute);
  return <Base.Item data-slot="command-item" value={entry} disabled={disabled || entry.disabled}
    title={entry.label} className={partClass(cn(menuRow, 'min-h-8 min-w-0 hover:bg-hover-wash active:bg-selection data-[disabled]:line-through [overflow-wrap:anywhere]'), className)} {...props} onClick={event => {
      if (disabled || entry.disabled) return;
      onClick?.(event);
      if (!event.defaultPrevented && !event.baseUIHandlerPrevented) execute?.(entry.id);
    }}>{children ?? <span data-slot="command-label" className="min-w-0 [overflow-wrap:anywhere]">{entry.label}</span>}</Base.Item>;
}

export type CommandEmptyProps = ComponentPropsWithRef<typeof Base.Empty>;
export function CommandEmpty({ className, ...props }: CommandEmptyProps) {
  return <Base.Empty data-slot="command-empty" className={partClass('text-sm text-text-muted not-empty:p-3', className)} {...props} />;
}
