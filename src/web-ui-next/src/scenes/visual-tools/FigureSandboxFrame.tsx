import {useCallback,useEffect,useLayoutEffect,useMemo,useReducer,useRef,useState} from 'react';
import {Button,Collapsible,CollapsiblePanel,CollapsibleTrigger} from '@/ui/primitives';
import {restoreFigureState,saveFigureState,type FigureStateSnapshot} from '@/domains/visual-tools/figure/stateStorage';
import {originKey,validOrigin,type VisualOrigin,withinBytes} from '@/domains/visual-tools/scope';
import {buildFigureDocument,figureStyle} from '@/domains/visual-tools/figure/frameDocument';
import {acceptFigurePort,decodeFigureMessage,MAX_MESSAGE} from '@/domains/visual-tools/figure/protocol';
import {initialPresentation,presentationGlobals,reducePresentation} from '@/domains/visual-tools/figure/presentation';
import type {ResourceApi,BoundValue} from '@/domains/visual-tools/liveResource';
import {useVisualPalette} from './useVisualPalette';
import {useVisualTask} from './useVisualTask';
import {FigureWorkbench} from './FigureWorkbench';

export interface FigureSandboxFrameProps {
  source:string; title:string; origin:VisualOrigin;
  placement?:'inline'|'main'|'right'|'inspection';
  initialState?:FigureStateSnapshot; bindings?:Record<string,unknown>;
  /** Supplied only by the scoped historical receipt reader. Never passed into the guest. */
  loadBindings?:()=>Promise<Record<string,unknown>>;
  resourceApi?:ResourceApi;
  onSaveState?:(origin:VisualOrigin,state:unknown,signal:AbortSignal)=>Promise<void>;
  onFollowUp?:(origin:VisualOrigin,prompt:string)=>void;
  onOpenExternal?:(origin:VisualOrigin,url:string)=>void;
  onOpenMain?:(origin:VisualOrigin)=>void;
  /** Scoped local evidence, not proof that an Electron/daemon inspected or persisted this version. */
  inspectionId?:string; onInspection?:(origin:VisualOrigin,id:string,issue:string|null)=>void;
}
type Prepared=Awaited<ReturnType<typeof buildFigureDocument>>;
type Intent={type:'follow-up';prompt:string}|{type:'external-link';href:string};

