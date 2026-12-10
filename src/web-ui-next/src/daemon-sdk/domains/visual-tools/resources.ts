import { daemonRpc, type DaemonRpcClient } from '../../rpcClient';

/** Only the composition root can supply a transport pinned to a particular owner.
 * get_mcp_servers itself is host-global. scope fields in its JSON are NOT authorization. */
export interface ResourceLease {
  readonly ownerId:string; readonly workspaceId:string;
  readonly control:'local'|'peer'; readonly execution:'local'|'ssh';
  readonly signal:AbortSignal; assertCurrent():void;
  /** Host admission, never supplied by the generated document. */
  allowsServer(id:string):boolean;
  allowsResource(serverId:string,uri:string):boolean;
}
export interface ResourceServer {id:string; name:string}
export interface ResourceDescriptor {uri:string; name:string; size?:number}
export interface ResourceApi {
  readonly lease:ResourceLease;
  discover(signal:AbortSignal):Promise<ResourceServer[]>;
  list(serverId:string,signal:AbortSignal):Promise<ResourceDescriptor[]>;
  read(serverId:string,uri:string,signal:AbortSignal):Promise<unknown>;
}
export function createResourceApi(lease:ResourceLease, ownerRpc?:Pick<DaemonRpcClient,'invoke'>):ResourceApi {
  if(!['local','peer'].includes(lease.control) || lease.execution!=='local' || !lease.ownerId.trim() || !lease.workspaceId.trim() || (lease.control==='peer' && !ownerRpc))
    throw Error('没有此工作区的资源读取权限');
  const rpc=ownerRpc??daemonRpc;
  const check=(signal:AbortSignal,server?:string,uri?:string)=>{
    signal.throwIfAborted(); lease.signal.throwIfAborted(); lease.assertCurrent();
    if(server!==undefined && (!server || !lease.allowsServer(server) || uri!==undefined && !lease.allowsResource(server,uri)))
      throw Error('资源不属于此工作区');
  };
  async function request(name:'get_mcp_servers'|'list_mcp_resources'|'read_mcp_resource',signal:AbortSignal,serverId?:string,resourceUri?:string) {
    check(signal,serverId,resourceUri);
    const result=await rpc.invoke(name,{request:{workspaceId:lease.workspaceId,ownerId:lease.ownerId,serverId,resourceUri}},
      {signal:AbortSignal.any([lease.signal, signal]),quiet:true}); // never requeue across an attachment change
    check(signal,serverId,resourceUri); return result;
  }
  return {lease,
    async discover(signal) {
      const raw=await request('get_mcp_servers',signal);
      if(!Array.isArray(raw)) throw Error('服务器目录不可用');
      return raw.filter(v=>typeof v?.id==='string' && lease.allowsServer(v.id)).map(v=>({id:v.id,name:typeof v.name==='string'?v.name:v.id}));
    },
    async list(id,signal) {
      const raw=await request('list_mcp_resources',signal,id);
      if(!Array.isArray(raw)) throw Error('资源目录不可用');
      return raw.filter(v=>typeof v?.uri==='string' && lease.allowsResource(id,v.uri)).map(v=>({
        uri:v.uri,name:typeof v.name==='string'?v.name:v.uri,size:typeof v.size==='number'?v.size:undefined}));
    },
    read:(id,uri,signal)=>request('read_mcp_resource',signal,id,uri),
  };
}
