import { useEffect, useState } from 'react';
import type { Operations, Row } from '@/domains/parity-extras/operations';
import { Button, NativeSelect, Textarea } from '@/ui';
import { Confirm } from './controls';
import { useAction } from './useAction';

export function SnapshotReview({api}: {api:Operations}) {
  const {busy,run,feedback}=useAction();
  const [ops,list]=useState<Row[]>([]),[id,select]=useState(''),[nonce,refresh]=useState(0),[error,fail]=useState('');
  const [detail,setDetail]=useState<{path:string;before:string;after:string;summary:string}>(),[merged,edit]=useState('');
  const op=ops.find(r=>r.operation_id===id);
  useEffect(()=>{let live=true;fail('');void api.snapshotOps().then(v=>{if(live)list(v);}).catch(e=>{if(live)fail(String(e));});return()=>{live=false;};},[api,nonce]);
  useEffect(()=>{let live=true;setDetail(undefined);edit('');if(op)void (async()=>{
    const path=String(op.file_path),v=await api.snapshotFile(path,id);
    if(v.filePath!==path || typeof v.originalContent!=='string'||typeof v.modifiedContent!=='string')throw Error('文件回执不匹配');
    const stats=await api.computeDiff(v.originalContent,v.modifiedContent);
    if(live){edit(v.modifiedContent);setDetail({path,before:v.originalContent,after:v.modifiedContent,summary:'+'+stats.additions+' / −'+stats.deletions});}
  })().catch(e=>{if(live)fail(String(e));});return()=>{live=false;};},[api,id,op]);
  const review=async(decision:'accept'|'reject',file:boolean)=>{
    if(!op||!detail)return;
    const latest=await api.snapshotOps();
    // Both file and operation decisions may clear sibling operations on the same path.
    const keys=(rows:Row[])=>JSON.stringify(rows.filter(r=>r.file_path===op.file_path).map(r=>[r.operation_id,r.status,r.timestamp]));
    if(keys(latest)!==keys(ops))throw Error('审阅后出现了新操作，请刷新再确认');
    // Only decide against inspected bytes. The stock RPC is not an atomic CAS.
    await api.checkSnapshotFile(detail.path,detail.after);
    const ack=await api.review(decision,file?{filePath:detail.path}:{operationId:id});
    if(ack.success!==true)throw Error('宿主未确认审阅结果');
    if((await api.snapshotOps()).some(r=>file?r.file_path===detail.path:r.operation_id===id))throw Error('操作仍在快照账本中');
    select('');refresh(n=>n+1);
  };
  return <section className="grid gap-3" data-slot="snapshot-review"><h2 className="text-lg font-semibold">写操作快照审阅</h2>
    <p className="text-sm text-text-muted">仅审阅当前会话。接受或拒绝不会执行 Git 暂存或对话 Rewind。</p>
    <NativeSelect value={id} disabled={busy} aria-label="选择快照操作" onChange={e=>select(e.target.value)}><option value="">选择记录（{ops.length}）</option>
      {ops.map(r=><option key={String(r.operation_id)} value={String(r.operation_id)}>{String(r.tool_name)} · {String(r.file_path)}</option>)}</NativeSelect>
    {detail&&<><p className="font-mono text-xs">{detail.path} · {detail.summary}</p>
      <div className="grid gap-2 lg:grid-cols-2"><label>操作前<Textarea readOnly rows={12} value={detail.before}/></label>
        <label>合并草稿<Textarea rows={12} value={merged} onChange={e=>edit(e.target.value)}/></label></div>
      <Button disabled={busy} onClick={()=>void run(async()=>{await api.exportMerge(detail.path,merged);})}>合并内容另存为…</Button>
      <div className="flex flex-wrap gap-2">{(['accept','reject'] as const).flatMap(decision=>[false,true].map(file=>
        <Confirm key={decision+file} disabled={busy} label={(decision==='accept'?'接受':'拒绝')+(file?'此文件':'此操作')}
          detail={detail.path+' · '+(decision==='reject'?'可能还原磁盘内容。':'将推进快照基线。')+'同一文件的操作账本可能一并清理。'}
          run={()=>run(()=>review(decision,file),'快照账本已回读')}/>))}</div></>}
    {error&&<p role="alert">{error}</p>}{feedback}<Button disabled={busy} onClick={()=>refresh(n=>n+1)}>重新读取快照</Button></section>;
}
