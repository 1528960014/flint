import { useEffect, useState, useSyncExternalStore } from 'react';
import { Button, Input } from '@/ui/primitives';
import type { EditorAiPort } from '@/domains/document-tools';
import { InlineRewrite, type RewriteTarget } from '@/domains/document-tools/inlineAi';
export interface RewritePanelProps { port:EditorAiPort; target:RewriteTarget; close:()=>void }
export function RewritePanel({port,target,close}: RewritePanelProps) {
  const [rewrite]=useState(()=>new InlineRewrite(port));
  const s=useSyncExternalStore(rewrite.subscribe,rewrite.getSnapshot);
  const [instruction,setInstruction]=useState(''), [error,setError]=useState('');
  useEffect(()=>()=>rewrite.cancel(),[rewrite]);
  return <section data-slot="rewrite-preview" aria-label="Inline rewrite preview" className="space-y-2 border-t border-border bg-surface p-3">
    <blockquote className="max-h-20 overflow-auto whitespace-pre-wrap text-sm text-text-muted">{target.selected}</blockquote>
    <Input aria-label="Rewrite instruction" placeholder="How should this selection change?" value={instruction} onChange={e=>setInstruction(e.target.value)} />
    <div className="flex gap-2"><Button size="sm" disabled={s.status==='streaming' || !instruction.trim()} onClick={()=>{
      setError(''); void rewrite.start(target,instruction).catch(e=>setError(String(e)));
    }}>Preview rewrite</Button>
      <Button size="sm" variant="primary" disabled={s.status!=='ready'} onClick={()=>{
        try {rewrite.apply();close();} catch(e){setError(String(e));}
      }}>Apply to selection</Button>
      <Button size="sm" onClick={()=>{rewrite.cancel();close();}}>Discard</Button></div>
    {s.text && <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{s.text}</pre>}
    {(error || s.error) && <p role="alert" className="text-danger">{error || s.error}</p>}
    <span role="status" className="text-sm text-text-muted">{s.status==='streaming'?'Generating preview…':s.status==='ready'?'Ready for review':''}</span>
  </section>;
}
