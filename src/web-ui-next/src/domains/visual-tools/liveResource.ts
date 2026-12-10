import type { ResourceApi, ResourceDescriptor, ResourceServer } from '@/daemon-sdk/domains/visual-tools/resources';
import { KiB, withinBytes } from './scope';
export type { ResourceApi,ResourceDescriptor,ResourceServer } from '@/daemon-sdk/domains/visual-tools/resources';
export type BoundValue={kind:'json';value:unknown}|{kind:'file';value:{name:string;mimeType:string;text?:string;base64?:string}};
export function decodeResource(raw:unknown,resource:ResourceDescriptor,format:'json'|'file'):BoundValue {
  const contents=(raw as {contents?:unknown}|null)?.contents;
  if(!Array.isArray(contents)) throw Error('资源无内容');
  const entries=contents.filter(c=>c?.uri===resource.uri);
  if(entries.length!==1) throw Error('没有唯一匹配的资源');
  const entry=entries[0], text=entry.text??entry.content, name=resource.name;
  if(typeof text==='string') {
    if(!withinBytes(text,(format==='json'?32:256)*KiB)) throw Error('资源超过大小限制');
    return format==='json'?{kind:'json',value:JSON.parse(text)}:{kind:'file',value:{name,text,mimeType:'text/plain'}};
  }
  if(format==='file' && typeof entry.blob==='string' && entry.blob.length<=4*Math.ceil(256*KiB/3) && atob(entry.blob).length<=256*KiB)
    return {kind:'file',value:{name,base64:entry.blob,mimeType:'application/octet-stream'}};
  throw Error('文件编码或大小不受支持');
}

/** One reader = one explicit user selection on one owner lease. A rejected/new
 * selection invalidates the previous one synchronously (even for uncancelable RPCs). */
export class LiveResourceReader {
  private servers:ResourceServer[]=[];
  private resources:ResourceDescriptor[]=[];
  private selected='';
  private pending?:AbortController;
  private closed=false;
  constructor(private api:ResourceApi, private format:'json'|'file'){}
  cancel(){this.pending?.abort(); this.pending=undefined;}
  close(){this.closed=true; this.cancel();this.servers=[];this.resources=[];this.selected='';}
  private begin(external?:AbortSignal){
    this.cancel(); if(this.closed) throw Error('资源读取已关闭');
    this.pending=new AbortController();
    const signal=AbortSignal.any([this.pending.signal,this.api.lease.signal,...(external?[external]:[])]);
    const check=()=>{signal.throwIfAborted();this.api.lease.assertCurrent();};
    check(); return {signal,check};
  }
  async discover(){
    const {signal,check}=this.begin();this.selected='';this.servers=[];this.resources=[];
    const rows=await this.api.discover(signal);check();this.servers=rows;return rows;
  }
  async list(id:string){
    const {signal,check}=this.begin(); this.selected='';this.resources=[];
    if(!this.servers.some(s=>s.id===id)) throw Error('请先选择目录中的服务器');
    const rows=await this.api.list(id,signal);check();this.selected=id;
    this.resources=rows.filter(r=>r.size===undefined || r.size>=0 && r.size<=(this.format==='json'?32:256)*KiB);
    return this.resources;
  }
  async read(uri:string,signalForRead?:AbortSignal){
    const {signal,check}=this.begin(signalForRead), resource=this.resources.find(r=>r.uri===uri);
    if(!resource || !this.selected) throw Error('请先选择已列出的资源');
    const raw=await this.api.read(this.selected,uri,signal);check();return decodeResource(raw,resource,this.format);
  }
}
