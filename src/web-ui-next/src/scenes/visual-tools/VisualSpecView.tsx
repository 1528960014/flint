import {lazy,Suspense,useMemo} from 'react';
import {Button,Collapsible,CollapsiblePanel,CollapsibleTrigger,NativeSelect,Slider} from '@/ui/primitives';
import {filterVisualTable,type VisualSpec} from '@/domains/visual-tools/visual/document';
import {VisualCalendar} from './VisualCalendar';
import {useReaderView} from './useReaderView';
import {DataTable} from './DataTable';
const Chart=lazy(()=>import('./VisualChart').then(m=>({default:m.VisualChart})));

export interface VisualSpecViewProps {spec:VisualSpec;title:string;height?:number|null;preferenceKey?:string;readOnly?:boolean;onFollowUp?:(prompt:string)=>void;selection?:string;onSelect?:(key:string)=>void}
export function VisualSpecView({spec,title,height,selection,onSelect,preferenceKey,readOnly,onFollowUp}:VisualSpecViewProps){
  const {view,update,saveFailed}=useReaderView(preferenceKey,readOnly),{group,row:picked}=view;
  const column=spec.filterColumn?spec.columns.indexOf(spec.filterColumn):-1;
  const groups=useMemo(()=>column<0?[]:[...new Set(spec.rows.map(r=>String(r[column])))],[spec,column]);
  const table=useMemo(()=>filterVisualTable(spec,group===''?null:groups[Number(group)]??null),[spec,group,groups]);
  const matching=selection===undefined?-1:table.rows.findIndex(r=>r[0]===selection || String(r[0])===selection);
  const i=matching>=0?matching:Math.min(picked,table.rows.length-1), row=table.rows[i];
  const pick=(n:number)=>{if(n<0 || n>=table.rows.length)return;update({row:n});onSelect?.(String(table.rows[n]?.[0]??''));};
  const step=spec.options?.pageSize??10,limit=view.limit||step;
  const plotted=useMemo(()=>{
    if(spec.kind!=='ranking')return table;
    const rows=spec.options?.sortOrder==='original'?table.rows:[...table.rows].sort((a,b)=>(Number(b[1])-Number(a[1]))*(spec.options?.sortOrder==='ascending'?-1:1));
    return {...table,rows:rows.slice(0,limit)};
  },[spec,table,limit]);
  const data=<DataTable title={title+' · 数据'} columns={table.columns} rows={table.rows} selected={i} onSelect={pick} pageSize={spec.options?.pageSize}/>;
  const details=spec.options?.rowDetails?.[spec.rows.findIndex(r=>column<0?r===row:
    (group==='' || String(r[column])===groups[Number(group)]) && r.filter((_,j)=>j!==column).every((v,j)=>row?.[j]===v))];
  return <section data-slot="visual-spec" className="grid min-w-0 gap-2" aria-label={title}>
    {groups.length>0 && <label className="flex items-center gap-2 text-sm">{spec.filterColumn}
      <NativeSelect value={group} onChange={e=>{update({group:e.target.value,row:0});}}><option value="">全部</option>
        {groups.map((g,n)=><option value={String(n)} key={g}>{g}</option>)}</NativeSelect></label>}
    {!row ? <p role="status">没有匹配的数据</p> : spec.kind==='table'?data:
      spec.kind==='calendar'?<VisualCalendar key={group} date={String(table.rows[0]?.[0])}
        events={table.rows.map(([start,end,name])=>({start:String(start),end:String(end),title:String(name)}))}/>:
      spec.kind==='stack-trace'?<><ol data-slot="visual-stack" className="grid gap-1">{table.rows.map(([name,file,line],j)=>
        <li key={j}><Button size="sm" variant={i===j?'secondary':'ghost'} aria-pressed={i===j} onClick={()=>pick(j)}>{name} · {file}:{line}</Button></li>)}</ol>
        {row[3]!=null && <pre className="overflow-auto rounded-lg bg-code-bg p-2">{row[3]}</pre>}</>:
      spec.kind==='simulation'?<><Slider ariaLabel={table.columns[0]} min={0} max={Math.max(1,table.rows.length-1)} value={i} aria-valuetext={String(row[0])} disabled={table.rows.length<2} onValueChange={pick}/>
        <dl className="grid gap-2 sm:grid-cols-2">{row.map((v,j)=><div key={j}><dt className="text-xs text-text-muted">{table.columns[j]}</dt><dd className="text-lg tabular-nums">{v??'—'}</dd></div>)}</dl></>:
      <><Suspense fallback={<p role="status">正在加载图表…</p>}><Chart title={title} height={height} spec={spec} table={plotted} selected={plotted.rows.indexOf(row)} hidden={view.hidden} onLegend={hidden=>update({hidden})} onSelect={n=>pick(table.rows.indexOf(plotted.rows[n]!))}/></Suspense>
        <p data-slot="visual-selection" className="text-sm text-text-muted">选中：{row.join(' · ')}</p>
        <Collapsible><CollapsibleTrigger render={<Button size="sm" variant="ghost"/>}>查看数据表</CollapsibleTrigger><CollapsiblePanel>{data}</CollapsiblePanel></Collapsible></>}
    {spec.kind==='ranking' && plotted.rows.length<table.rows.length && <Button variant="ghost" size="sm" onClick={()=>update({limit:limit+step})}>显示更多排名</Button>}
    {row && spec.followUp && onFollowUp && !readOnly && <div className="flex flex-wrap items-center gap-2">
      {spec.kind!=='simulation' && <NativeSelect aria-label="追问选区" value={i} onChange={e=>pick(Number(e.target.value))}>{table.rows.map((v,n)=><option key={n} value={n}>{String(v[0]??'—')}</option>)}</NativeSelect>}
      <Button size="sm" onClick={()=>onFollowUp([spec.followUp,title,...(group!==''?[spec.filterColumn+' = '+groups[Number(group)]]:[]),...row.map((v,n)=>table.columns[n]+' = '+String(v??'—'))].join('\n').slice(0,4096))}>按当前选区追问</Button></div>}
    {saveFailed && <small role="status">无法保存此视图偏好</small>}
    {!!details?.length && <dl className="grid gap-1">{details.map(([label,v],j)=><div key={j}><dt>{label}</dt><dd>{String(v??'—')}</dd></div>)}</dl>}
  </section>;
}
