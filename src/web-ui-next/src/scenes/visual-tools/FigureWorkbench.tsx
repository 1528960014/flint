import {useState, type Dispatch} from 'react';
import {Button,Input,NativeSelect,Slider,Switch,Textarea} from '@/ui/primitives';
import type {Declarations} from '@/domains/visual-tools/figure/bindings';
import type {initialPresentation,PresentationAction} from '@/domains/visual-tools/figure/presentation';
import type {BoundValue,ResourceApi} from '@/domains/visual-tools/liveResource';
import {LiveResourceBinding} from './LiveResourceBinding';

export interface FigureWorkbenchProps {
  state:typeof initialPresentation; dispatch:Dispatch<PresentationAction>;
  declarations:Declarations; available:readonly string[]; editable:boolean; dashboard:boolean;
  title:string; resourceApi?:ResourceApi; follow?:(prompt:string)=>void;
  deliver:(name:string,value:BoundValue|null)=>void;
}
function Annotation({label,onSubmit}:{label:string;onSubmit:(text:string)=>void}){
  const [note,setNote]=useState('');
  return <div className="grid gap-2"><label className="grid gap-1 text-sm">{label}
    <Textarea placeholder="关于这一项的追问" value={note} maxLength={3072} onChange={e=>setNote(e.target.value)}/></label>
    <Button size="sm" disabled={!note.trim()} onClick={()=>onSubmit(note.trim())}>使用这条注解追问</Button></div>;
}
export function FigureWorkbench({state:s,dispatch,declarations,available,editable,dashboard,title,resourceApi,follow,deliver}:FigureWorkbenchProps){
  const names=Object.keys(declarations), visible=s.groups.filter(g=>g.targets[0].visible);
  const missing=names.filter(name=>!available.includes(name));
  return <div data-slot="figure-workbench" className="grid min-w-0 gap-2">
    <div className="flex flex-wrap gap-1">
      {names.length>0 && <Button size="sm" variant="ghost" aria-expanded={s.sources} onClick={()=>dispatch({op:'inspect',open:!s.sources})}>数据来源</Button>}
      {editable && (visible.length>0||s.layout) && <Button size="sm" variant="ghost" aria-expanded={s.controls} onClick={()=>dispatch({op:'controls',open:!s.controls})}>调整图形</Button>}
      {editable && follow && dashboard && <Button size="sm" variant="ghost" aria-pressed={s.annotating} onClick={()=>dispatch({op:'annotate',open:!s.annotating})}>标注并追问</Button>}
    </div>
    {!!missing.length && <small role="status">缺少来源快照：{missing.join('、')}</small>}
    {s.sources && !!names.length && <section data-slot="figure-sources" aria-label="数据来源" className="grid gap-2">
      {!!s.labels.length && <p className="text-sm">{s.labels.join(' · ')}</p>}
      {s.names && <Button size="sm" variant="ghost" onClick={()=>dispatch({op:'inspect',open:true})}>查看全部来源</Button>}
      {names.filter(n=>!s.names||s.names.includes(n)).map(name=>{
        const d=declarations[name]!,m=s.metadata.find(row=>row.name===name);
        return <section key={name} className="grid gap-1"><h4 className="font-medium">{m?.title||name}</h4>
          {m?.description && <p className="text-sm">{m.description}</p>}
          <pre tabIndex={0} className="flint-focus max-h-48 overflow-auto rounded-lg bg-code-bg p-2 text-xs">{JSON.stringify(d,null,2)}</pre>
          {editable && resourceApi && (d.type==='tool'||d.type==='library') && <LiveResourceBinding api={resourceApi}
            label={name} format={d.type==='tool'?'json':'file'} intervalSeconds={d.refreshIntervalSeconds}
            onData={v=>deliver(name,v)} onClear={()=>deliver(name,null)}/>}
        </section>;
      })}
    </section>}
    {editable && s.controls && visible.map(g=><fieldset key={g.registrationId} className="grid gap-2 rounded-lg border border-border p-3">
      <legend className="px-1 text-sm">{g.targets[0].label||'图形参数'}</legend>
      {g.annotationControls.controls.map(c=>{
        const edit=s.edits.find(e=>e.id===g.registrationId && e.callback===c.callback);
        const value=s.original?c.currentValue:edit?.value??c.currentValue;
        const change=(v:string|number|boolean)=>dispatch({op:'edit',edit:{id:g.registrationId,callback:c.callback,value:v}});
        return <div key={c.callback} className="grid gap-1 text-sm"><span>{c.label}{c.type==='range'?' · '+value:''}</span>
          {c.type==='toggle'?<Switch ariaLabel={c.label} checked={value===true} onCheckedChange={change}/>:
            c.type==='range'?<Slider ariaLabel={c.label} min={c.min} max={c.max} step={c.step} value={Number(value)} onValueChange={change}/>:
            c.type==='color'?<Input aria-label={c.label} type="color" value={String(value)} onChange={e=>change(e.target.value)}/>:
            <NativeSelect aria-label={c.label} value={String(value)} onChange={e=>change(e.target.value)}>{c.options.map((o,i)=><option key={i} value={o.value}>{o.label}</option>)}</NativeSelect>}
        </div>;
      })}
    </fieldset>)}
    {editable && s.controls && s.edits.length>0 && <div className="flex flex-wrap gap-1">
      <Button variant="ghost" size="sm" aria-pressed={s.original} onClick={()=>dispatch({op:'original'})}>对比原图</Button>
      <Button variant="ghost" size="sm" onClick={()=>dispatch({op:'reset'})}>重置调整</Button>
      {follow && <Button size="sm" onClick={()=>{
        const lines=s.groups.flatMap(g=>g.annotationControls.controls.flatMap(c=>{
          const edit=s.edits.find(e=>e.id===g.registrationId && e.callback===c.callback);
          return edit?[g.targets[0].label+' · '+c.label+' = '+edit.value]:[];
        }));follow([title,...lines].join('\n').slice(0,4096));
      }}>使用这些调整追问</Button>}
    </div>}
    {editable && s.annotating && follow && (s.target?<Annotation key={s.target.id} label={s.target.label||s.target.id} onSubmit={note=>{
      follow([title,s.target?.label||s.target?.id,note].join('\n').slice(0,4096));dispatch({op:'annotate',open:false});
    }}/>:<small>请在图形中选择一个标注目标。</small>)}
  </div>;
}
