import { useEffect, useState } from 'react';
import type { Operations, Row } from '@/domains/parity-extras/operations';
import { object } from '@/domains/parity-extras/operations';
import { Button, Input, NativeSelect, Textarea } from '@/ui';
import { Confirm } from './controls';
import { useAction } from './useAction';

type Mode='cron'|'automations'|'items';
export function ScheduledWork({api,mode}:{api:Operations;mode:Mode}) {
  const {busy,run,feedback}=useAction();
  const [list,setList]=useState<Row[]>([]),[version,refresh]=useState(0),[name,setName]=useState(''),[body,setBody]=useState(''),
    [interval,minutes]=useState(60),[hook,path]=useState('/hooks/'),[id,select]=useState(''),[rename,setRename]=useState(''),
    [notes,setNotes]=useState<Row[]>([]),[cursor,more]=useState<string>(),[payload,setPayload]=useState('{}'),[error,fail]=useState('');
  const [secret,setSecret]=useState(''),[scheduleKind,setScheduleKind]=useState('every'),[at,setAt]=useState(''),
    [expr,setExpr]=useState('0 9 * * *'),[tz,setTz]=useState(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const schedule=()=>scheduleKind==='at'?{kind:'at' as const,at:new Date(at).toISOString()}:
    scheduleKind==='cron'?{kind:'cron' as const,expr,tz}:{kind:'every' as const,everyMs:interval*60000};
  const current=list.find(x=>x.id===id);
  const reload=()=>refresh(n=>n+1);
  useEffect(()=>{
    let active=true;fail('');
    void api[mode]().then(v=>{if(active)setList(v);}).catch(e=>{if(active)fail(String(e));});
    return ()=>{active=false;};
  },[api,mode,version]);
  const create=async()=>{
    if(mode==='items')await api.createItem(name,body);
    else if(mode==='cron')await api.createCron(name,body,schedule());
    else {await api.createAutomation(name,body,hook,secret);setSecret('');}
    setName('');setBody('');reload();
  };
  const eventPath=(((current?.trigger as Row)?.event as Row)?.path);
  return <section data-slot="scheduled-work" className="grid gap-4">
    <h2 className="text-lg font-semibold">{{cron:'定时任务',automations:'事件自动化',items:'Items 任务账本'}[mode]}</h2>
    <p className="text-xs text-text-muted">{mode==='items'?'工作区与未绑定的任务。':'仅显示此工作区；新建任务默认停用。'}</p>
    <form className="grid gap-2" onSubmit={e=>{e.preventDefault();void run(create,'已创建');}}>
      <Input aria-label="名称" placeholder="名称" required value={name} onChange={e=>setName(e.target.value)}/>
      <Textarea aria-label={mode==='items'?'完成标准':'执行提示'} required placeholder={mode==='items'?'完成标准':'执行提示'}
        value={body} onChange={e=>setBody(e.target.value)}/>
      {mode==='cron' && <><NativeSelect aria-label="触发类型" value={scheduleKind} onChange={e=>setScheduleKind(e.target.value)}>
        <option value="every">间隔</option><option value="at">一次</option><option value="cron">Cron 与时区</option></NativeSelect>
        {scheduleKind==='at'?<label>本地日期时间<Input type="datetime-local" required value={at} onChange={e=>setAt(e.target.value)}/></label>:
          scheduleKind==='cron'?<><label>Cron 表达式<Input required value={expr} onChange={e=>setExpr(e.target.value)}/></label>
            <label>IANA 时区<Input required value={tz} onChange={e=>setTz(e.target.value)}/></label></>:<label>间隔（分钟）<Input type="number" min={1} max={525600} required value={interval} onChange={e=>minutes(+e.target.value)}/></label>}</>}
      {mode==='automations' && <><label>Webhook 路径<Input value={hook} required pattern="/.+" onChange={e=>path(e.target.value)}/></label>
        <label>Webhook 密钥<Input type="password" autoComplete="new-password" required value={secret} onChange={e=>setSecret(e.target.value)}/></label></>}
      <Button type="submit" disabled={busy || !name.trim() || !body.trim()}>创建</Button>
    </form>
    {mode==='cron' && <Confirm label="启用本机调度器" detail="通知桌面宿主已就绪。现有已启用的定时任务可能开始执行。" run={()=>run(api.ready,'已通知宿主')} />}
    <div className="flex gap-2"><NativeSelect aria-label="选择记录" value={id} onChange={e=>{
      select(e.target.value);setRename('');setNotes([]);more(undefined);
    }} disabled={busy}><option value="">选择记录（{list.length}）</option>{list.map(x=><option key={String(x.id)} value={String(x.id)}>
      {String(x.title??x.name??x.id)}{typeof x.enabled==='boolean'?(x.enabled?' · 已启用':' · 已停用'):''}</option>)}</NativeSelect>
    <Button onClick={reload}>刷新</Button></div>
    {error && <p role="alert">{error}</p>}
    {current && mode==='cron' && <p>调度：{JSON.stringify(current.schedule)} · 最近运行：{String((current.state as Row)?.lastRunStatus ?? '无记录')}</p>}
    {current && mode!=='items' && <>
      <Input aria-label="新名称" value={rename} onChange={e=>setRename(e.target.value)} placeholder={String(current.name)} />
      <div className="flex flex-wrap gap-2"><Button disabled={busy||!rename.trim()} onClick={()=>void run(async()=>{
        if(mode==='cron')await api.updateCron(id,{name:rename});else await api.renameAutomation(id,rename);reload();
      },'名称已更新')}>更新名称</Button>
      <Confirm label={current.enabled?'停用':'启用'} detail={String(current.name)+' · 调度状态将更改'} disabled={busy} run={()=>run(async()=>{
        if(mode==='cron')await api.updateCron(id,{enabled:!current.enabled});else await api.toggleAutomation(id,!current.enabled);reload();
      })} />
      <Confirm label="删除" disabled={busy} detail={'永久删除 '+String(current.name)} run={()=>run(async()=>{
        if(mode==='cron')await api.deleteCron(id);else await api.deleteAutomation(id);select('');reload();
      })} /></div></>}
    {current && mode==='automations' && <><Button disabled={busy} onClick={()=>void run(async()=>setNotes(await api.runs(id)))}>运行记录</Button>
      {typeof eventPath==='string' && <><Textarea aria-label="试跑事件 JSON" value={payload} onChange={e=>setPayload(e.target.value)} />
        <Confirm label="试跑事件" disabled={busy} detail={'向 '+eventPath+' 投递真实测试事件；匹配的已启用自动化可能执行。'}
          run={()=>run(async()=>setNotes(await api.testEvent(eventPath,object(JSON.parse(payload)))),'已收到试跑回执')}/></>}</>}
    {current && mode==='items' && <><p>{String(current.doneMeans??'')} · {String(current.status)}</p>
      {!['done','cancelled'].includes(String(current.status)) && <div className="flex gap-2">{(['done','cancelled'] as const).map(status=><Confirm key={status} disabled={busy} label={status==='done'?'标记完成':'取消任务'} detail={String(current.title)+' · 将核对版本及状态'} run={()=>run(async()=>{await api.closeItem(id,Number(current.version),status);reload();})}/>)}</div>}<Button disabled={busy} onClick={()=>void run(async()=>{
      const r=await api.itemEvents(id);setNotes(r.events);more(r.next);
    })}>查看任务账本</Button>
      {cursor && <Button disabled={busy} onClick={()=>void run(async()=>{const r=await api.itemEvents(id,cursor);setNotes(n=>[...n,...r.events]);more(r.next);})}>更早记录</Button>}
      <Input aria-label="账本备注" value={rename} onChange={e=>setRename(e.target.value)} />
      <Button disabled={busy||!rename.trim()} onClick={()=>void run(async()=>{await api.comment(id,rename);setRename('');
        const r=await api.itemEvents(id);setNotes(r.events);more(r.next);
      })}>添加备注</Button></>}
    {feedback}<ol className="space-y-2 text-sm">{notes.map((r,i)=><li key={i} className="break-words border-t border-border py-2">
      {String(r.kind??r.status??r.type??'记录')} · {String(r.body??r.summary??r.message??r.id??r.seq??'')}</li>)}</ol>
  </section>;
}
