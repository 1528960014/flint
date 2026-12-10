import { useEffect, useState } from 'react';
import { bindLocalOwner, previews } from '@/domains/parity-extras/localOwner';
import { Button, ErrorCard } from '@/ui';

export function HtmlPreviewPanel({workspaceId,path}: {workspaceId:string;path:string}) {
  const [src,setSrc]=useState(''),[error,fail]=useState(''),[attempt,retry]=useState(0);
  useEffect(()=>{
    let active=true, release:(()=>Promise<void>)|undefined;
    setSrc(''); fail('');
    // StrictMode effect replay must not allocate two preview sessions.
    void Promise.resolve().then(async()=>{
      if (!active) return;
      const owner=bindLocalOwner(workspaceId,()=>active);
      const resource=await previews.html(owner,path);
      if (!active) { await resource.release(); return; }
      release=resource.release;setSrc(resource.url);
    }).catch(e=>{if(active)fail(String(e));});
    return ()=>{active=false;void release?.().catch(()=>console.warn('[preview] HTML release was not confirmed'));};
  },[workspaceId,path,attempt]);
  return error ? <ErrorCard title="隔离预览不可用" detail={error} action={<Button onClick={()=>retry(n=>n+1)}>重试</Button>}/> :
    src ? <iframe title={'HTML 只读预览：'+path} sandbox="" referrerPolicy="no-referrer" src={src} className="h-full w-full border-0" /> :
      <p role="status">正在打开隔离预览…</p>;
}
