import { FileText, Pencil, Pin, Trash2 } from 'lucide-react';
import { Badge, Card, CardTitle, Button, cn } from '@/ui/primitives';
import type { MemoryEntry, MemorySearchHit } from './api';
import { durabilityLabels, imported, scopeLabels } from './presentation';

interface Props {
  entry: MemoryEntry;
  hit?: MemorySearchHit;
  disabled: boolean;
  onEdit: () => void;
  onPin: () => void;
  onForget: () => void;
}

const matchLabels = { keyword: '关键词', semantic: '语义', hybrid: '混合' };

export function MemoryCard({ entry, hit, disabled, onEdit, onPin, onForget }: Props) {
  const readOnly = imported(entry);
  return (
    <Card variant="outlined" render={<article />} data-entry-id={entry.id}
      className={cn('space-y-3 p-4', entry.pinned ? 'border-accent/45' : 'border-border')}>
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="mb-1 flex flex-wrap items-center gap-2 text-meta text-text-muted">
            <Badge tone="accent">{scopeLabels[entry.scope]}</Badge>
            <span>{durabilityLabels[entry.durability]}</span>
            {entry.pinned && <Badge icon={<Pin aria-hidden />}>已置顶</Badge>}
            {hit && <Badge tone="info">{matchLabels[hit.matchedBy]}命中</Badge>}
            {entry.source && <span className="inline-flex items-center gap-1 break-all"><FileText size={11} />{entry.source}{readOnly ? ' · 只读' : ''}</span>}
          </div>
          <CardTitle className="break-words text-sm">{entry.title || '无标题记忆'}</CardTitle>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button size="icon" variant="ghost" disabled={disabled || readOnly} aria-pressed={entry.pinned}
            aria-label={entry.pinned ? '取消置顶' : '置顶'} title={entry.pinned ? '取消置顶' : '置顶'}
            className={cn('h-7 w-7', entry.pinned && 'text-accent')} onClick={onPin}><Pin size={14} /></Button>
          <Button size="icon" variant="ghost" disabled={disabled || readOnly} aria-label="编辑" title="编辑"
            className="h-7 w-7" onClick={onEdit}><Pencil size={14} /></Button>
          <Button size="icon" variant="ghost" disabled={disabled} aria-label="遗忘" title="遗忘"
            className="h-7 w-7 hover:text-danger" onClick={onForget}><Trash2 size={14} /></Button>
        </div>
      </header>
      <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-text">{entry.text}</p>
      {entry.tags.length > 0 && <ul aria-label="标签" className="flex flex-wrap gap-1.5">
        {entry.tags.map(tag => <li key={tag} className="max-w-full"><Badge className="break-words">#{tag}</Badge></li>)}
      </ul>}
    </Card>
  );
}
