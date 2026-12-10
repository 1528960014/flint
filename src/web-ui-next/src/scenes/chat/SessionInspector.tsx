import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Checkbox, Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, NativeSelect, Tabs, TabsList, TabsPanel, TabsTrigger, Textarea } from '@/ui';
import { bindInspector, type Inspector } from '@/domains/parity-extras/sessionInspector';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';

const tabs={turn:'回合与思考',btw:'Btw 侧问',trajectory:'轨迹',usage:'会话用量',commands:'后台命令',image:'导出长图'} as const;
type Props={workspaceId:string;sessionId:string;turnId:string;itemId:string;trigger:HTMLElement;onClose():void};

function ReadPanel<T>({read,render}:{read:(signal:AbortSignal)=>Promise<T>;render:(v:T)=>React.ReactNode}) {
  const [value,set]=useState<T>(),[error,fail]=useState(''),[nonce,refresh]=useState(0);
  useEffect(()=>{const c=new AbortController();fail('');set(undefined);
    void read(c.signal).then(v=>{if(!c.signal.aborted)set(v);}).catch(e=>{if(!c.signal.aborted)fail(String(e));});
    return ()=>c.abort();},[read,nonce]);
  return <div className="grid gap-2">{error?<p role="alert">{error}</p>:value===undefined?<p role="status">正在读取…</p>:render(value)}
    <Button size="sm" variant="ghost" onClick={()=>refresh(n=>n+1)}>重新读取</Button></div>;
}

function Trajectory({api,turnId}:{api:Inspector;turnId:string}) {
  const [offset,set]=useState(0);
  const read=useCallback((s:AbortSignal)=>api.trajectory(turnId,offset,s),[api,turnId,offset]);
  return <ReadPanel read={read} render={p=><><ol className="space-y-2">{p.nodes.map(n=><li key={n.kind+':'+n.id}>
    <strong>{n.kind} · {n.label || n.status}</strong><p className="whitespace-pre-wrap break-words">{n.preview}</p></li>)}</ol>
    {offset>0 && <Button onClick={()=>set(0)}>回到开头</Button>}
    {typeof p.nextNodeOffset==='number' && p.nextNodeOffset>offset && <Button onClick={()=>set(p.nextNodeOffset!)}>更多节点</Button>}</>}/>;
}
function Commands({api}:{api:Inspector}) {
  const [id,select]=useState<number>();
  return <ReadPanel read={api.activities} render={rows=>{
    const row=rows.find(r=>r.execSessionId===id);
    return <><NativeSelect aria-label="本会话后台命令" value={id??''} onChange={e=>select(e.target.value?+e.target.value:undefined)}>
      <option value="">选择命令（{rows.length}）</option>{rows.map(r=><option key={r.execSessionId} value={r.execSessionId}>{r.command}</option>)}</NativeSelect>
      {row && <CommandOutput key={row.execSessionId+':'+row.startedAt} api={api} row={row}/>}
      <Button size="sm" disabled>停止进程</Button><small>当前宿主只更新活动账本，没有进程退出回执。</small></>;
  }}/>;
}
type Activity=Awaited<ReturnType<Inspector['activities']>>[number];
function CommandOutput({api,row}:{api:Inspector;row:Activity}) {
  const read=useCallback((s:AbortSignal)=>api.output(row,undefined,s),[api,row]);
  return <ReadPanel read={read} render={r=>{
    const log=r.reset && typeof r.snapshot==='string'?r.snapshot:r.chunks.join('');
    return <><p>{r.metadata.status} · 游标 {r.cursor}</p>{log.length>65536 && <small>仅展示最新 64 Ki 个字符。</small>}
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all bg-code-bg p-2">{log.slice(-65536) || '暂无输出'}</pre></>;
  }}/>;
}

function SideQuestion({api,turnId}:{api:Inspector;turnId:string}) {
  const [question,edit]=useState(''),[answer,show]=useState(''),[status,note]=useState(''),[error,fail]=useState(''),[busy,lock]=useState(false);
  const request=useRef<ReturnType<Inspector['btw']>|null>(null);
  useEffect(()=>()=>{const owned=request.current;request.current=null;void owned?.dispose().catch(()=>console.warn('[btw] cancel not confirmed'));},[]);
  async function ask(){
    if(busy || !question.trim())return;lock(true);fail('');show('');note('等待子会话');
    let mine:ReturnType<Inspector['btw']>|undefined;
    try{
      await request.current?.dispose();
      api.check();
      mine=api.btw(turnId,question,e=>{
        if(e.type==='text'){show(s=>s+e.text);note('子会话正在回复');return;}
        if(e.type==='complete' && e.text)show(e.text);
        if(e.type==='failed')fail(e.text || '侧问失败');
        note(e.type==='complete'?'侧问结束':e.type==='cancelled'?'已收到取消事件':'');lock(false);
      });request.current=mine;await mine.ready;
    }catch(e){if(!mine || request.current===mine){fail(String(e));lock(false);note('');}}
  }
  return <section data-slot="side-question" className="grid gap-2">
    <label>针对当前回合侧问<Textarea value={question} disabled={busy} onChange={e=>edit(e.target.value)}/></label>
    <small>独立子会话，不发送到主对话；离开此页会请求取消还在运行的侧问。</small>
    <div className="flex gap-2"><Button size="sm" disabled={busy || !question.trim()} onClick={()=>void ask()}>发送侧问</Button>
      <Button size="sm" variant="ghost" disabled={!busy} onClick={()=>{note('已请求取消，等待宿主事件');void request.current?.cancel().catch(e=>fail(String(e)));}}>取消侧问</Button></div>
    {status && <p role="status">{status}</p>}{error && <p role="alert">{error}</p>}
    <p className="whitespace-pre-wrap break-words">{answer}</p></section>;
}

