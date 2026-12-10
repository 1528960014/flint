import { useEffect, useState } from 'react';
import { decodePlugin,enablePlugin,installPlugin,pluginCatalog,pluginValues,savePlugin,type Declaration } from '@/domains/parity-extras/plugins';
import { Button,Checkbox,Input,Textarea,NativeSelect,Table,TableHeader,TableRow,TableHead,TableBody,TableCell } from '@/ui';
import { MarkdownRenderer } from '@/ui/markdown';

export function PluginPanels() {
  const [source,edit]=useState(''),[catalog,show]=useState<ReturnType<typeof pluginCatalog>>([]),[id,select]=useState(''),[error,fail]=useState('');
  function doIt(run:()=>void){try{run();show(pluginCatalog());fail('');}catch(e){fail(String(e));}}
  useEffect(()=>{doIt(()=>{});},[]);
  const plugin=catalog.find(p=>p.pluginId===id);
  return <section data-slot="local-plugins" className="grid gap-3"><h2 className="font-semibold">本机声明式插件</h2>
    <p className="text-xs text-text-muted">仅接受 JSON 声明。不会执行脚本、调用工具或授予文件访问权限。</p>
    <Textarea aria-label="插件 JSON 声明" value={source} onChange={e=>edit(e.target.value)}/>
    <Button disabled={!source.trim()} onClick={()=>doIt(()=>{const p=decodePlugin(source);installPlugin(source);select(p.pluginId);edit('');})}>校验并安装</Button>
    <NativeSelect aria-label="已安装插件" value={id} onChange={e=>select(e.target.value)}><option value="">选择已安装插件</option>
      {catalog.map(p=><option value={p.pluginId} key={p.pluginId}>{p.panel.title}</option>)}</NativeSelect>
    {plugin&&<><label><Checkbox checked={plugin.enabled} onCheckedChange={v=>doIt(()=>enablePlugin(id,!!v))}/> 启用 {plugin.panel.title}</label>
      {plugin.enabled && <Panel key={id} spec={plugin}/>}</>}{error&&<p role="alert">{error}</p>}</section>;
}
function Panel({spec}:{spec:Declaration}) {
  const [initial]=useState(()=>{try{return {values:pluginValues(spec)};}catch(e){return {error:String(e)};}});
  const [values,set]=useState(initial.values ?? {}),[notice,report]=useState('');
  if(initial.error) return <p role="alert">插件私有数据不可读，不会覆盖：{initial.error}</p>;
  return <div className="grid gap-2 rounded-lg border border-border p-3"><h3>{spec.panel.title}</h3><p>{spec.panel.summary}</p>
  {spec.panel.blocks.map((b,i)=>{
    switch(b.type){
      case 'text':return <label key={b.id}>{b.label}<Input value={String(values[b.id])} onChange={e=>set({...values,[b.id]:e.target.value})}/></label>;
      case 'toggle':return <label key={b.id}><Checkbox checked={!!values[b.id]} onCheckedChange={v=>set({...values,[b.id]:!!v})}/> {b.label}</label>;
      case 'markdown':return <MarkdownRenderer key={i} content={b.text}/>;
      case 'status':return <p key={i}>{b.label}</p>;
      case 'list':return <ul key={i}>{b.items.map((v,k)=><li key={k}>{v}</li>)}</ul>;
      case 'table':return <Table key={i}><TableHeader><TableRow>{b.columns.map((v,k)=><TableHead key={k}>{v}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{b.rows.map((r,n)=><TableRow key={n}>{r.map((v,k)=><TableCell key={k}>{v}</TableCell>)}</TableRow>)}</TableBody></Table>;
      case 'metrics':return <dl key={i}>{b.entries.map((v,k)=><div key={k}><dt>{v.label}</dt><dd>{v.value}</dd></div>)}</dl>;
      case 'code':return <pre key={i} className="overflow-auto bg-code-bg p-2">{b.text}</pre>;
      case 'action':return <Button key={b.id} onClick={()=>{try{
        if(b.effect==='save-form'){savePlugin(spec,values);report('表单已保存');}
        else if(b.effect==='reset-form'){set(pluginValues(spec));report('已恢复上次保存的表单');}
        else if(spec.pluginId==='plugin.flint-checklist')report(values.reviewed && values.verified?'清单已完成':'还有未完成的检查项');
        else report('已收到面板操作：'+b.label);
      }catch(e){report(String(e));}}}>{b.label}</Button>;
    }
  })}<p role="status">{notice}</p></div>;
}
