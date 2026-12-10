import {lazy,Suspense,useCallback,useMemo,useState,useSyncExternalStore} from 'react';
import {Maximize2,PanelRightOpen} from 'lucide-react';
import {Badge,Button,Card,CardContent,CardHeader,CardTitle,Collapsible,CollapsiblePanel,CollapsibleTrigger} from '@/ui/primitives';
import {libraryFor,preflightGenUIApp} from '@/domains/visual-tools/genui/genUIContract';
import type {GenUIAppDefinition,GenUIAppState} from '@/domains/visual-tools/genui/genUITypes';
import {genUIContentKey,recordedGenUIState} from '@/domains/visual-tools/genui/genUIState';
import {createGenUIReplay,type GenUIReplay,type GenUIStateSnapshot} from '@/domains/visual-tools/genui/replay';
import {resolveGenUIInteractionState,type GenUIInteractionStateInput} from '@/domains/visual-tools/genui/genUIInteractionState';
import {KiB,originKey,validOrigin,errorText,withinBytes,type VisualOrigin} from '@/domains/visual-tools/scope';
import type {GenUIAction,OpenProgram} from '@/domains/visual-tools/genui/genUIOpenUI';
import {useVisualTask} from './useVisualTask';
import {StaticDocument} from './StaticDocument';
import type {CardController} from './genui/OpenCards';
const OpenCards=lazy(()=>import('./genui/OpenCards').then(m=>({default:m.OpenCards})));

