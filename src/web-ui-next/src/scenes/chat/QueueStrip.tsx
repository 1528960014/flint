import { useState } from 'react';
import type { TurnQueueItem } from '@/daemon-sdk';
import { changePendingPrompt } from '@/domains/chat-engine/turnQueue';

export function QueueStrip({ sessionId, rows, disabled, clientId }: {
  sessionId: string; rows: TurnQueueItem[]; disabled: boolean; clientId?: string;
}) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const pending = rows.filter(r => r.sessionId === sessionId && r.status === 'pending');
  const failed = rows.filter(r => r.sessionId === sessionId && r.status === 'failed');
  if (!pending.length && !failed.length && !error) return null;
  const change = async (row: TurnQueueItem, action: 'steer' | 'cancel') => {
    if (busy || disabled) return;
    setBusy(row.id); setError('');
    try { await changePendingPrompt(sessionId, row.id, action, clientId); }
    catch (e) { setError(String(e)); }
    finally { setBusy(''); }
  };
  return <details className="mb-1 rounded-lg bg-surface-elevated px-2 py-1 text-xs">
    <summary className="cursor-pointer">待执行 · {pending.length}{failed.length > 0 && <span className="ml-2 text-danger">{failed.length} 条发送失败</span>}</summary>
    {error && <p role="alert" className="text-danger">{error}</p>}
    <ol className="max-h-24 space-y-1 overflow-y-auto">{[...pending, ...failed].map(r => <li key={r.id} className="flex items-center gap-2">
      <span className="min-w-0 flex-1 truncate">{String(r.composerDraft?.text ?? r.content)}</span>
      {r.status === 'failed' ? <span className="text-danger">未送达</span> : <>
        <button type="button" disabled={disabled || !!busy || (!!clientId && !!r.imageContexts?.length)} onClick={() => void change(r, 'steer')}
          className="text-accent">立即插队</button>
        <button type="button" disabled={disabled || !!busy} onClick={() => void change(r, 'cancel')} className="text-text-muted">取消排队</button>
      </>}
    </li>)}</ol>
  </details>;
}
