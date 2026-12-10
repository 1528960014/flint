import {describe,it,expect,vi} from 'vitest';
import {LiveResourceReader,decodeResource,type ResourceApi} from './liveResource';
import {createResourceApi,type ResourceLease} from '@/daemon-sdk/domains/visual-tools/resources';
const resource={name:'Data',uri:'resource://user-picked'};
const response=(text:string)=>({contents:[{uri:resource.uri,text}]});
function lease(controller=new AbortController()):ResourceLease{return {control:'local',execution:'local',ownerId:'device',workspaceId:'ws',
  signal:controller.signal,assertCurrent(){controller.signal.throwIfAborted();},allowsServer:id=>id==='ok',allowsResource:(_,uri)=>uri===resource.uri};}
describe('scoped live resources',()=>{
  it('dispatches only three owner-scoped commands, filters global catalogs and rechecks permissions at read',async()=>{
    const l=lease(), invoke=vi.fn().mockResolvedValueOnce([{id:'ok',name:'Mine',config:{key:'hidden'}},{id:'else'}])
      .mockResolvedValueOnce([resource,{name:'Other',uri:'other'}]).mockResolvedValueOnce(response('{"n":0}'));
    const api=createResourceApi(l,{invoke});const reader=new LiveResourceReader(api,'json');
    expect(await reader.discover()).toEqual([{id:'ok',name:'Mine'}]);expect(await reader.list('ok')).toEqual([resource]);
    expect(await reader.read(resource.uri)).toEqual({kind:'json',value:{n:0}});
    expect(invoke.mock.calls.map(c=>c[0])).toEqual(['get_mcp_servers','list_mcp_resources','read_mcp_resource']);
    expect(invoke.mock.calls[2]?.[1]).toEqual({request:{ownerId:'device',workspaceId:'ws',serverId:'ok',resourceUri:resource.uri}});
    l.allowsResource=()=>false;await expect(reader.read(resource.uri)).rejects.toThrow();expect(invoke).toHaveBeenCalledTimes(3);
    expect(()=>createResourceApi({...l,control:'peer'})).toThrow();expect(()=>createResourceApi({...l,execution:'ssh'})).toThrow();
  });
  it('ignores author-chosen servers/URIs, mismatched response URI and advertised oversize data',async()=>{
    const api={lease:lease(),discover:vi.fn(async()=>[{id:'ok',name:'mine'}]),list:vi.fn(async()=>[{...resource,size:32769}]),read:vi.fn()};
    const r=new LiveResourceReader(api,'json');
    await expect(r.list('ok')).rejects.toThrow();await r.discover();await expect(r.list('no')).rejects.toThrow();expect(await r.list('ok')).toEqual([]);
    await expect(r.read(resource.uri)).rejects.toThrow();expect(api.read).not.toHaveBeenCalled();
    expect(()=>decodeResource({contents:[{uri:'other',text:'{}'}]},resource,'json')).toThrow();
  });
  it.each(['cancel','device','close'] as const)('discards a late read after %s, even when the underlying transport cannot abort',async(mode)=>{
    const controller=new AbortController();let finish!:(r:unknown)=>void;
    const api:ResourceApi={lease:lease(controller),discover:async()=>[{id:'ok',name:'ok'}],list:async()=>[resource],
      read:()=>new Promise(ok=>{finish=ok;})};
    const r=new LiveResourceReader(api,'json');await r.discover();await r.list('ok');
    const pending=r.read(resource.uri); if(mode==='cancel')r.cancel();else if(mode==='device')controller.abort();else r.close();
    finish(response('{"late":true}'));await expect(pending).rejects.toMatchObject({name:'AbortError'});
  });
  it('enforces UTF-8 JSON 32 KiB and file 256 KiB including base64 decoded length',()=>{
    expect(decodeResource(response('"'+ 'x'.repeat(32766)+'"'),resource,'json').kind).toBe('json');
    expect(()=>decodeResource(response('"'+ '雨'.repeat(11000)+'"'),resource,'json')).toThrow();
    expect(decodeResource(response('a'.repeat(262144)),resource,'file').kind).toBe('file');
    expect(()=>decodeResource(response('a'.repeat(262145)),resource,'file')).toThrow();
    const blob=(bytes:number)=>({contents:[{uri:resource.uri,blob:Buffer.alloc(bytes).toString('base64')}]});
    expect(decodeResource(blob(262144),resource,'file').kind).toBe('file');
    expect(()=>decodeResource(blob(262145),resource,'file')).toThrow();
  });
});