type Placement='inline'|'right'|'main';
export interface GenerativeWidgetViewProps{
  app:unknown; origin:VisualOrigin; placement?:Placement; isStreaming?:boolean;
  persistedState?:GenUIStateSnapshot; replay?:GenUIReplay;
  lifecycle?:Omit<GenUIInteractionStateInput,'app'|'isStreaming'|'deliveryAccepted'|'verification'>;
  receipt?:{origin:VisualOrigin;verification:NonNullable<GenUIInteractionStateInput['verification']>};
  onExpand?:(request:{origin:VisualOrigin;app:GenUIAppDefinition;replay:GenUIReplay;placement:'right'|'main'})=>void;
  onAction?:(origin:VisualOrigin,action:GenUIAction,state:GenUIAppState)=>void|Promise<void>;
  onStateChange?:(origin:VisualOrigin,state:GenUIAppState)=>void;
}
function excerpt(input:unknown){try{return (typeof input==='string'?input:JSON.stringify(input,null,2))?.slice(0,65536)??'';}catch{return '无法读取的文档';}}
function Diagnostic({input,reason}:{input:unknown;reason:string}){
  return <Card variant="outlined" data-slot="genui-diagnostic"><CardContent className="grid gap-2"><p role="status">{reason}</p>
    <Collapsible><CollapsibleTrigger render={<Button size="sm" variant="ghost"/>}>查看原始文本</CollapsibleTrigger>
      <CollapsiblePanel><pre tabIndex={0} className="flint-focus max-h-72 overflow-auto rounded-lg bg-code-bg p-3">{excerpt(input)}</pre></CollapsiblePanel></Collapsible>
  </CardContent></Card>;
}
async function prepare(props:Pick<GenerativeWidgetViewProps,'origin'|'app'|'persistedState'|'replay'>){
  const {origin,app:raw,replay}=props;
  if(!validOrigin(origin))throw Error('缺少卡片来源');
  const serialized=typeof raw==='string'?raw:JSON.stringify(raw);
  if(!serialized || !withinBytes(serialized,1024*KiB))throw Error('卡片定义为空或超过上限');
  const app=(typeof raw==='string'?JSON.parse(raw):raw) as GenUIAppDefinition;
  const check=preflightGenUIApp(app);
  if(!check.accepted)throw Error(check.issues.slice(0,4).map(e=>e.path+': '+e.message).join('\n'));
  const lib=libraryFor(app)!;
  const api=app.source.kind==='openui-lang'?await import('@/domains/visual-tools/genui/genUIOpenUI'):null;
  const program:OpenProgram|null=api && app.source.kind==='openui-lang'?await api.compileOpenUI(app.source.content,lib):null;
  if(replay && (replay.key!==originKey(origin) || replay.definitionKey!==genUIContentKey(app)))throw Error('交互状态与此卡片来源或版本不匹配');
  return {app,api,program,replay:replay??createGenUIReplay(origin,app,props.persistedState),readonly:lib.metadata?.readonly===true};
}
type Prepared=Awaited<ReturnType<typeof prepare>>;
const stateLabels={starting:'准备中',streaming:'接收中','data-pending':'等待读取',interactive:'可预览',complete:'已验证送达','delivery-pending':'等待送达回执',degraded:'降级预览',failed:'失败'};
function Interactive({card,props}:{card:Prepared;props:GenerativeWidgetViewProps}){
  const {app,program,api,replay}=card, {origin,placement='inline'}=props;
  const snapshot=useSyncExternalStore(replay.subscribe,replay.getSnapshot,replay.getSnapshot);
  const [error,report]=useState('');
  const tree=useMemo(()=>{try{return {node:program&&api?api.renderOpenUI(program,snapshot.values):null};}catch(e){return {issue:errorText(e)};}},[api,program,snapshot.values]);
  if(tree.issue)return <Diagnostic input={app} reason={tree.issue}/>;
  const receipt=props.receipt;
  const verification=receipt && validOrigin(receipt.origin) && originKey(receipt.origin)===replay.key && receipt.verification.definitionKey===replay.definitionKey &&
    (receipt.verification.appId===undefined||receipt.verification.appId===app.id)?receipt.verification:undefined;
  const phase=resolveGenUIInteractionState({...props.lifecycle,app,verification,deliveryAccepted:false});
  const readonly=placement==='right' || card.readonly || ['degraded','failed','data-pending'].includes(phase);
  const replace=(values:GenUIAppState)=>{replay.replace(values);props.onStateChange?.(origin,replay.getSnapshot().values);};
  const dispatch=props.onAction&&!readonly?(action:GenUIAction)=>{
    try{void Promise.resolve(props.onAction?.(origin,action,replay.getSnapshot().values)).catch(e=>report(errorText(e)));}catch(e){report(errorText(e));}
  }:undefined;
  const controller:CardController={readonly,view:snapshot.view,setView:replay.setView,
    write:(k,v)=>{if(!readonly)try{replace({...replay.getSnapshot().values,[k]:v});report('');}catch(e){report(errorText(e));}},
    run:plan=>{if(readonly || !api || !program)return;
      try{const {values,actions}=api.planAction(plan,program,replay.getSnapshot().values,recordedGenUIState(app));
        if(actions.length && !dispatch)throw Error('宿主未接入此动作');replace(values);report('');for(const a of actions)dispatch?.(a);
      }catch(e){report(errorText(e));}
    },dispatch};
  return <Card variant="outlined" data-slot="generative-widget"><CardHeader><div className="flex flex-wrap items-center gap-2">
    <Badge tone="accent">GenUI</Badge><span className="text-xs text-text-muted">{stateLabels[phase]}{readonly?' · 只读':''}</span></div>
    <CardTitle>{app.title}</CardTitle>{app.description && <p className="text-sm text-text-muted">{app.description}</p>}</CardHeader>
    <CardContent className="grid gap-3">{app.source.kind==='html-document'?<>
      {app.source.script && <small>此静态文档的脚本不会执行。</small>}<StaticDocument html={app.source.html} css={app.source.css} title={app.title} readOnly={readonly}/></>:
      tree.node && <Suspense fallback={<p role="status">正在打开卡片…</p>}><OpenCards node={tree.node} control={controller}/></Suspense>}
      {error && <p role="status">{error}</p>}
      {props.onExpand && <div className="flex flex-wrap justify-end gap-1 border-t border-border pt-2">
        {placement!=='right' && <Button variant="ghost" size="sm" onClick={()=>props.onExpand?.({app,origin,replay,placement:'right'})}><PanelRightOpen size={14}/>侧栏预览</Button>}
        {placement!=='main' && <Button variant="ghost" size="sm" onClick={()=>props.onExpand?.({app,origin,replay,placement:'main'})}><Maximize2 size={14}/>在主面板展开</Button>}
      </div>}
    </CardContent></Card>;
}
function Closed(props:GenerativeWidgetViewProps){
  const {origin,app,persistedState,replay}=props;
  // Origin + definition are keyed at the mount boundary; a fresh host DTO or a
  // state-save acknowledgement must not reset the live card.
  const [initial]=useState(()=>({origin,app,persistedState}));
  const task=useCallback(()=>prepare({...initial,replay}),[initial,replay]);
  const result=useVisualTask(task);
  return result.status==='error'?<Diagnostic input={app} reason={'不能呈现卡片：'+result.error}/>:result.status==='ready'?<Interactive card={result.value} props={props}/>:<p role="status">正在读取卡片定义…</p>;
}
function definitionIdentity(app:unknown){try{return typeof app==='string'?app:genUIContentKey(app);}catch{return 'invalid';}}
export function GenerativeWidgetView(props:GenerativeWidgetViewProps){
  if(!validOrigin(props.origin))return <Diagnostic input={props.app} reason="缺少卡片来源"/>;
  return props.isStreaming?<Diagnostic reason="正在接收卡片源码，尚未启用交互" input={props.app}/>:<Closed key={JSON.stringify([originKey(props.origin),definitionIdentity(props.app)])} {...props}/>;
}
