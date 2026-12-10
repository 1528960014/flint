import { daemonRpc } from '../../rpcClient';
import { daemonEventStream } from '../../eventStream';
import { readScopedHistory } from './scopedHistory';
import { getMainWindowBridge } from '../../hostBridge';
import { assertLocal } from './previews';
import type { ActionOwner, Row } from './operations';
import type { SessionTurnCatalog } from '../../types/session';

type Activity = {agentSessionId:string;execSessionId:number;remote:boolean;startedAt:number;command:string;status:string};
type Output = {metadata:Activity;reset:boolean;snapshot?:string;chunks:string[];cursor:number};
type Node = {id:string;turnId:string;label:string;kind:string;preview:string;status:string};
export interface BtwEvent {type:'text'|'complete'|'failed'|'cancelled';text:string}

/** Reads and writes share a pinned parent session. No unbound/background lookup
 * by an exec ID, and no shell action inferred from a chat/tool payload. */
export function sessionInspector(owner:ActionOwner, rpc=daemonRpc, events=daemonEventStream) {
  const {sessionId, workspaceId, workspacePath} = owner;
  if (!sessionId) throw Error('未绑定会话');
  const scope={workspaceId,workspacePath};
  const check=()=>assertLocal(owner);
  async function read<T>(command:string,request:Row,signal?:AbortSignal) {
    check(); const result=await rpc.invoke<T>(command,{request},{signal,idempotent:true}); check(); return result;
  }
  return {
    check,
    async trajectory(turnId:string,offset=0,signal?:AbortSignal) {
      const cat=await read<{status:string;catalog:SessionTurnCatalog}>('load_session_trajectory',
        {...scope,sessionId,targetStorageTurnIndex:0,catalogOnly:true},signal);
      if (cat.status!=='catalog' || cat.catalog?.sessionId!==sessionId || !cat.catalog.revision || !Array.isArray(cat.catalog.entries))
        throw Error('未收到当前会话的轨迹目录');
      const turn=cat.catalog.entries.find(t=>t.turnId===turnId);
      if(!turn)throw Error('此回合尚未入库或已被回退');
      const p=await read<{status:string;nodes:Node[];catalogRevision:string;nextNodeOffset:number|null}>('load_session_trajectory',{
        ...scope,sessionId,targetStorageTurnIndex:turn.storageTurnIndex,expectedTurnId:turnId,
        expectedCatalogRevision:cat.catalog.revision,before:0,after:0,nodeOffset:offset,
      },signal);
      if(p.status!=='ready' || p.catalogRevision!==cat.catalog.revision || !Array.isArray(p.nodes) || !p.nodes.every(n=>n.turnId===turnId))
        throw Error('轨迹已变化，请重新打开');
      return p;
    },
    async usage(signal?:AbortSignal) {
      const r=await read<{sessionId:string;workspace:{workspaceId?:string};coverage:{level:string};tokens:{totalTokens?:number};scope:{turnCount:number}}>(
        'get_session_usage_report',{...scope,sessionId,includeHiddenSubagents:true},signal);
      if(r.sessionId!==sessionId || (r.workspace?.workspaceId && r.workspace.workspaceId!==workspaceId)||
         !r.coverage?.level || !r.tokens || !Number.isSafeInteger(r.scope?.turnCount))throw Error('未收到当前会话的用量报告');
      return r;
    },
    async activities(signal?:AbortSignal) {
      const r=await read<{activities:Activity[]}>('list_background_command_activities',{...scope,agentSessionId:sessionId},signal);
      if(!Array.isArray(r.activities))throw Error('无效的活动目录');
      return r.activities.filter(a=>a.agentSessionId===sessionId && a.remote===false && Number.isSafeInteger(a.execSessionId));
    },
    async output(a:Activity,cursor?:number,signal?:AbortSignal) {
      if(a.agentSessionId!==sessionId || a.remote!==false || !Number.isSafeInteger(a.execSessionId))throw Error('不是本会话的本机命令');
      const r=await read<Output>('read_background_command_output',{execSessionId:a.execSessionId,remote:false,cursor},signal);
      if(r.metadata?.agentSessionId!==sessionId || r.metadata.execSessionId!==a.execSessionId || r.metadata.remote!==false ||
         r.metadata.startedAt!==a.startedAt || !Number.isSafeInteger(r.cursor) || !Array.isArray(r.chunks) ||
         !r.chunks.every(c=>typeof c==='string') || (r.snapshot!=null && typeof r.snapshot!=='string'))throw Error('命令已被释放或更换');
      return r;
    },
    async fullView(signal?:AbortSignal) {
      const v = await readScopedHistory(scope,sessionId,check,signal);
      if(v.isPartial!==false || !Array.isArray(v.turns) || !v.turns.length || v.turns.length!==v.totalTurnCount || v.runtimeEventSnapshot?.activeTurnId)
        throw Error('需要已落盘的完整会话，不能导出空白、进行中或部分回合');
      return v;
    },
    async saveImage(bytes:Uint8Array) {
      check();const bridge=getMainWindowBridge();if(!bridge)throw Error('无观看设备的桌面保存能力');
      const path=await bridge.dialog.save({title:'导出会话文字长图',defaultPath:'flint-conversation.png',filters:[{name:'PNG',extensions:['png']}]});
      check(); if(!path)return false;
      await bridge.fs.writeFile(path,bytes);
      check(); const saved = await bridge.fs.readFile(path); check();
      if (saved.length !== bytes.length || !bytes.every((v,i) => saved[i] === v)) throw Error('PNG 写后回读不一致');
      return true;
    },
    btw(turnId:string,question:string,notify:(e:BtwEvent)=>void) {
      check();
      const childSessionId='btw-'+crypto.randomUUID(),requestId=crypto.randomUUID();
      let disposed=false, admitted=false, terminal=false, cancellation:Promise<unknown>|undefined;
      const cancel=()=>cancellation??=rpc.invoke('btw_cancel',{request:{requestId}});
      const stops:(()=>void)[]=[];
      const clear=()=>{while(stops.length)stops.pop()!();};
      const types={'text-chunk':'text','dialog-turn-completed':'complete','dialog-turn-failed':'failed','dialog-turn-cancelled':'cancelled'} as const;
      try {
        for(const [name,type] of Object.entries(types))stops.push(events.listen<Row>('agentic://'+name,p=>{
          if(disposed || terminal || p?.sessionId!==childSessionId || (p.requestId && p.requestId!==requestId))return;
          try { check(); } catch {return;}
          if(type!=='text'){terminal=true;clear();}
          if(type==='text' && (p.isThinking===true || p.isThinkingEnd===true || p.contentType==='thinking' || p.content_type==='thinking' || p.reasoningKind || p.reasoning_kind))return;
          const text=type==='failed'?p.error:type==='complete'?p.finalText:p.textChunk ?? p.content ?? p.delta ?? p.text ?? p.chunk;
          notify({type,text:typeof text==='string'?text:''});
        }));
      } catch(e){clear();throw e;}
      const ready=rpc.invoke<{ok:boolean}>('btw_ask_stream',{request:{...scope,sessionId,childSessionId,requestId,parentDialogTurnId:turnId,question}})
        .then(async ack=>{
          if(ack?.ok!==true)throw Error('宿主未接纳侧问');
          admitted=true;
          if(disposed && !terminal){await cancel();return;}
          check();
        }).catch(e=>{clear();throw e;});
      return {ready,childSessionId,async dispose(){
        disposed=true;clear();
        if(admitted && !terminal)await cancel();
      },async cancel(){await ready;if(!terminal)await cancel();}};
    },
  };
}
