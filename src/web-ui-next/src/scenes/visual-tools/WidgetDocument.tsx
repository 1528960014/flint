import {useState} from 'react';
import {Badge,Button,Card,CardContent,Checkbox,Collapsible,CollapsiblePanel,CollapsibleTrigger,Input,NativeSelect,Progress,Slider,Tabs,TabsList,TabsPanel,TabsTrigger} from '@/ui/primitives';
import {analyzeSamples,analyzeSpans,type Widget,type WidgetOf} from '@/domains/visual-tools/visual/widgets';
import {VisualCalendar} from './VisualCalendar';
import {VisualSpecView} from './VisualSpecView';
import {DataTable} from './DataTable';
type PanelSpec=WidgetOf<'tabs'>['panels'][number];

function Nodes({nodes}:{nodes:NonNullable<PanelSpec['nodes']>}){
  return <ol data-slot="visual-nodes" className="flex flex-wrap gap-2">{nodes.map((n,i)=><li key={i} className="flex-1 rounded-lg border border-border p-2">
    {n.drawing && <svg aria-hidden="true" viewBox="0 0 96 64" className="h-12 text-accent">{n.drawing.map((p,j)=><path key={j} d={p.d} fill="currentColor" opacity={p.tone==='accent'?1:.5}/>)}</svg>}
    <strong>{n.title}</strong><p className="text-sm text-text-muted">{n.caption}</p></li>)}</ol>;
}
type WidgetActions={readOnly?:boolean;onFollowUp?:(prompt:string)=>void};
function Panel({p,readOnly,onFollowUp}:{p:PanelSpec}&WidgetActions){
  const [fields,write]=useState<Record<string,string|number|boolean>>(()=>Object.fromEntries((p.fields??[]).map(f=>[f.label,'options' in f?f.options[0]!:f.value])));
  const set=(name:string,value:string|number|boolean)=>{if(!readOnly)write(prev=>({...prev,[name]:value}));};
  const [variant,change]=useState(0);const v=p.variants?.[variant];
  return <CardContent className="grid gap-3">{p.text&&<p>{p.text}</p>}
    {p.variants && <NativeSelect aria-label="方案" value={variant} onChange={e=>change(Number(e.target.value))}>{p.variants.map((a,i)=><option key={i} value={i}>{a.label}</option>)}</NativeSelect>}
    {(v?.nodes??p.nodes) && <Nodes nodes={(v?.nodes??p.nodes)!}/>}
    {v?.steps && <ol className="list-inside list-decimal">{v.steps.map((s,i)=><li key={i}>{s}</li>)}</ol>}{v?.detail}
    {p.outline?.map((a,i)=><div key={i}><strong>{a.title}</strong><p>{a.summary}</p><code>{a.path}</code></div>)}
    {p.rows && p.columns && <DataTable title={p.title} rows={p.rows} columns={p.columns}/>}
    {p.progress && <Progress aria-label={p.progress.label} value={p.progress.value} max={p.progress.max}/>}
    {p.fields?.map(f=><label key={f.label} className="grid gap-1 text-sm">{f.label}{'options' in f?
      <NativeSelect disabled={readOnly} value={String(fields[f.label])} onChange={e=>set(f.label,e.target.value)}>{f.options.map(o=><option key={o}>{o}</option>)}</NativeSelect>:
      f.type==='checkbox'?<Checkbox checked={fields[f.label]===true} disabled={readOnly} onCheckedChange={v=>set(f.label,v)}/>:f.type==='range'?
      <Slider ariaLabel={f.label} disabled={readOnly} min={f.min} max={f.max} step={f.step} value={Number(fields[f.label])} onValueChange={v=>set(f.label,v)}/>:
      <Input type={f.type} readOnly={readOnly} maxLength={2048} min={'min' in f?f.min:undefined} max={'max' in f?f.max:undefined} step={'step' in f?f.step:undefined} value={String(fields[f.label]??'')} onChange={e=>set(f.label,e.target.value)}/>}</label>)}
    {p.followUp && onFollowUp && !readOnly && <Button size="sm" onClick={()=>onFollowUp([p.followUp,p.title,v?.label,...Object.entries(fields).map(([k,val])=>k+' = '+val)].filter(Boolean).join('\n').slice(0,4096))}>按当前表单追问</Button>}
  </CardContent>;
}
export function WidgetDocument({widget:w,title,...actions}:{widget:Widget;title:string}&WidgetActions){
  if(w.kind==='tabs')return <Tabs defaultValue="0"><TabsList aria-label={title}>{w.panels.map((p,i)=><TabsTrigger key={i} value={String(i)}>{p.title}</TabsTrigger>)}</TabsList>
    {w.panels.map((p,i)=><TabsPanel key={i} value={String(i)} keepMounted><Panel p={p} {...actions}/></TabsPanel>)}</Tabs>;
  if(w.kind==='layers')return <ol data-slot="visual-layers" className="grid gap-2">{w.layers.map((l,i)=><li key={i}>
    <Collapsible><CollapsibleTrigger render={<Button variant="secondary"/>}>{i+1} · {l.name}</CollapsibleTrigger>
      <CollapsiblePanel><p>{l.summary}</p><code>{l.path}</code><div>{l.modules?.map(m=><Badge key={m}>{m}</Badge>)}</div></CollapsiblePanel></Collapsible></li>)}</ol>;
  if(w.kind==='calendar')return <VisualCalendar date={w.date} initialView={w.view} timeZone={w.timeZone} emptyLabel={w.emptyLabel}
    events={w.events.map(e=>({...e,start:(e.date??w.date)+'T'+e.start,end:(e.date??w.date)+'T'+e.end}))}/>;
  if(w.kind==='stack-trace')return <div className="grid gap-2">{[{...w.error,frames:w.frames},...w.causes].map((e,i)=><Card key={i}><CardContent>
    <strong>{e.name}: {e.message}</strong>{e.frames.map((f,j)=><Collapsible key={j}><CollapsibleTrigger render={<Button size="sm" variant="ghost"/>}>{f.name} · {f.file}:{f.line}</CollapsibleTrigger>
      <CollapsiblePanel><pre className="overflow-auto">{f.source?.lines.join('\n')??e.stack??'没有源代码快照'}</pre></CollapsiblePanel></Collapsible>)}</CardContent></Card>)}</div>;
  if(w.kind==='request-waterfall')return <><VisualSpecView title={title} spec={{version:1,kind:'request-waterfall',columns:['请求','开始','结束'],
    rows:w.spans.map(s=>[s.name,s.startMs,s.startMs+s.durationMs])}}/><DataTable title={title} columns={['请求','开始 (ms)','总耗时 (ms)','自身 (ms)']} rows={analyzeSpans(w).map(s=>[s.name,s.startMs,s.durationMs,s.direct])}/></>;
  const names=new Map(w.frames.map(f=>[f.id,f.name]));
  return <><VisualSpecView title={title} spec={{version:1,kind:'flame-chart',columns:['栈','耗时'],
    rows:w.samples.map(s=>[s.stack.map(id=>names.get(id)??id).join(';'),s.durationMs])}}/><DataTable title={title} columns={['调用','累计时间 (ms)','自身 (ms)']} rows={[...analyzeSamples(w).totals].map(([id,t])=>[names.get(id)??id,t.inclusive,t.self])}/></>;
}
