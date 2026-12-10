import { Checkbox, cn } from '@/ui/primitives';
import { checklist, type Fields } from './cardData';

export interface ChecklistProps {
  template: Fields;
  disabled: boolean;
  onToggle: (itemId: string, done: boolean) => void;
}

export function CardChecklist({ template, disabled, onToggle }: ChecklistProps) {
  const items = checklist(template);
  if (!items.length) return <p className="text-text-muted">清单暂无项目</p>;
  return <ul data-slot="desktop-card-checklist" className="space-y-1">
    {items.map(item => <li key={item.id}>
      <label className="flex min-h-7 items-center gap-2 break-words text-sm">
        <Checkbox aria-label={item.text} checked={item.done} disabled={disabled} onCheckedChange={done => onToggle(item.id, done)} />
        <span className={cn('min-w-0', item.done && 'text-text-muted line-through')}>{item.text}</span>
      </label>
    </li>)}
  </ul>;
}
