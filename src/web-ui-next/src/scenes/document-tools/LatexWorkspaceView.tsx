import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Play, Redo2, Save, Undo2 } from 'lucide-react';
import { Button, Input, NativeSelect, Textarea } from '@/ui/primitives';
import { applyTextareaEdit, textareaValue, type MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';
import { relativeImagePath as workspaceRelativePath } from '@/domains/document-tools/images';
import { latexOutline } from '@/domains/document-tools/latexOutline';
import type { LatexEngine } from '@/domains/document-tools';
import { ConfirmAction } from './ConfirmAction';
import { objectKey } from './identity';
const Preview=lazy(()=>import('./pdf/PdfReader').then(m=>({default:m.PdfReview})));
export interface LatexWorkspaceViewProps {document:MarkdownDocument}
export function LatexWorkspaceView(props:LatexWorkspaceViewProps) {return <Paper {...props} key={objectKey(props.document)}/>;}
function Paper({document:owner}:LatexWorkspaceViewProps) {
  const s=useSyncExternalStore(owner.subscribe,owner.getSnapshot);
  const [engine,setEngine]=useState<LatexEngine>('pdflatex'), [root,setRoot]=useState('');
  const [output,setOutput]=useState<{bytes:Uint8Array;revision:number;path:string}>(), [log,setLog]=useState<string[]>([]), [busy,setBusy]=useState(false);
  const flight=useRef<AbortController|null>(null), field=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>()=>{flight.current?.abort();flight.current=null;},[]);
  const hint=/^%\s*!\s*TeX\s+root\s*=\s*(.+)$/im.exec(s.source)?.[1]?.trim();
  async function compile() {
    const run=owner.host.compile;
    if(!run || flight.current)return;
    const abort=new AbortController();flight.current=abort;setBusy(true);setLog([]);
    const revision=owner.getSnapshot().revision;
    const append=(line:string)=>{if(!abort.signal.aborted)setLog(list=>[...list,line]);};
    try {
      owner.host.assertCurrent();
      const main=root.trim() || hint;
      const path=main ? workspaceRelativePath(owner.host,owner.path,main) : owner.path;
      append('Preparing '+path+' on '+owner.host.origin.surfaceId+'…');
      await owner.save();
      owner.host.assertCurrent();abort.signal.throwIfAborted();
      const saved=owner.getSnapshot();
      if(saved.revision!==revision || saved.dirty || saved.external)throw new Error('Source changed before compilation; save and retry');
      append('Running '+engine+' on the source host…');
      if (owner.host.compileLogMode==='receipt') append('This host returns compiler output when the process exits.');
      const bytes=await run(path,engine,append,abort.signal);
      abort.signal.throwIfAborted();owner.host.assertCurrent();
      if(owner.getSnapshot().revision!==revision || owner.getSnapshot().external)throw new Error('Source changed during compile; stale preview discarded');
      setOutput({bytes,revision,path});append('PDF ready.');
    }catch(e){append(String(e));}finally{if(flight.current===abort){flight.current=null;setBusy(false);}}
  }
  return <section data-slot="latex-workspace" className="flex h-full min-h-0 flex-col gap-2 overflow-auto bg-canvas p-3 text-text">
    <header className="flex flex-wrap items-center gap-2">
      <NativeSelect value={engine} aria-label="TeX engine" disabled={busy} onChange={e=>setEngine(e.target.value as LatexEngine)}>
        <option value="pdflatex">pdfLaTeX</option><option value="xelatex">XeLaTeX</option></NativeSelect>
      <Input className="max-w-64" aria-label="Main TeX file relative to source" placeholder={hint || owner.path} value={root} disabled={busy} onChange={e=>setRoot(e.target.value)}/>
      <Button size="sm" variant="primary" disabled={!owner.host.compile || busy || !!s.external || (s.dirty && !owner.writable)} onClick={()=>void compile()}>
        <Play size={14}/>{busy?'Compiling…':'Compile'}</Button>
      <Button size="sm" disabled={!s.dirty || !owner.writable || s.saving || !!s.external} onClick={()=>void owner.save().catch(e=>setLog([String(e)]))}><Save size={14}/>Save source</Button>
      <Button size="icon" aria-label="Undo source edit" disabled={!s.canUndo} onClick={()=>owner.undo()}><Undo2 size={16}/></Button>
      <Button size="icon" aria-label="Redo source edit" disabled={!s.canRedo} onClick={()=>owner.redo()}><Redo2 size={16}/></Button></header>
    {!owner.host.compile && <p role="status">This execution host does not support TeX compilation. The source will not be compiled on this device.</p>}
    {s.external && <div className="flex gap-2">External change detected.
      <ConfirmAction title="Reload source" detail="Discard local changes in favor of the inspected disk version." action={()=>owner.resolveExternal('reload')}/>
      <ConfirmAction title="Keep draft" detail="Save explicitly to replace the inspected disk version." action={()=>owner.resolveExternal('keep')}/></div>}
    {s.dirty && <p className="text-sm text-text-muted">Unsaved source{owner.writable?'':' · Workspace save unavailable'}</p>}
    <NativeSelect value="" aria-label="TeX outline" onChange={e=>{
      const n=Number(e.target.value), input=field.current;if(!n||!input)return;
      const lines=input.value.split('\n'),at=lines.slice(0,n-1).reduce((a,l)=>a+l.length+1,0);
      input.focus();input.setSelectionRange(at,at+lines[n-1]!.length);
    }}><option value="">Document outline</option>{latexOutline(s.source).map(h=><option key={h.line} value={h.line}>{h.line} · {h.title}</option>)}</NativeSelect>
    <Textarea ref={field} aria-label="TeX source" className="w-full font-mono" rows={9} spellCheck={false} value={textareaValue(s.source)}
      onChange={e=>owner.edit(applyTextareaEdit(s.source,e.target.value))}/>
    <pre data-slot="latex-log" role="log" aria-label="Compiler log" className="max-h-40 shrink-0 overflow-auto whitespace-pre-wrap bg-code-bg p-2 text-sm">{log.join('\n')}</pre>
    {output && <><p className="text-xs text-text-muted">Preview · revision {output.revision}{output.revision!==s.revision?' (out of date)':''}</p>
      <div className="min-h-80 flex-1"><Suspense fallback={<p>Opening PDF preview…</p>}><Preview host={owner.host} path={output.path} bytes={output.bytes}/></Suspense></div></>}
  </section>;
}
