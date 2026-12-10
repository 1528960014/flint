import { type VisualOrigin, type VisualScope, validScope, withinBytes, KiB } from '../scope';
import { isCodexVisualUri, visualArtifactUri, visualReceiptPath } from './reference';
import { asRecord, producerTool, recorded, recordedWrite, type Row, type VisualHistoryItem } from './historyRecords';
export type { VisualHistoryItem } from './historyRecords';

/** Structurally accepts the persisted dialog turn. The host supplies its owning session;
 * this module has no path resolver, file capability, or "latest" fallback. */
export interface VisualHistory {
  ownerId: string; workspaceId: string; sessionId: string;
  turn: { id: string; status: string; importedSource?:unknown; modelRounds: readonly {items: readonly VisualHistoryItem[]}[];
    publishedFigures?: Record<string, {source: string; contentBytes: number; bindings?: Row} | null> };
}
export interface VisualReference extends VisualScope { uri: string; replyId: string; receiptId?: string }
export type VisualSnapshot = { status:'missing'|'expired' } |
  { status:'ready'; source:string; origin:VisualOrigin; bindings?:Row; loadBindings?:()=>Promise<Row> };

function revision(item: VisualHistoryItem, uri:string, previous?:string): string|undefined {
  const result=asRecord(item.toolResult?.result), input=item.toolCall?.input;
  if (!result || !input || result.visualization_checked===false || typeof result.file_path!=='string') return;
  const v2=isCodexVisualUri(uri);
  if(item.toolName==='Edit' && input.file_path!==result.file_path) return;
  if(v2 && result.visualization_checked===true && result.visualization_rendered_source!==undefined)
    return recorded(result.visualization_rendered_source,result.visualization_rendered_bytes);
  if(item.toolName==='Write') return recordedWrite(item,result.file_path);
  if(v2 && result.visualization_source!==undefined) return recorded(result.visualization_source,result.content_bytes);
  const old=result.old_string, next=result.new_string;
  if(previous===undefined || typeof old!=='string' || !old || typeof next!=='string' ||
     old!==input.old_string || next!==input.new_string) return;
  const parts=previous.split(old), count=parts.length-1;
  if(count<1 || count!==result.match_count || (count!==1 && input.replace_all!==true) ||
    previous.length+count*(next.length-old.length)>1024*KiB) return;
  const source=parts.join(next); return withinBytes(source,1024*KiB)?source:undefined;
}

export function resolveVisualSnapshot(ref:VisualReference, history?:VisualHistory): VisualSnapshot {
  if(!validScope(ref) || !visualArtifactUri.test(ref.uri) || !ref.replyId || !history || history.ownerId!==ref.ownerId ||
    history.workspaceId!==ref.workspaceId || history.sessionId!==ref.sessionId || history.turn?.id!==ref.turnId || history.turn.importedSource || !Array.isArray(history.turn.modelRounds)) return {status:'missing'};
  const turn=history.turn, items=turn.modelRounds.flatMap(r=>r.items);
  const anchors=items.filter(i=>i.type==='text' && i.id===ref.replyId);
  if(anchors.length!==1) return {status:'missing'};
  const reply=anchors[0]!;
  if(reply.importedSource || (reply.isSubagentItem && !reply.subagentSessionId?.trim()))return {status:'missing'};
  const calls: VisualHistoryItem[]=[];
  for(const item of items) {
    if(item===reply) break;
    const tool=producerTool(item,reply);
    if(tool) calls.push(tool);
  }
  const revisions=calls.filter(i=>(i.toolName==='Write' || i.toolName==='Edit') &&
    visualReceiptPath(asRecord(i.toolResult?.result))===ref.uri);
  let target=revisions.at(-1);
  if(ref.receiptId!==undefined) {
    const matches=revisions.filter(i=>i.id===ref.receiptId || i.toolCall?.id===ref.receiptId);
    if(!ref.receiptId || matches.length!==1)return {status:'missing'};
    target=matches[0];
  }
  let source: string|undefined, checked: Row|undefined;
  for(const item of revisions){
    source=revision(item,ref.uri,source);
    const result=asRecord(item.toolResult?.result);
    checked=result?.visualization_checked===true?asRecord(result.visualization_bindings):undefined;
    if(item===target) break;
  }
  function ready(bytes:string, version:string, boundary:number, bindings?:Row):VisualSnapshot {
    const loadBindings=bytes.startsWith('<!-- vis-bindings') ? async()=>{
      const {recoverRecordedBindings}=await import('./historyBindings');
      return recoverRecordedBindings(bytes,ref.uri,calls.slice(0,boundary),bindings);
    }:undefined;
    return {status:'ready',source:bytes, origin:{ownerId:ref.ownerId,workspaceId:ref.workspaceId,
      sessionId:ref.sessionId,turnId:ref.turnId,itemId:ref.uri,revision:version,subagentSessionId:reply.subagentSessionId},bindings,loadBindings};
  }
  if(ref.receiptId===undefined && turn.status==='completed' && !reply.subagentSessionId &&
    items.findLast(i=>i.type==='text' && !i.subagentSessionId && !i.isSubagentItem)===reply && Object.hasOwn(turn.publishedFigures??{},ref.uri)) {
    const snap=turn.publishedFigures![ref.uri], sealed=recorded(snap?.source,snap?.contentBytes);
    if(sealed===undefined)return {status:'expired'};
    // A host-published script figure may have no individual Write. In that
    // format the final reply is the documented boundary. If there IS a receipt
    // for different bytes, do not infer bindings for the seal from that receipt.
    return ready(sealed,reply.id,target?(sealed===source?calls.indexOf(target):0):calls.length,
      {...(sealed===source?checked:undefined), ...snap?.bindings});
  }
  if(!target || revisions.filter(i=>i.id===target.id).length!==1) return {status:'missing'};
  return source===undefined?{status:'expired'}:ready(source,target.id,calls.indexOf(target),checked);
}