function Mounted({prepared,props,retry}:{prepared:Prepared;props:FigureSandboxFrameProps;retry:()=>void}){
  const frame=useRef<HTMLIFrameElement>(null),port=useRef<MessagePort|null>(null);
  const latest=useRef(props);latest.current=props;
  const readOnly=props.placement==='right'||props.placement==='inspection';
  const [height,resize]=useState(280),[intent,propose]=useState<Intent|null>(null);
  const [connected,connect]=useState(false),[issue,setIssue]=useState(''),[notice,report]=useState('');
  const [presentation,apply]=useReducer(reducePresentation,initialPresentation);
  const [live,setLive]=useState<string[]>([]),sawLive=useRef(false);
  const skin=useVisualPalette(),currentSkin=useRef(skin);currentSkin.current=skin;
  const globals=useMemo(()=>presentationGlobals(presentation,!readOnly),[presentation,readOnly]);

  useLayoutEffect(()=>{
    const node=frame.current!,controller=new AbortController(),{signal}=controller;
    const {origin,inspectionId}=latest.current;
    let inspection:MessagePort|null=null,writing=false,seq=0,inspected=false;
    function finish(problem:string|null){
      if(signal.aborted||inspected)return;
      inspected=true;setIssue(problem??'');
      if(inspectionId)latest.current.onInspection?.(origin,inspectionId,problem);
    }
    const timer=setTimeout(()=>finish(port.current?'图形检查超时':'隔离视图未响应'),12000);
    function message(e:MessageEvent){
      const ready=acceptFigurePort(e,node,prepared.nonce,'visual-ready');
      if(ready){
        if(port.current){ready.close();return;}
        port.current=ready;connect(true);
        ready.onmessage=async ev=>{
          if(signal.aborted||ev.ports.length)return;
          const msg=decodeFigureMessage(ev.data);if(!msg)return;
          switch(msg.type){
            case 'height':resize(Math.min(960,Math.max(120,Math.ceil(msg.height))));break;
            case 'presentation':
              if(!readOnly||msg.event.op==='labels'||msg.event.op==='sources')apply(msg.event);
              break;
            case 'follow-up':if(!readOnly && latest.current.onFollowUp)propose(msg);break;
            case 'external-link':if(!readOnly && latest.current.onOpenExternal)propose(msg);break;
            case 'state':{
              let ok=false;
              // Live read bytes must not become a durable Figure snapshot.
              if(!readOnly && !sawLive.current && !writing && msg.id>seq){
                seq=msg.id;writing=true;
                try{await (latest.current.onSaveState??saveFigureState)(origin,msg.value,signal);ok=true;}
                catch{if(!signal.aborted)report('图形状态未保存');}
                finally{writing=false;}
              }
              if(!signal.aborted)ready.postMessage({type:'state-result',id:msg.id,ok});
            }
          }
        };
        ready.postMessage({type:'theme',style:figureStyle(currentSkin.current)});
        return;
      }
      const receipt=acceptFigurePort(e,node,prepared.nonce,'visual-inspect');
      if(!receipt)return;
      if(inspection||inspected){receipt.close();return;}
      inspection=receipt;
      receipt.onmessage=ev=>{
        if(ev.ports.length || !(ev.data===null || typeof ev.data==='string' && withinBytes(ev.data,1024)))return;
        clearTimeout(timer);finish(ev.data);receipt.close();
      };
      receipt.postMessage({replay:true});
    }
    window.addEventListener('message',message);node.srcdoc=prepared.srcdoc;
    return ()=>{
      controller.abort();clearTimeout(timer);window.removeEventListener('message',message);
      port.current?.close();port.current=null;inspection?.close();
    };
  },[prepared,readOnly]);
  useLayoutEffect(()=>{port.current?.postMessage({type:'theme',style:figureStyle(skin)});},[skin]);
  useLayoutEffect(()=>{
    if(connected && withinBytes(JSON.stringify(globals),MAX_MESSAGE))port.current?.postMessage({type:'presentation',globals});
  },[connected,globals]);
  const {origin,resourceApi}=props;
  const allowedApi=!readOnly && resourceApi?.lease.ownerId===origin.ownerId && resourceApi.lease.workspaceId===origin.workspaceId?resourceApi:undefined;
  const deliver=(name:string,entry:BoundValue|null)=>{
    if(!port.current||readOnly||!Object.hasOwn(prepared.declarations,name))return;
    if(entry){
      if(!allowedApi||latest.current.resourceApi!==allowedApi || allowedApi.lease.signal.aborted)return;
      allowedApi.lease.assertCurrent();sawLive.current=true;
      setLive(rows=>rows.includes(name)?rows:[...rows,name]);
      port.current.postMessage({type:'resource',name,entry});
    }else{
      setLive(rows=>rows.filter(k=>k!==name));port.current.postMessage({type:'resource-reset',name});
    }
  };
  return <div data-slot="figure-sandbox" className="grid min-w-0 gap-2">
    <iframe ref={frame} data-slot="figure-frame" title={props.title} sandbox="allow-scripts" referrerPolicy="no-referrer"
      inert={readOnly} tabIndex={readOnly?-1:0}
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'"
      className="w-full rounded-lg border border-border bg-surface" style={{height}}/>
    {!connected && !issue && <p role="status">正在启动隔离视图…</p>}
    {issue && <div><p role="status">图形检查：{issue}</p><Button size="sm" variant="ghost" onClick={retry}>重新打开图形</Button></div>}
    {notice && <p role="status">{notice}</p>}
    {sawLive.current && <small>此预览已接收实时资源；不会将其状态写回历史快照。</small>}
    {readOnly && <div className="flex flex-wrap items-center gap-2"><small>只读预览</small>
      {props.onOpenMain && <Button size="sm" onClick={()=>props.onOpenMain?.(origin)}>在主面板打开</Button>}</div>}
    {connected && <FigureWorkbench state={presentation} dispatch={apply} declarations={prepared.declarations}
      available={[...prepared.available,...live]} editable={!readOnly} title={props.title} resourceApi={allowedApi} deliver={deliver}
      dashboard={/<(?:experimental-)?dash-[a-z-]+\b|data-dashboard-/.test(props.source)}
      follow={!readOnly && props.onFollowUp?prompt=>props.onFollowUp?.(origin,prompt):undefined}/>}
    {intent && !readOnly && <div className="grid gap-1">
      <p className="break-words">{intent.type==='follow-up'?intent.prompt:intent.href}</p>
      <Button size="sm" onClick={()=>{
        if(intent.type==='follow-up')props.onFollowUp?.(origin,intent.prompt);
        else props.onOpenExternal?.(origin,intent.href);
        propose(null);
      }}>{intent.type==='follow-up'?'将以上内容用于追问':'打开以上外部链接'}</Button>
      <Button size="sm" variant="ghost" onClick={()=>propose(null)}>忽略</Button></div>}
    <Collapsible><CollapsibleTrigger render={<Button variant="ghost" size="sm"/>}>查看图形源码</CollapsibleTrigger>
      <CollapsiblePanel><pre tabIndex={0} className="flint-focus max-h-72 overflow-auto rounded-lg bg-code-bg p-2 text-sm">{props.source}</pre></CollapsiblePanel></Collapsible>
  </div>;
}

function FrameForOrigin({props,retry}:{props:FigureSandboxFrameProps;retry:()=>void}){
  const skin=useVisualPalette(),latest=useRef(props);latest.current=props;
  // A save acknowledgement, palette update or fresh wrapper DTO must not run the
  // authored program again. Retry explicitly reopens the immutable historical origin.
  const [initial]=useState(()=>({skin,state:restoreFigureState(props.origin,props.initialState),
    bindings:props.bindings,loadBindings:props.loadBindings}));
  const result=useVisualTask(useCallback(async(signal:AbortSignal)=>buildFigureDocument(props.source,initial.state,
    initial.loadBindings?await initial.loadBindings():initial.bindings,initial.skin,signal),[props.source,initial]));
  const error=result.status==='error'?result.error:undefined;
  useEffect(()=>{
    const {origin,inspectionId,onInspection}=latest.current;
    if(error && inspectionId)onInspection?.(origin,inspectionId,error);
  },[error]);
  if(result.status==='ready')return <Mounted key={result.value.nonce} prepared={result.value} props={props} retry={retry}/>;
  return <div><p role="status">{error??'正在准备离线图形…'}</p>{error && <Button size="sm" onClick={retry}>重试</Button>}</div>;
}
export function FigureSandboxFrame(props:FigureSandboxFrameProps){
  const [attempt,setAttempt]=useState(0);
  if(!validOrigin(props.origin))return <p role="status">缺少图形来源</p>;
  return <FrameForOrigin key={JSON.stringify([originKey(props.origin),props.placement,props.inspectionId,attempt])}
    props={props} retry={()=>setAttempt(n=>n+1)}/>;
}
