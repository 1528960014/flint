import { useCallback, useMemo, useState } from 'react';
import { Code2, Copy, GitBranch, LayoutGrid, Pencil } from 'lucide-react';
import { Button, Card, CardContent, Badge, cn } from '@/ui/primitives';
import { parseMermaidAsBento, type ArchitectureItem } from '@/domains/visual-tools/mermaid/bento';
import { useVisualTask } from './useVisualTask';
import { useVisualPalette } from './useVisualPalette';
import type {VisualScope} from '@/domains/visual-tools/scope';
import { MermaidViewport } from './MermaidViewport';

export interface MermaidFenceBlockProps {
  code: string; scope?:VisualScope; fenceClosed?: boolean; isStreaming?: boolean; className?: string;
  /** Host owns opening the main editor, target and commit. This preview never saves. */
  onEdit?: (source: string) => void;
}
function Source({code}: {code:string}) {return <pre data-slot="mermaid-source" tabIndex={0} className="flint-focus overflow-auto rounded-lg bg-code-bg p-3 text-sm"><code>{code}</code></pre>;}
function Items({items}: {items:ArchitectureItem[]}) {
  return <ul className="grid gap-1">{items.map(i=><li key={i.id} className="border-s border-border ps-2 text-sm">
    {i.edgeLabel && <small className="pe-1 text-text-muted">{i.edgeLabel}</small>}{i.label}
    {i.subtitle && <p className="text-xs text-text-muted">{i.subtitle}</p>}{i.children && <Items items={i.children}/>}</li>)}</ul>;
}
function Diagram({code,scope}: {code:string;scope?:VisualScope}) {
  const [attempt,retry]=useState(0);
  return <DiagramAttempt key={attempt} code={code} scope={scope} retry={()=>retry(n=>n+1)}/>;
}
function DiagramAttempt({code,scope,retry}: {code:string;scope?:VisualScope;retry:()=>void}) {
  const palette=useVisualPalette();
  const task=useCallback(async(signal:AbortSignal)=>{
    const {renderDiagram}=await import('@/domains/visual-tools/mermaid/mermaidService');
    signal.throwIfAborted(); return renderDiagram(code,palette,signal,scope);
  },[code,palette,scope]);
  const result=useVisualTask(task);
  if(result.status==='error') return <div data-slot="mermaid-error" className="grid gap-2"><p role="status">图表未渲染：{result.error}</p>
    <Source code={code}/><Button size="sm" className="justify-self-start" onClick={retry}>重试</Button></div>;
  return result.status==='ready'?<MermaidViewport svg={result.value}/>:<p role="status">正在排版图表…</p>;
}
function Closed({code,scope,onEdit,className}:MermaidFenceBlockProps) {
  const bento=useMemo(()=>parseMermaidAsBento(code),[code]);
  const [diagram,setDiagram]=useState(false), [source,setSource]=useState(false), [copy,setCopy]=useState('');
  const showBento=!!bento && !diagram;
  return <Card variant="outlined" data-slot="mermaid-block" className={cn('min-w-0',className)}><CardContent className="grid gap-3">
    <div data-slot="mermaid-toolbar" className="flex flex-wrap items-center gap-1">
      <Badge tone="accent">Mermaid</Badge>
      {bento && <div role="group" aria-label="架构视图" className="flex gap-1">
        <Button variant={showBento?'secondary':'ghost'} size="sm" aria-pressed={showBento} onClick={()=>setDiagram(false)}><LayoutGrid size={14}/>Bento</Button>
        <Button variant={!showBento?'secondary':'ghost'} size="sm" aria-pressed={!showBento} onClick={()=>setDiagram(true)}><GitBranch size={14}/>Diagram</Button></div>}
      <Button variant="ghost" size="icon" className="ms-auto" aria-label="查看源码" aria-pressed={source} onClick={()=>setSource(!source)}><Code2 size={16}/></Button>
      <Button variant="ghost" size="icon" aria-label="复制源码" onClick={async()=>{try{await navigator.clipboard.writeText(code);setCopy('源码已复制');}catch{setSource(true);setCopy('请手动复制源码');}}}><Copy size={16}/></Button>
      {onEdit && <Button variant="ghost" size="sm" onClick={()=>onEdit(code)}><Pencil size={14}/>编辑源码</Button>}
    </div>
    {showBento && bento ? <section data-slot="mermaid-bento" className="grid gap-3"><header><h3 className="text-base font-semibold">{bento.title}</h3>
      {bento.subtitle && <p className="text-sm text-text-muted">{bento.subtitle}</p>}</header>
      <div className="grid gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr))]">{bento.groups.map(g=>
        <div key={g.id} className="grid content-start gap-2 rounded-lg border border-border bg-canvas p-3"><h4 className="font-medium">{g.title}</h4>
        {g.subtitle && <p className="text-xs text-text-muted">{g.subtitle}</p>}<Items items={g.items}/></div>)}</div></section>:<Diagram code={code} scope={scope}/>}
    {source && <Source code={code}/>} {copy && <small role="status">{copy}</small>}
  </CardContent></Card>;
}
export function MermaidFenceBlock(props: MermaidFenceBlockProps) {
  // An interrupted, permanently unclosed fence stays source-only after streaming ends.
  return (!props.isStreaming && props.fenceClosed!==false) ? <Closed key={props.code} {...props}/> : <Source code={props.code}/>;
}
