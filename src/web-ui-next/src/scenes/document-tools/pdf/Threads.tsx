import { useLayoutEffect, useRef, useState } from 'react';
import { Button, NativeSelect, Textarea } from '@/ui/primitives';
import type { PdfReviewAnnotation, PdfReviewColor } from '@/domains/document-tools/pdf/pdfReview';
import { ConfirmAction } from '../ConfirmAction';

export interface ThreadsProps {
  annotations: PdfReviewAnnotation[];
  selected: string;
  disabled: boolean;
  select: (id: string) => void;
  replace: (notes: PdfReviewAnnotation[]) => void;
  go: (page: number) => void;
}
export function Threads({ annotations, selected, disabled, select, replace, go }: ThreadsProps) {
  const thread = annotations.find(n => n.id === selected);
  const [focusId, setFocusId] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { if (focusId) field.current?.focus(); }, [focusId]);
  const change = (patch: Partial<PdfReviewAnnotation>) => replace(annotations.map(n => n === thread ? {...n, ...patch} : n));
  return <section data-slot="pdf-threads" aria-label="Review threads" className="space-y-2 border-t border-border bg-surface p-3">
    <NativeSelect aria-label="Review thread" value={thread?.id ?? ''} onChange={e => {
      const next = annotations.find(n => n.id === e.target.value);
      select(next?.id ?? ''); if (next) go(next.page);
    }}>
      <option value="">Threads ({annotations.length})</option>
      {annotations.map((n,i) => <option key={n.id} value={n.id}>{i+1} · Page {n.page} · {n.kind}{n.resolved ? ' · Resolved' : ''}</option>)}
    </NativeSelect>
    {thread && <>
      {thread.quote && <blockquote className="text-sm text-text-muted">{thread.quote}</blockquote>}
      <ol className="max-h-36 space-y-1 overflow-auto">
        {thread.comments.map((c,i) => <li key={c.id}>
          <Textarea aria-label={'Comment ' + (i+1)} value={c.body} ref={c.id===focusId ? field : undefined} rows={2}
            placeholder="Write a comment…" readOnly={disabled} onChange={e => {
              change({comments: thread.comments.map(old => old.id===c.id ? {...old,body:e.target.value} : old)});
            }} />
        </li>)}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={disabled} onClick={() => {
          const id=crypto.randomUUID();
          change({comments:[...thread.comments,{id, createdAt:new Date().toISOString(), body:''}]});
          setFocusId(id);
        }}>{thread.comments.length ? 'Reply' : 'Add comment'}</Button>
        <NativeSelect aria-label="Annotation color" disabled={disabled} value={thread.color}
          onChange={e => change({color:e.target.value as PdfReviewColor})}>
          {['yellow','green','blue','pink'].map(c => <option key={c}>{c}</option>)}
        </NativeSelect>
        <Button size="sm" disabled={disabled} onClick={() => change({resolved:!thread.resolved})}>
          {thread.resolved ? 'Reopen' : 'Resolve'}
        </Button>
        <ConfirmAction title="Delete annotation" disabled={disabled} detail="This removes the thread. Undo restores it."
          action={() => replace(annotations.filter(n => n !== thread))} />
      </div>
    </>}
  </section>;
}
