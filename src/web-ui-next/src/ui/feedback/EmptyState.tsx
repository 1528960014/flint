import { Inbox, SearchX } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../primitives/cn';

export interface EmptyStateProps {
  kind?: 'initial' | 'no-match';
  icon?: ReactNode;
  title?: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ kind = 'initial', icon, title, description, action, className }: EmptyStateProps) {
  const noMatch = kind === 'no-match';
  const Icon = noMatch ? SearchX : Inbox;
  return <div data-slot="empty-state" data-kind={kind} className={cn(
    'flex min-w-0 flex-col items-center gap-2 rounded-xl border-[length:var(--flint-hairline)] border-border/80 bg-surface/70 px-5 py-8 text-center [overflow-wrap:anywhere]', className)}>
    <span data-slot="empty-state-icon" aria-hidden className="grid size-9 place-items-center rounded-xl bg-selection text-text-muted">
      {icon ?? <Icon size={20} strokeWidth={1.75} />}
    </span>
    <h3 className="max-w-full text-sm font-semibold text-text">{title ?? (noMatch ? '没有匹配的结果' : '这里还没有内容')}</h3>
    {(description || noMatch) && <p className="max-w-sm text-xs leading-relaxed text-text-muted">
      {description ?? '试试更短的关键词，或清除筛选条件。'}
    </p>}
    {action && <div data-slot="empty-state-action" className="mt-1 flex max-w-full flex-wrap justify-center gap-2">{action}</div>}
  </div>;
}