function ImageExport({api}:{api:Inspector}) {
  const [thinking,setThinking]=useState(false),[busy,setBusy]=useState(false),[status,note]=useState(''),[error,fail]=useState('');
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function save(){
    if(request.current)return;
    const c=request.current=new AbortController();setBusy(true);note('');fail('');
    try{
      const view=await api.fullView(c.signal);c.signal.throwIfAborted();
      const {renderTranscript}=await import('./transcriptImage');
      const bytes=await renderTranscript(view,thinking,c.signal);c.signal.throwIfAborted();api.check();
      note(await api.saveImage(bytes)?'已保存完整会话文字长图':'已取消保存');
    }catch(e){if(!c.signal.aborted)fail(String(e));}
    finally{request.current=null;setBusy(false);}
  }
  return <section data-slot="conversation-export" className="grid gap-3">
    <p>导出所有已落盘回合的正文、工具名称与状态。不执行图表或嵌入外部附件。长图仅保存到观看设备。</p>
    <label><Checkbox checked={thinking} disabled={busy} onCheckedChange={v=>setThinking(!!v)}/> 包含思考记录</label>
    <Button size="sm" disabled={busy} onClick={()=>void save()}>{busy?'正在导出…':'生成 PNG 并另存为…'}</Button>
    {status && <p role="status">{status}</p>}{error && <p role="alert">{error}</p>}</section>;
}

export default function SessionInspector({workspaceId,sessionId,turnId,itemId,trigger,onClose}:Props) {
  const [tab,select]=useState<keyof typeof tabs>('turn'),[api,setApi]=useState<Inspector>(),[error,fail]=useState('');
  useLayoutEffect(()=>{let active=true;
    try {setApi(bindInspector(workspaceId,sessionId,()=>active));fail('');}catch(e){setApi(undefined);fail(String(e));}
    return ()=>{active=false;};},[workspaceId,sessionId]);
  const turn=useChatStreamStore(s=>s.turnsById[turnId]),rounds=useChatStreamStore(s=>s.roundsById),items=useChatStreamStore(s=>s.itemsById);
  return <Dialog open onOpenChange={open=>{if(!open)onClose();}}><DialogContent className="max-w-2xl space-y-3 p-4" finalFocus={()=>trigger.isConnected ? trigger : undefined}>
    <div className="flex items-center justify-between"><DialogTitle>回合详情</DialogTitle><DialogClose render={<Button size="sm" variant="ghost"/>}>关闭</DialogClose></div>
    <DialogDescription className="truncate">当前会话 · {turnId}</DialogDescription>
    {error?<p role="alert">{error}</p>:api && <Tabs value={tab} onValueChange={v=>{if(typeof v==='string' && Object.hasOwn(tabs,v))select(v as keyof typeof tabs);}}>
      <TabsList className="flex flex-wrap" aria-label="会话检查器">{Object.entries(tabs).map(([k,label])=><TabsTrigger key={k} value={k}>{label}</TabsTrigger>)}</TabsList>
      <TabsPanel key={tab} value={tab} className="mt-3 max-h-[60vh] overflow-y-auto text-sm">
        {tab==='turn' && turn?.sessionId===sessionId && <><p className="whitespace-pre-wrap">{items[itemId]?.text}</p>
          {turn.roundIds.flatMap(r=>rounds[r]?.itemIds ?? []).map(id=>items[id]).filter((i):i is NonNullable<typeof i>=>i?.kind==='thinking').map(i=>
            <section className="mt-2" key={i.itemId}><h3 className="font-semibold">思考记录</h3><p className="whitespace-pre-wrap">{i.text}</p></section>)}</>}
        {tab==='trajectory' && <Trajectory api={api} turnId={turnId}/>}
        {tab==='usage' && <ReadPanel read={api.usage} render={r=><p>{r.scope.turnCount} 回合 · {r.tokens.totalTokens??'未知'} Tokens · 覆盖 {r.coverage.level}</p>}/>}
        {tab==='commands' && <Commands api={api}/>}
        {tab==='btw' && <SideQuestion api={api} turnId={turnId}/>}
        {tab==='image' && <ImageExport api={api}/>}
      </TabsPanel></Tabs>}
  </DialogContent></Dialog>;
}
