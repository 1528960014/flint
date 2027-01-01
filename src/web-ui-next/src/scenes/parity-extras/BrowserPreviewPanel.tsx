import { useEffect, useState } from 'react';
import { bindLocalOwner, previews } from '@/domains/parity-extras/localOwner';
import { Button, Input } from '@/ui';

export function BrowserPreviewPanel({workspaceId}: {workspaceId:string}) {
  const [draft,setDraft]=useState(''),[address,open]=useState(''),[nonce,retry]=useState(0),[frame,paint]=useState(''),[error,fail]=useState('');
  useEffect(()=>{
    let live=true;
    const active=()=>live;
    paint('');fail('');
    if (!address) return;
    let socket:WebSocket|undefined, release:(()=>Promise<void>)|undefined;
    const close=()=>{const owned=release;release=undefined; socket?.close();void owned?.().catch(()=>console.warn('[preview] Browser release was not confirmed'));};
    function lost(message:string){if(active()){live=false;close();paint('');fail(message);}}
    void Promise.resolve().then(async()=>{
      if (!active()) return;
      const owner=bindLocalOwner(workspaceId,active), resource=await previews.browser(owner,address);
      if (!active()) {await resource.release();return;}
      release=resource.release;
      const ws=socket=new WebSocket(resource.url);let id=0;
      const send=(method:string,params:object)=>ws.send(JSON.stringify({id:++id,method,params}));
      ws.onopen=()=>{
        if(!active())return;
        send('Page.enable',{});
        send('Page.navigate',{url:address});
        send('Page.startScreencast',{format:'jpeg',quality:72,maxWidth:1440,maxHeight:900});
      };
      ws.onmessage=event=>{
        if(!active())return;
        try {
          owner.assertCurrent();
          if(typeof event.data!=='string'||event.data.length>6*1024*1024)throw Error('实时帧过大');
          const msg=JSON.parse(event.data);
          if(msg.error)throw Error('宿主拒绝实时视图');
          if(msg.method==='Page.screencastFrame'){
            if(!Number.isSafeInteger(msg.params?.sessionId)||typeof msg.params?.data!=='string')throw Error('无效的实时帧');
            paint('data:image/jpeg;base64,'+msg.params.data);send('Page.screencastFrameAck',{sessionId:msg.params.sessionId});
          }
        }catch(e){lost(String(e));}
      };
      ws.onerror=ws.onclose=()=>lost('实时视图已断开，请重新打开。');
    }).catch(e=>lost(String(e)));
    return ()=>{live=false;close();};
  },[workspaceId,address,nonce]);
  return <section data-slot="browser-preview" className="grid gap-3">
    <h2 className="text-lg font-semibold">指纹浏览器 · 只读实时视图</h2>
    <form className="flex gap-2" onSubmit={e=>{e.preventDefault();open(draft.trim());retry(n=>n+1);}}>
      <Input type="url" required aria-label="网页地址" value={draft} onChange={e=>setDraft(e.target.value)} placeholder="https://…"/>
      <Button type="submit" disabled={!draft || (draft===address && !error)}>打开</Button></form>
    {address && <Button onClick={()=>open('')}>关闭并回收目标</Button>}
    {error?<p role="alert">{error}</p>:frame?<img src={frame} alt="隔离浏览器当前页面的实时画面" className="max-w-full"/>:
      address && <p role="status">正在等待首帧…</p>}
  </section>;
}
