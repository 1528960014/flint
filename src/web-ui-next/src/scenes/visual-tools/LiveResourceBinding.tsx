import {useEffect,useRef,useState} from 'react';
import {Button,NativeSelect} from '@/ui/primitives';
import {LiveResourceReader,type BoundValue,type ResourceApi,type ResourceServer,type ResourceDescriptor} from '@/domains/visual-tools/liveResource';
import {errorText} from '@/domains/visual-tools/scope';

export interface LiveResourceBindingProps {api:ResourceApi; format:'json'|'file'; intervalSeconds?:number; label?:string; onClear?:()=>void; onData:(value:BoundValue)=>void}
export function LiveResourceBinding({api,format,intervalSeconds,label,onData,onClear}:LiveResourceBindingProps){
  const reader=useRef<LiveResourceReader|null>(null), generation=useRef(0), root=useRef<HTMLFieldSetElement>(null);
  const [servers,setServers]=useState<ResourceServer[]>([]), [resources,setResources]=useState<ResourceDescriptor[]>([]);
  const [id,server]=useState(''), [uri,select]=useState(''), [status,report]=useState('尚未连接');
  const receive=useRef(onData),clear=useRef(onClear); receive.current=onData;clear.current=onClear;
  useEffect(()=>{
    const current=new LiveResourceReader(api,format);reader.current=current;
    const invalidate=()=>{generation.current++;};
    const reset=()=>{invalidate();current.cancel();setServers([]);setResources([]);server('');select('');report(api.lease.signal.aborted?'连接已取消':'尚未连接');};
    reset(); api.lease.signal.addEventListener('abort',reset);
    return ()=>{invalidate();reader.current=null;current.close();api.lease.signal.removeEventListener('abort',reset);};
  },[api,format]);
  async function run(work:(r:LiveResourceReader)=>Promise<()=>void>){
    const r=reader.current, seq=++generation.current; if(!r)return;
    report('正在读取…');
    try {const apply=await work(r); if(seq===generation.current && !api.lease.signal.aborted){api.lease.assertCurrent();apply();}}
    catch(e){if(seq===generation.current && !api.lease.signal.aborted) report(errorText(e));}
  }
  useEffect(()=>{
    if(!uri || !id || !reader.current)return;
    const current=reader.current;let active=true, timer:ReturnType<typeof setTimeout>|undefined, last:string|undefined;
    let pending:AbortController|undefined;
    let visible=typeof IntersectionObserver==='undefined';
    const stop=()=>{clearTimeout(timer);pending?.abort();};
    async function read(){
      stop(); if(!visible || !active || document.hidden || api.lease.signal.aborted)return;
      pending=new AbortController();
      try {const data=await current.read(uri,pending.signal);
        if(!visible || !active || document.hidden || api.lease.signal.aborted)return;
        api.lease.assertCurrent();const serialized=JSON.stringify(data);
        if(serialized!==last){last=serialized;receive.current(data);}report('已读取选中的资源');
      } catch(e){if(!active || document.hidden || api.lease.signal.aborted || (e instanceof DOMException && e.name==='AbortError'))return;last=undefined;clear.current?.();report(errorText(e));}
      if(intervalSeconds && Number.isFinite(intervalSeconds) && active && !api.lease.signal.aborted)
        timer=setTimeout(read,Math.min(86400,Math.max(15,intervalSeconds))*1000);
    }
    const observer=typeof IntersectionObserver==='undefined'?undefined:new IntersectionObserver(entries=>{
      visible=entries.some(e=>e.isIntersecting);void read();
    });
    if(root.current)observer?.observe(root.current);
    void read();document.addEventListener('visibilitychange',read);api.lease.signal.addEventListener('abort',stop);
    return ()=>{active=false;observer?.disconnect();stop();clear.current?.();document.removeEventListener('visibilitychange',read);api.lease.signal.removeEventListener('abort',stop);};
  },[id,uri,api,format,intervalSeconds]);
  return <fieldset ref={root} data-slot="live-resource-binding" className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3">
    <legend className="px-1 text-xs font-medium">只读资源 · {label && label+' · '}{api.lease.control==='peer'?'远端设备':'本机'} · {api.lease.workspaceId}</legend>
    <Button size="sm" disabled={api.lease.signal.aborted} onClick={()=>{select('');server('');setServers([]);setResources([]);
      void run(async r=>{const rows=await r.discover();return ()=>{setServers(rows);report(rows.length?'请选择服务器':'无可用服务器');};});}}>浏览资源</Button>
    {!!servers.length && <NativeSelect aria-label="资源服务器" value={id} onChange={e=>{const v=e.target.value;server(v);select('');setResources([]);
      void run(async r=>{const rows=await r.list(v);return ()=>{setResources(rows);report(rows.length?'请选择资源':'无可用资源');};});}}>
      <option value="" disabled>选择服务器</option>{servers.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</NativeSelect>}
    {!!resources.length && <NativeSelect aria-label="绑定资源" value={uri} onChange={e=>{reader.current?.cancel();select(e.target.value);}}>
      <option value="" disabled>选择资源</option>{resources.map(r=><option key={r.uri} value={r.uri}>{r.name}</option>)}</NativeSelect>}
    <Button size="sm" variant="ghost" onClick={()=>{generation.current++;reader.current?.cancel();select('');report('已取消');}}>取消</Button>
    <small role="status">{status}</small>
  </fieldset>;
}
