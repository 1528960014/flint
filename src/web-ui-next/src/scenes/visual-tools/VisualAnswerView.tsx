import {lazy,Suspense,useCallback,useMemo,useState} from 'react';
import {Card,CardHeader,CardTitle,CardContent,NativeSelect,Badge} from '@/ui/primitives';
import {openVisualDocument} from '@/domains/visual-tools/visual/openDocument';
import {resolveVisualSnapshot,type VisualHistory,type VisualReference} from '@/domains/visual-tools/visual/writeSnapshot';
import {originKey} from '@/domains/visual-tools/scope';
import type {VisualDocument} from '@/domains/visual-tools/visual/document';
import type {FigureSandboxFrameProps} from './FigureSandboxFrame';
import {StaticDocument} from './StaticDocument';
import {useReaderView} from './useReaderView';
import {useVisualTask} from './useVisualTask';
const Figure=lazy(()=>import('./FigureSandboxFrame').then(m=>({default:m.FigureSandboxFrame})));
const Spec=lazy(()=>import('./VisualSpecView').then(m=>({default:m.VisualSpecView})));
const Widget=lazy(()=>import('./WidgetDocument').then(m=>({default:m.WidgetDocument})));

export interface VisualAnswerViewProps {reference:VisualReference;history?:VisualHistory;title?:string;
  placement?:FigureSandboxFrameProps['placement'];onFollowUp?:FigureSandboxFrameProps['onFollowUp'];
  figure?:Pick<FigureSandboxFrameProps,'resourceApi'|'initialState'|'placement'|'onSaveState'|'onFollowUp'|'onOpenExternal'|'onOpenMain'|'inspectionId'|'onInspection'>}
function Comparison({doc,preferenceKey,readOnly,onFollowUp}:{doc:Extract<VisualDocument,{kind:'charts'}>;preferenceKey:string;readOnly:boolean;onFollowUp?:(prompt:string)=>void}){
  const {view,update}=useReaderView(preferenceKey,readOnly),[selection,pick]=useState<string>();
  const group=view.group;
  const result=useVisualTask(useCallback(async()=>{
    if(!doc.filter||group==='')return doc.charts;
    const {parseBoundChart}=await import('@/domains/visual-tools/visual/document');
    return doc.filter.configs.map(config=>parseBoundChart(config,{field:doc.filter!.field,value:doc.filter!.groups[Number(group)]!}));
  },[doc,group]));
  return <div className="grid gap-3">
    {doc.filter && <NativeSelect aria-label={doc.filter.field} value={group} onChange={e=>{update({group:e.target.value});pick(undefined);}}><option value="">全部</option>
      {doc.filter.groups.map((g,i)=><option key={g} value={String(i)}>{g}</option>)}</NativeSelect>}
    {result.status==='ready'?result.value.map(c=><section key={c.id}>{c.showHeader!==false && <h4 className="font-medium">{c.title}</h4>}{c.description&&<p>{c.description}</p>}
      {c.empty?<p>此分组没有数据</p>:<Spec title={c.title??doc.title} spec={c.spec} height={c.height} selection={selection} onSelect={pick} preferenceKey={JSON.stringify([preferenceKey,c.id,group])} readOnly={readOnly} onFollowUp={onFollowUp}/>} {c.summary&&<p>{c.summary}</p>}</section>):
      <p role="status">{result.status==='error'?result.error:'正在读取图表…'}</p>}
  </div>;
}
function DocumentView({source,title,uri,...figure}:FigureSandboxFrameProps & {uri:string}){
  const result=useVisualTask(useCallback((signal:AbortSignal)=>openVisualDocument(source,uri,signal),[source,uri]));
  if(result.status!=='ready')return <p role="status">{result.status==='error'?result.error:'正在读取回合快照…'}</p>;
  const doc=result.value,readOnly=figure.placement==='right' || figure.placement==='inspection',preferenceKey=originKey(figure.origin);
  const onFollowUp=!readOnly && figure.onFollowUp?(prompt:string)=>figure.onFollowUp?.(figure.origin,prompt):undefined;
  return <Card variant="outlined" data-slot="visual-answer"><CardHeader><Badge tone="info">回合快照</Badge><CardTitle>{'title' in doc?doc.title:title}</CardTitle></CardHeader>
    <CardContent><Suspense fallback={<p role="status">正在打开视图…</p>}>
      {doc.kind==='figure'?<Figure {...figure} title={title} source={source}/>:doc.kind==='invalid'?<p role="status">不支持或损坏的可视化文档</p>:
      doc.kind==='static'?<StaticDocument html={doc.html} title={title} readOnly={readOnly}/>:doc.kind==='widget'?<Widget widget={doc.widget} title={doc.title} readOnly={readOnly} onFollowUp={onFollowUp}/>:
      doc.kind==='charts'?<Comparison doc={doc} preferenceKey={preferenceKey} readOnly={readOnly} onFollowUp={onFollowUp}/>:<Spec title={doc.title} spec={doc.spec} preferenceKey={preferenceKey} readOnly={readOnly} onFollowUp={onFollowUp}/>}
    </Suspense></CardContent></Card>;
}
export function VisualAnswerView({reference,history,title='可视化',figure,placement,onFollowUp}:VisualAnswerViewProps){
  const snap=useMemo(()=>resolveVisualSnapshot(reference,history),[reference,history]);
  return snap.status==='ready'?<DocumentView key={originKey(snap.origin)} {...figure} placement={placement??figure?.placement} onFollowUp={onFollowUp??figure?.onFollowUp} source={snap.source} title={title} uri={reference.uri} origin={snap.origin} bindings={snap.bindings} loadBindings={snap.loadBindings}/>:
    <p data-slot="visual-unavailable" role="status">{snap.status==='expired'?'回合快照已过期或不完整':'未找到此回合的可视化快照'}</p>;
}
