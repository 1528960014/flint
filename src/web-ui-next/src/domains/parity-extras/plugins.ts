// Controller-local declarative panels. No script, URL, arbitrary tool or bridge field.
import { z } from 'zod';
const ID=z.string().max(64).regex(/^[a-z][a-z0-9-]*$/),label=z.string().min(1).max(160),txt=z.string().max(4000);
const block=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('text'),id:ID,label,initial:txt.optional()}),
  z.strictObject({type:z.literal('toggle'),id:ID,label,initial:z.boolean().optional()}),
  z.strictObject({type:z.literal('action'),id:ID,label,effect:z.enum(['save-form','reset-form','dispatch'])}),
  z.strictObject({type:z.literal('status'),label,tone:z.enum(['neutral','success','warning','danger'])}),
  z.strictObject({type:z.literal('markdown'),text:txt}),z.strictObject({type:z.literal('code'),text:txt,language:label.optional()}),
  z.strictObject({type:z.literal('list'),items:z.array(txt).min(1).max(50)}),
  z.strictObject({type:z.literal('table'),columns:z.array(label).min(1).max(8),rows:z.array(z.array(txt).max(8)).max(50)}),
  z.strictObject({type:z.literal('metrics'),entries:z.array(z.strictObject({label,value:txt})).min(1).max(20)}),
]);
const declaration=z.strictObject({pluginId:z.string().max(96).regex(/^plugin(?:\.[a-z][a-z0-9-]*)+$/),
  placement:z.enum(['rail','workbench-tab','drawer']).optional(),
  panel:z.strictObject({version:z.literal(1),title:label,summary:txt.optional(),blocks:z.array(block).min(1).max(40)})});
export type Declaration=z.infer<typeof declaration>;
const key='flint:plugin-declarations:v1', prefKey='flint:modules:v1';
export function decodePlugin(source:string) {
  if(source.length>65536 || new TextEncoder().encode(source).length>65536)throw Error('声明超过 64 KiB');
  const p=declaration.parse(JSON.parse(source)),ids=new Set<string>();
  for(const b of p.panel.blocks){if('id' in b){if(ids.has(b.id))throw Error('重复的控件 ID');ids.add(b.id);}
    if(b.type==='table' && b.rows.some(r=>r.length!==b.columns.length))throw Error('表格列数不一致');}
  return p;
}
const builtin=decodePlugin(JSON.stringify({pluginId:'plugin.flint-checklist',placement:'workbench-tab',panel:{
  version:1,title:'Quick Checklist',summary:'本机检查清单',blocks:[
    {type:'toggle',id:'reviewed',label:'已审阅'},{type:'toggle',id:'verified',label:'已验证'},
    {type:'text',id:'note',label:'备注'},{type:'action',id:'save',label:'保存清单',effect:'save-form'},
    {type:'action',id:'reset',label:'恢复表单',effect:'reset-form'},{type:'action',id:'check',label:'检查进度',effect:'dispatch'},
  ]}}));
function readCatalog(){
  const sources=z.array(z.string()).max(16).parse(JSON.parse(localStorage.getItem(key)??'[]'));
  const plugins=sources.map(decodePlugin);
  if(new Set([builtin.pluginId,...plugins.map(p=>p.pluginId)]).size!==plugins.length+1)throw Error('已有插件标识冲突，不会覆盖目录');
  return {sources,plugins};
}
const prefs=()=>z.record(z.string(),z.boolean()).parse(JSON.parse(localStorage.getItem(prefKey)??'{}'));
export function pluginCatalog(){const enabled=prefs();return [builtin,...readCatalog().plugins].map(p=>({...p,enabled:enabled[p.pluginId]===true}));}
export function enablePlugin(id:string,on:boolean){if(![builtin,...readCatalog().plugins].some(p=>p.pluginId===id))throw Error('未知插件');
  localStorage.setItem(prefKey,JSON.stringify({...prefs(),[id]:on}));}
export function installPlugin(source:string){
  const next=decodePlugin(source),{sources,plugins}=readCatalog();
  if(next.pluginId===builtin.pluginId || plugins.length>=16 || plugins.some(p=>p.pluginId===next.pluginId))throw Error('插件重复或目录已满');
  localStorage.setItem(key,JSON.stringify([...sources,source]));
}
function privateData(id:string) {return z.record(z.string(),z.json()).parse(JSON.parse(localStorage.getItem('flint:plugin-private:v1:'+id)??'{}'));}
export function pluginValues(p:Declaration) {
  const form=z.record(z.string(),z.union([z.string(),z.boolean(),z.number(),z.null()])).parse(privateData(p.pluginId).form??{});
  const result:Record<string,string|boolean>=Object.create(null);
  for(const b of p.panel.blocks){if(b.type==='text')result[b.id]=typeof form[b.id]==='string'?String(form[b.id]):b.initial??'';
    if(b.type==='toggle')result[b.id]=typeof form[b.id]==='boolean'?Boolean(form[b.id]):b.initial??false;}
  return result;
}
export function savePlugin(p:Declaration,form:Record<string,string|boolean>){
  const raw=JSON.stringify({...privateData(p.pluginId),form});
  if(new TextEncoder().encode(raw).length>32768)throw Error('插件私有存储已达 32 KiB');
  localStorage.setItem('flint:plugin-private:v1:'+p.pluginId,raw);
}
