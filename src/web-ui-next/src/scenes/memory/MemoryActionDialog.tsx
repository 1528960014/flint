import { useState } from 'react';
import { AlertDialogAction, NativeSelect, AlertDialogCancel, AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '@/ui/primitives';
import type { MemoryEntry, MemoryScope, MemoryScopeDescriptor } from './api';
import { scopeLabels } from './presentation';

export type ConfirmAction = { kind: 'forget'; entry: MemoryEntry } | { kind: 'consolidate'; initialScope: MemoryScope };

interface Props {
  action: ConfirmAction;
  scopes: readonly MemoryScopeDescriptor[];
  busy: boolean;
  blocked: boolean;
  error?: string;
  onClose: () => void;
  onConfirm: (scope: MemoryScope) => void;
}

export function MemoryActionDialog({ action, scopes, busy, blocked, error, onClose, onConfirm }: Props) {
  const [scope, setScope] = useState(action.kind === 'forget' ? action.entry.scope : action.initialScope);
  const forget = action.kind === 'forget';
  return (
    <AlertDialog open busy={busy} onOpenChange={open => { if (!open) onClose(); }}>
      <AlertDialogContent className="space-y-4 p-5">
        <AlertDialogTitle>{forget ? '遗忘这条记忆？' : '去重归并'}</AlertDialogTitle>
        <AlertDialogDescription>
          {forget ? '此操作将从记忆库移除该条目，无法撤销。'
            : '选择一个作用域处理重复记忆。归并后的旧版本不再出现在当前列表中。'}
        </AlertDialogDescription>
        {action.kind === 'forget' ? (
          <blockquote className="max-h-32 overflow-auto break-words rounded-xl border-[length:var(--flint-hairline)] border-border bg-field p-3 text-sm">
            <div className="mb-1 text-xs text-accent">{scopeLabels[action.entry.scope]}</div>
            <strong>{action.entry.title}</strong><p className="mt-1 text-text-muted">{action.entry.text}</p>
          </blockquote>
        ) : (
          <label className="grid gap-1.5 text-sm">归并范围
            <NativeSelect disabled={busy}
              value={scope} onChange={event => setScope(event.target.value as MemoryScope)}>
              {scopes.map(item => <option key={item.id} value={item.id}>{scopeLabels[item.id]}</option>)}
            </NativeSelect>
          </label>
        )}
        {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction closeOnSuccess={false} disabled={busy || blocked || (!forget && !scopes.some(item => item.id === scope))}
            variant={forget ? 'danger' : 'primary'} onConfirm={() => onConfirm(scope)}>
            {busy ? '正在处理…' : forget ? '确认遗忘' : '开始归并'}
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
