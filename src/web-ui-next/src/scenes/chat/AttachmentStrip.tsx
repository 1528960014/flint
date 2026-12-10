import { FileText, X } from 'lucide-react';
import { memo, useState } from 'react';
import { LayoutList } from '@/ui/motion';
import type { ComposerDraft } from '@/domains/chat-engine/composerDraft';
import { updateComposer } from '@/domains/chat-engine/composerDraft';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { Card, Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '@/ui';

export const AttachmentStrip = memo(function AttachmentStrip({ sessionId, draft, disabled, focusEditor }: { sessionId: string; draft: ComposerDraft; disabled: boolean; focusEditor?: () => void }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const rows = [
    ...(draft.snapshots ?? []).map(s => ({ id: s.id, name: s.name, tag: '快照', image: s.kind === 'image' ? s.dataUrl : undefined,
      remove: () => updateComposer(sessionId, d => ({ snapshots: d.snapshots?.filter(f => f.id !== s.id) })) })),
    ...draft.attachmentPaths.map(path => ({ id: path, name: path.startsWith('data:image/') ? '图片' : path, tag: '引用',
      image: path.startsWith('data:image/') ? path : undefined,
      remove: () => useChatInteractionStore.getState().removeDraftAttachment(sessionId, path) })),
  ];
  const preview = rows.find(r => r.id === openId);
  return <>
    <LayoutList aria-label="待发送附件" items={rows} getKey={row => row.id}
      className={rows.length ? 'mb-2 flex max-h-32 flex-wrap gap-1.5 overflow-auto' : 'h-0'}
      itemClassName="min-w-0 max-w-full" renderItem={r =>
      <Card variant="outlined" className="inline-flex min-w-0 max-w-full items-center gap-1.5 bg-surface-elevated p-1 text-xs">
        {r.image ? <button type="button" onClick={() => setOpenId(r.id)} aria-label={'查看大图 ' + r.name} className="cursor-zoom-in">
          <img alt="" className="size-8 rounded object-cover" src={r.image} /></button> : <FileText className="size-4 text-accent" />}
        <span className="max-w-40 truncate" title={r.name}>{r.name}</span><small className="text-text-muted">{r.tag}</small>
        <button type="button" aria-label={'移除附件 ' + r.name} disabled={disabled} onClick={() => { if (rows.length === 1) focusEditor?.(); r.remove(); }} className="flint-focus min-h-6 min-w-6 rounded p-1 hover:bg-surface"><X className="size-3" /></button>
      </Card>} />
    {preview?.image && <Dialog open onOpenChange={open => { if (!open) setOpenId(null); }}>
      <DialogContent className="max-w-4xl p-4">
        <div className="mb-2 flex justify-between gap-2"><DialogTitle className="truncate">{preview.name}</DialogTitle>
          <Button variant="ghost" size="sm" onClick={() => setOpenId(null)}>关闭大图</Button></div>
        <DialogDescription className="sr-only">待发送图片的不可变快照</DialogDescription>
        <img src={preview.image} alt={preview.name} className="mx-auto max-h-[70vh] max-w-full object-contain" />
      </DialogContent>
    </Dialog>}
  </>;
}, (a, b) => a.sessionId === b.sessionId && a.disabled === b.disabled && a.focusEditor === b.focusEditor &&
  a.draft.snapshots === b.draft.snapshots && a.draft.attachmentPaths === b.draft.attachmentPaths);
