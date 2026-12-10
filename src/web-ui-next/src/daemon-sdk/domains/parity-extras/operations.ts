import { getMainWindowBridge } from '../../hostBridge';
import { daemonRpc } from '../../rpcClient';
import { assertLocal, localPreviewPath, type PreviewOwner } from './previews';

export interface ActionOwner extends PreviewOwner { sessionId: string | null }
export type Schedule = {kind:'every';everyMs:number} | {kind:'at';at:string} | {kind:'cron';expr:string;tz:string};
export type Row = Record<string, unknown>;
export function object(v:unknown): Row { if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('宿主回执缺少对象'); return v as Row; }
export function rows(v:unknown): Row[] { if (!Array.isArray(v)) throw Error('宿主回执缺少记录列表'); return v.map(object); }

/** No renderer-provided command strings. Each method is scoped before and after IPC;
 * writes never acquire an idempotent retry policy. */
export function operations(owner:ActionOwner) {
  const workspace={workspaceId:owner.workspaceId,workspacePath:owner.workspacePath};
  const session=()=>{if(!owner.sessionId)throw Error('请选择已绑定的会话');return {...workspace,sessionId:owner.sessionId};};
  const call=async<T>(command:string,request:Row={},read=false):Promise<T>=>{
    assertLocal(owner);
    const receipt=await daemonRpc.invoke<T>(command,{request},{idempotent:read});
    assertLocal(owner);return receipt;
  };
  const automationTarget=()=>({kind:'workspace',workspace,launch:{agentType:'Standard'}});
  const belongs=(r:Row)=>{
    const w=(r.target as {workspace?:Row})?.workspace;
    return typeof r.id==='string' && w?.workspaceId===owner.workspaceId && (!w.workspacePath || w.workspacePath===owner.workspacePath) &&
      !w.remoteConnectionId && !w.remoteSshHost && !w.executionTarget;
  };
  const cron=async()=>rows(await call('list_cron_jobs',workspace,true)).filter(belongs);
  const requireCron=async(id:string)=>{if(!(await cron()).some(r=>r.id===id))throw Error('任务不属于当前本机工作区');};
  const requireAuto=async(id:string)=>{const r=object(await call('flint_automations_get',{id},true));
    if(r.id!==id || !belongs(r))throw Error('自动化所属工作区已更改');return r;};
  const requireItem=async(itemId:string)=>{const r=object(await call('flint_item_get',{itemId},true));
    if(r.id!==itemId || (r.workspacePath!=null && r.workspacePath!==owner.workspacePath))throw Error('任务已移出当前工作区');return r;};
  return {
    cron,
    ready:()=>call('notify_cron_host_ready'),
    async createCron(name:string,prompt:string,schedule:Schedule){
      const r=object(await call('create_cron_job',{name,payload:{text:prompt},schedule,target:automationTarget(),enabled:false}));
      if(!belongs(r) || r.name!==name || r.enabled!==false)throw Error('新定时任务回执不匹配');return r;
    },
    async updateCron(jobId:string,changes:{name?:string;enabled?:boolean;schedule?:Schedule}){await requireCron(jobId);
      const r=object(await call('update_cron_job',{jobId,...changes}));
      if(!belongs(r) || r.id!==jobId || (changes.name!==undefined && r.name!==changes.name) ||
        (changes.enabled!==undefined && r.enabled!==changes.enabled))throw Error('定时任务更新未确认');return r;},
    async deleteCron(jobId:string){await requireCron(jobId);if(await call('delete_cron_job',{jobId})!==true)throw Error('未确认删除');},
    async automations(){const out=await call<Row>('flint_automations_list',{},true);
      return rows(out.automations).filter(belongs);},
    async createAutomation(name:string,prompt:string,path:string,secret:string){
      if(!secret.trim())throw Error('请输入 Webhook 密钥');
      const r=object(await call('flint_automations_create',{name,prompt,enabled:false,
        target:automationTarget(),trigger:{kind:'event',event:{kind:'webhook',path,secret}}}));
      if(!belongs(r) || r.name!==name || r.enabled!==false || r.hasWebhookSecret!==true)throw Error('新 Webhook 回执不匹配');return r;},
    async renameAutomation(id:string,name:string) {
      const a=await requireAuto(id);
      const r=object(await call('flint_automations_update',{...a,id,name}));if(r.id!==id || r.name!==name || !belongs(r))throw Error('自动化更新未确认');return r;
    },
    async toggleAutomation(id:string,enabled:boolean){await requireAuto(id);const r=object(await call('flint_automations_set_enabled',{id,enabled}));
      if(r.id!==id || r.enabled!==enabled || !belongs(r))throw Error('启停状态未确认');},
    async deleteAutomation(id:string){await requireAuto(id);if((await call<Row>('flint_automations_delete',{id})).deleted!==true)throw Error('未确认删除');},
    async runs(id:string){await requireAuto(id);return rows((await call<Row>('flint_automations_runs',{id,limit:50},true)).runs);},
    async testEvent(path:string,payload:Row){return rows(await call('flint_automations_test_event',{source:'webhook',path,payload,deliveryId:crypto.randomUUID()}));},
    async items(){return rows(await call('flint_item_list',{workspacePath:owner.workspacePath,all:true},true));},
    async createItem(title:string,doneMeans:string){
      const r=object(await call('flint_item_create',{title,doneMeans,workspacePath:owner.workspacePath}));
      if(typeof r.id!=='string' || r.title!==title || r.workspacePath!==owner.workspacePath)throw Error('新任务回执不匹配');return r;},
    async closeItem(itemId:string,expectedVersion:number,status:'done'|'cancelled'){
      const r=await requireItem(itemId); if(r.version!==expectedVersion)throw Error('任务已变化，请刷新');
      const saved=object(await call(status==='done'?'flint_item_done':'flint_item_cancel',{itemId,expectedVersion}));
      if(saved.id!==itemId || saved.status!==status || (await requireItem(itemId)).status!==status)throw Error('任务状态未确认');},
    async itemEvents(itemId:string,before?:string){await requireItem(itemId);const page=await call<Row>('flint_item_events',{itemId,newest:true,limit:40,before},true);
      return {events:rows(page.events),next:typeof page.nextCursor==='string'?page.nextCursor:undefined};},
    async comment(itemId:string,body:string){await requireItem(itemId);return call('flint_item_comment',{itemId,body,requestId:crypto.randomUUID()});},
    snapshotOps:async()=>rows(await call('get_session_operations',session(),true)).filter(o=>o.session_id===owner.sessionId && typeof o.file_path==='string'),
    async checkSnapshotFile(filePath:string,expected:string){
      const path=localPreviewPath(owner.workspacePath,filePath);
      const r=await call<unknown>('read_file_content',{...workspace,filePath:path,remote:false,encoding:'base64'},true);
      const encoded=typeof r==='string'?r:object(r).encoding==='base64' && !object(r).truncated?object(r).content:null;
      if(typeof encoded!=='string')throw Error('没有可核对的完整文件字节');
      const bytes=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0));
      const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
      if(text!==expected)throw Error('磁盘已更改，未执行快照决定');
    },
    snapshotFile:(filePath:string,operationId?:string)=>call<{originalContent:string;modifiedContent:string;filePath:string}>('get_operation_diff',{...session(),filePath,operationId},true),
    computeDiff:(oldContent:string,newContent:string)=>call<Row>('compute_diff',{oldContent,newContent},true),
    review:(decision:'accept'|'reject',target:{filePath:string}|{operationId:string})=>call<{success:boolean}>(
      decision+('operationId' in target?'_operation':'_file'),{...session(),...target}),
    async exportMerge(suggested:string,content:string) {
      assertLocal(owner); const bridge=getMainWindowBridge();
      if(!bridge) throw Error('需要桌面另存为对话框');
      const filePath=await bridge.dialog.save({title:'合并草稿另存为', defaultPath:suggested.split(/[\\/]/).pop()});
      if(filePath) await call('save_merged_diff_content',{...session(),filePath,content});
    },
    listAgents:async()=>rows(await call('list_custom_agents',workspace,true)),
    getAgent:(agentId:string)=>call<Row>('get_custom_agent_detail',{...workspace,agentId},true),
    createAgent:(id:string,name:string,description:string,prompt:string,kind:'mode'|'subagent')=>call('create_custom_agent',{
      ...workspace,id,name,description,prompt,kind,level:kind==='mode'?'user':'project'}),
    updateAgent:(agent:Row,name:string,description:string,prompt:string)=>call('update_custom_agent',{
      ...workspace,agentId:agent.agentId,name,description,prompt,tools:agent.tools,readonly:agent.readonly,review:agent.review,
      model:agent.model,userContextPolicy:agent.userContextPolicy}),
  };
}
