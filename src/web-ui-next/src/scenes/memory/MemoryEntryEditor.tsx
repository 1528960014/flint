import { Pin, Plus, X } from 'lucide-react';
import { useId, useState } from 'react';
import { Checkbox, NativeSelect, Textarea,
  Button, Sheet, SheetContent, SheetDescription, SheetTitle, Input, cn,
} from '@/ui/primitives';
import type { MemoryEntry, MemoryScope, MemoryScopeDescriptor } from './api';
import { durabilityLabels, normalizeTags, sameTags, scopeLabels, type EntryDraft } from './presentation';

interface Props {
  entry?: MemoryEntry;
  initialScope: MemoryScope;
  scopes: readonly MemoryScopeDescriptor[];
  busy: boolean;
  error?: string;
  blocked: boolean;
  onClose: () => void;
  onSave: (draft: EntryDraft) => void;
}


export function MemoryEntryEditor({ entry, initialScope, scopes, busy, error, blocked, onClose, onSave }: Props) {
  const [scope, setScope] = useState(entry?.scope ?? initialScope);
  const [title, setTitle] = useState(entry?.title ?? '');
  const [text, setText] = useState(entry?.text ?? '');
  const [durability, setDurability] = useState(entry?.durability ?? 'evergreen');
  const [pinned, setPinned] = useState(entry?.pinned ?? false);
  const [tags, setTags] = useState<string[]>(entry?.tags ?? []);
  const [tag, setTag] = useState('');
  const nextTags = normalizeTags([...tags, tag]);
  const tagsChanged = !sameTags(nextTags, entry?.tags ?? []);
  const dirty = title !== (entry?.title ?? '') || text !== (entry?.text ?? '') || tagsChanged ||
    pinned !== (entry?.pinned ?? false) || durability !== (entry?.durability ?? 'evergreen') || scope !== initialScope;
  const lengthId = useId();
  const length = Array.from(text.trim()).length;
  const valid = length > 0 && length <= 4000 && !blocked && !busy && dirty;
  const addTag = () => {
    setTags(nextTags);
    setTag('');
  };

  return (
    <Sheet open canClose={() => !busy && !dirty} onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent className="flex min-h-0 flex-col overflow-hidden">
        <div className="shrink-0 border-b-[length:var(--flint-hairline)] border-border p-5">
          <p className="mb-1 font-mono text-meta tracking-widest text-accent">MEMORY / {entry ? 'EDIT' : 'NEW'}</p>
          <SheetTitle>{entry ? '编辑记忆' : '新增记忆'}</SheetTitle>
          <SheetDescription className="mt-1">
            {entry ? '修改选中的条目，保存后生效。' : '记录一件值得在下次对话中记住的事。'}
          </SheetDescription>
        </div>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => {
          event.preventDefault();
          if (valid) onSave({ scope, title, text, pinned, durability, tags: nextTags });
        }}>
          <fieldset disabled={busy} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
            <div className="grid grid-cols-2 gap-3">
              <label className="grid gap-1.5">作用域
                <NativeSelect className="w-full" value={scope} disabled={Boolean(entry)}
                  onChange={event => setScope(event.target.value as MemoryScope)}>
                  {scopes.map(item => <option key={item.id} value={item.id}>{scopeLabels[item.id]}</option>)}
                </NativeSelect>
              </label>
              <label className="grid gap-1.5">保留方式
                <NativeSelect className="w-full" value={durability}
                  onChange={event => setDurability(event.target.value as MemoryEntry['durability'])}>
                  <option value="evergreen">{durabilityLabels.evergreen}</option>
                  <option value="episodic">{durabilityLabels.episodic}</option>
                </NativeSelect>
              </label>
            </div>
            <label className="grid gap-1.5">标题
              <Input value={title} maxLength={72} placeholder="可选，留空时根据正文生成"
                onChange={event => setTitle(event.target.value)} />
            </label>
            <label className="grid gap-1.5">正文
              <Textarea aria-describedby={lengthId} invalid={length > 4000} value={text} rows={6} required placeholder="写下事实、决定或偏好…"
                onChange={event => setText(event.target.value)}
                className="min-h-24" />
            </label>
            <p id={lengthId} className={cn('-mt-3 text-right font-mono text-meta', length > 4000 ? 'text-danger' : 'text-text-muted')}>{length}/4000</p>
            <div>
              <div className="flex items-end gap-2">
                <label className="grid min-w-0 flex-1 gap-1.5">标签
                  <Input value={tag} placeholder="输入标签，按回车添加" onChange={event => setTag(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        addTag();
                      }
                    }} />
                </label>
                <Button size="icon" disabled={!tag.trim()} aria-label="添加标签" onClick={addTag}><Plus size={14} /></Button>
              </div>
              {tags.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">
                {tags.map(value => <Button key={value} size="sm" variant="secondary" aria-label={`移除标签：${value}`}
                  className="max-w-full gap-1 hover:text-danger"
                  onClick={() => setTags(tags.filter(item => item !== value))}>
                  <span className="truncate">#{value}</span><X size={11} />
                </Button>)}
              </div>}
              {entry && tagsChanged && <p className="mt-2 text-xs text-text-muted">更改标签会保存为新版本，旧版本保留为已取代记录。</p>}
            </div>
            <label className="flex items-center gap-2">
              <Checkbox disabled={busy} checked={pinned}
                onCheckedChange={setPinned} />
              <Pin size={13} />置顶这条记忆
            </label>
          </fieldset>
          <footer className="shrink-0 space-y-2 border-t-[length:var(--flint-hairline)] border-border p-4">
            {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
            <div className="flex items-center gap-2">
              <span className="mr-auto text-xs text-warning">{dirty ? '有未保存的修改' : ''}</span>
              <Button disabled={busy} onClick={onClose}>取消</Button>
              <Button type="submit" variant="primary" disabled={!valid}>{busy ? '正在保存…' : '保存记忆'}</Button>
            </div>
          </footer>
        </form>
      </SheetContent>
    </Sheet>
  );
}
