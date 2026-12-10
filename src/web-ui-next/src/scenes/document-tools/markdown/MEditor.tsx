import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { Bold, Italic, Redo2, Undo2 } from 'lucide-react';
import { Button, Input, Textarea } from '@/ui/primitives';
import { applyTextareaEdit, sourceOffset, textareaValue, type MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';
import type { RewriteTarget } from '@/domains/document-tools/inlineAi';
import { ConfirmAction } from '../ConfirmAction';
import { objectKey } from '../identity';
import { RewritePanel } from './RewritePanel';
import type { RichController } from './richRuntime';
export type MEditorMode='ir'|'edit';
export interface MEditorHandle {
  getContent():string; getSelection():string; gotoLine(line:number):void;
  undo():void; redo():void; markSaved(source?:string):void;
}
export interface MEditorProps {
  document:MarkdownDocument; ref?:Ref<MEditorHandle>; initialMode?:MEditorMode;
  readOnly?:boolean; label?:string; sourceOnly?:boolean;
}
export function MEditor(props:MEditorProps) {
  return <EditorPane {...props} key={objectKey(props.document)} />;
}
function EditorPane({document:owner,initialMode='ir',ref,readOnly=false,sourceOnly=false,label='Markdown source'}:MEditorProps) {
  const s=useSyncExternalStore(owner.subscribe,owner.getSnapshot);
  const [preferredMode,setMode]=useState<MEditorMode>(initialMode);
  const mode = sourceOnly ? 'edit' : preferredMode;
  const [error,setError]=useState(''), [ready,setReady]=useState(false);
  const [target,setTarget]=useState<RewriteTarget>(), [line,setLine]=useState(1);
  const [jump,setJump]=useState<{line:number}>();
  const mount=useRef<HTMLDivElement>(null), source=useRef<HTMLTextAreaElement>(null);
  const rich=useRef<RichController | null>(null);
  useEffect(()=>{
    if(mode!=='ir' || !mount.current) return;
    const element=mount.current, abort=new AbortController();
    setReady(false);
    const fallback=(e:unknown)=>{
      if(abort.signal.aborted) return;
      setError('Switched to source. '+String(e)); setMode('edit'); setTarget(undefined);
    };
    void import('./richRuntime').then(m=>m.mountRich(element,owner,readOnly,abort.signal,fallback)).then(controller=>{
      if(abort.signal.aborted){controller.destroy();return;} rich.current=controller; setReady(true);
    }).catch(fallback);
    return ()=>{abort.abort(); rich.current?.destroy();rich.current=null;};
  },[mode,owner,readOnly]);
  const gotoLine=useCallback((n:number)=>{
    setMode('edit');setTarget(undefined);setJump({line:Math.max(1,Math.trunc(n)||1)});
  },[]);
  useLayoutEffect(()=>{
    if(!jump || !source.current) return;
    const field=source.current, lines=field.value.split('\n');
    const i=Math.min(lines.length,jump.line)-1;
    const start=lines.slice(0,i).reduce((n,l)=>n+l.length+1,0);
    field.focus();field.setSelectionRange(start,start+lines[i]!.length);
  },[jump]);
  const selection=useCallback(():RewriteTarget|undefined=>{
    if(mode==='ir') return rich.current?.selection();
    const field=source.current;
    if(!field) return;
    const {source:raw,revision}=owner.getSnapshot(), start=field.selectionStart, end=field.selectionEnd;
    const from=sourceOffset(raw,start), to=sourceOffset(raw,end);
    const current=()=> !readOnly && source.current===field && field.selectionStart===start && field.selectionEnd===end && owner.getSnapshot().revision===revision;
    return {selected:raw.slice(from,to),current,apply(md){
      if(!current()) throw new Error('Selection changed');
      const eol=raw.match(/\r\n|\n/)?.[0] ?? '\n';
      owner.edit(raw.slice(0,from)+md.replace(/\r?\n/g,eol)+raw.slice(to),revision);
    }};
  },[mode,owner,readOnly]);
  useImperativeHandle(ref,()=>({
    getContent:()=>owner.getSnapshot().source,getSelection:()=>selection()?.selected ?? '',gotoLine,
    undo:()=>{if(!readOnly)owner.undo();},redo:()=>{if(!readOnly)owner.redo();},markSaved:text=>owner.markSaved(text),
  }),[gotoLine,owner,readOnly,selection]);
  const switchMode=(next:MEditorMode)=>{setError('');setMode(next);setTarget(undefined);};
  return <section data-slot="markdown-editor" className="min-h-0 min-w-0 space-y-2 bg-canvas text-text">
    <div data-slot="markdown-actions" className="flex flex-wrap items-center gap-2 border-b border-border p-2">
      <Button size="sm" aria-pressed={mode==='ir'} disabled={sourceOnly} variant={mode==='ir'?'primary':'ghost'} onClick={()=>switchMode('ir')}>Rich text</Button>
      <Button size="sm" aria-pressed={mode==='edit'} variant={mode==='edit'?'primary':'ghost'} onClick={()=>switchMode('edit')}>Source</Button>
      {mode==='ir' && !readOnly && <><Button size="icon" aria-label="Bold" disabled={!ready} onClick={()=>rich.current?.format('bold')}><Bold size={14}/></Button>
        <Button size="icon" aria-label="Italic" disabled={!ready} onClick={()=>rich.current?.format('italic')}><Italic size={14}/></Button></>}
      <Button size="icon" aria-label="Undo edit" disabled={readOnly || !s.canUndo} onClick={()=>owner.undo()}><Undo2 size={16}/></Button>
      <Button size="icon" aria-label="Redo edit" disabled={readOnly || !s.canRedo} onClick={()=>owner.redo()}><Redo2 size={16}/></Button>
      <Input aria-label="Source line" type="number" min={1} className="w-16" value={line} onChange={e=>setLine(Number(e.target.value))}/>
      <Button size="sm" onClick={()=>gotoLine(line)}>Go to line</Button>
      {owner.host.ai && !readOnly && <Button size="sm" onClick={()=>{
        const t=selection(); if(t?.selected){setError('');setTarget(t);} else setError('Select text to rewrite first.');
      }}>Rewrite selection</Button>}
      <Button size="sm" disabled={readOnly || !owner.writable || !s.dirty || s.saving || !!s.external}
        onClick={()=>void owner.save().catch(e=>setError(String(e)))}>Save</Button>
      <span role="status" className="text-xs text-text-muted">{s.saving?'Saving…':s.dirty?'Unsaved changes':readOnly?'Read only':'No unsaved changes'}
        {!owner.writable && !readOnly?' · Workspace save unavailable':''}</span>
    </div>
    {(error || s.error) && <p role="alert" className="px-3 text-warning">{error || s.error}</p>}
    {s.external && <div className="flex flex-wrap items-center gap-2 px-3">File changed on its host. Draft kept.
      <ConfirmAction title="Use host version" disabled={s.saving || s.external.source===null} detail="Replace this draft with the observed disk version."
        action={()=>owner.resolveExternal('reload')}/>
      <ConfirmAction title="Keep draft" disabled={s.saving} detail="Keep these edits against the inspected version. Save explicitly to write them."
        action={()=>owner.resolveExternal('keep')}/></div>}
    {mode==='ir' ? <div className="min-h-48"><div ref={mount} data-slot="rich-editor-mount" />{!ready && <p role="status">Opening rich editor…</p>}</div>
    : <Textarea aria-label={label} ref={source} className="min-h-48 w-full font-mono" rows={14} spellCheck={false} value={textareaValue(s.source)}
      readOnly={readOnly} onChange={e=>owner.edit(applyTextareaEdit(owner.getSnapshot().source,e.target.value))}
      onKeyDown={e=>{
        if(readOnly || e.nativeEvent.isComposing || !(e.ctrlKey||e.metaKey))return;
        if(e.key.toLowerCase()==='z'){e.preventDefault();if(e.shiftKey)owner.redo();else owner.undo();}
        if(e.key.toLowerCase()==='y'){e.preventDefault();owner.redo();}
      }}/>}
    {target && owner.host.ai && !readOnly && <RewritePanel key={objectKey(target)} port={owner.host.ai} target={target} close={()=>setTarget(undefined)}/>}
  </section>;
}
