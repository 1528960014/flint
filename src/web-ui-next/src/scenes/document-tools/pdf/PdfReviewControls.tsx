import { useState, useSyncExternalStore } from 'react';
import { Save, Redo2, Undo2 } from 'lucide-react';
import { Button, NativeSelect } from '@/ui/primitives';
import type { PdfReviewColor, PdfReviewTool } from '@/domains/document-tools/pdf/pdfReview';
import { AnnotatedExport } from './AnnotatedExport';
import { PdfDestinationConflict, type PdfReviewSession } from '@/domains/document-tools/pdf/PdfReviewSession';
import { ConfirmAction } from '../ConfirmAction';
export interface PdfReviewControlsProps {
  session: PdfReviewSession; base: Uint8Array; tool: PdfReviewTool; copy: boolean;
  color: PdfReviewColor; onColor: (color:PdfReviewColor)=>void;
  onTool: (tool: PdfReviewTool) => void; inspect: () => Promise<void>;
}
export function PdfReviewControls({session,base,tool,onTool,color,onColor,copy,inspect}: PdfReviewControlsProps) {
  const s = useSyncExternalStore(session.subscribe,session.getSnapshot);
  const [message,setMessage] = useState('');
  const [approval,setApproval] = useState<string>();
  const [busy,setBusy] = useState(false);
  const blocked = s.readOnly || !s.loaded || session.layoutChanged;
  const workspace = async (hash?: string) => {
    try { const path = await session.savePdf(base,hash); setMessage('Saved to workspace: ' + path); setApproval(undefined); }
    catch(e) { if (e instanceof PdfDestinationConflict) setApproval(e.hash); throw e; }
  };
  function run(fn: () => Promise<void>) {
    setBusy(true); setMessage('');
    void fn().catch(e => setMessage(String(e))).finally(() => setBusy(false));
  }
  return <div data-slot="pdf-review-controls" className="space-y-2 px-3 pb-2 text-sm">
    {session.layoutChanged && <div role="alert">The PDF fingerprint changed. Inspect page positions before continuing.{' '}
      <ConfirmAction title="Confirm this layout" detail="Keep the original PDF coordinates and attach the review to this build. Nothing is realigned."
        disabled={s.readOnly} action={() => session.confirmCurrentLayout()} /></div>}
    {!session.host.write && <p>Workspace is read-only: the host has no verified chunked CAS writer. Draft annotations can be exported to this device.</p>}
    {s.error && <p role="alert" className="text-danger">{s.error}</p>}
    {session.retryable && <Button size="sm" disabled={busy} onClick={() => run(() => session.retrySidecar())}>Read sidecar again</Button>}
    {s.conflict && <div className="flex gap-2"><ConfirmAction title="Overwrite inspected review" action={() => session.keepLocalChanges()}
      disabled={s.readOnly} detail="Replace only the workspace version that caused this conflict." />
      <ConfirmAction title="Reload host review" action={() => session.reloadFromHost()} detail="Replace the local draft with the current host version." /></div>}
    <div className="flex flex-wrap items-center gap-2">
      <NativeSelect aria-label="PDF review tool" value={tool} disabled={blocked} onChange={e => onTool(e.target.value as PdfReviewTool)}>
        <option value="select">Select</option><option value="highlight" disabled={!copy}>Highlight text</option><option value="note">Text note</option><option value="ink">Ink</option>
      </NativeSelect>
      <NativeSelect aria-label="New annotation color" value={color} disabled={blocked}
        onChange={e=>onColor(e.target.value as PdfReviewColor)}>
        {['yellow','green','blue','pink'].map(c=><option key={c}>{c}</option>)}
      </NativeSelect>
      <Button size="icon" aria-label="Undo annotation" disabled={s.readOnly || !s.canUndo} onClick={() => session.undo()}><Undo2 size={16}/></Button>
      <Button size="icon" aria-label="Redo annotation" disabled={s.readOnly || !s.canRedo} onClick={() => session.redo()}><Redo2 size={16}/></Button>
      <Button size="sm" disabled={!session.host.write || !s.dirty || s.readOnly || s.saving || s.conflict}
        onClick={() => run(() => session.save())}>Save notes</Button>
      <Button size="sm" disabled={busy || blocked || !session.host.write || s.conflict} onClick={() => run(() => workspace())}><Save size={14}/>Save workspace PDF</Button>
      <AnnotatedExport session={session} base={base} disabled={busy || blocked} onStatus={setMessage} />
      <ConfirmAction title="Inspect embedded review" disabled={busy || s.readOnly}
        detail="Load the PDF’s embedded threads. If a workspace sidecar or draft exists, its notes take precedence when exporting."
        action={inspect} />
      {approval !== undefined && <ConfirmAction title="Replace workspace PDF" disabled={busy || blocked} detail="Compare and replace the inspected destination."
        action={() => workspace(approval)} />}
    </div>
    <p role="status" className="text-text-muted">{message || (s.saving ? 'Saving notes…' : s.dirty ? 'Unsaved review' : '')}</p>
  </div>;
}
