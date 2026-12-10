import {validScope,type VisualScope} from '../scope';
import {visualReplyParts,visualReceiptPath,isCodexVisualUri} from './reference';
import {asRecord,producerTool} from './historyRecords';
import type {VisualHistory,VisualReference} from './writeSnapshot';

/** For lane ⑤'s final reply renderer: a script may publish an inline figure
 * without spelling its marker. Only committed evidence can add such a reference.
 * An incomplete reply, a foreign turn or a similarly named file adds nothing. */
export function missingReplyFigures(scope:VisualScope,replyId:string,history:VisualHistory):VisualReference[]{
  if(!validScope(scope) || scope.ownerId!==history.ownerId || scope.workspaceId!==history.workspaceId ||
    scope.sessionId!==history.sessionId || scope.turnId!==history.turn?.id || history.turn.importedSource ||
    history.turn.status!=='completed' || !Array.isArray(history.turn.modelRounds))return [];
  const items=history.turn.modelRounds.flatMap(r=>r.items),matches=items.filter(i=>i.type==='text' && i.id===replyId);
  const reply=matches[0];if(matches.length!==1 || !reply || reply.status!=='completed' || reply.isStreaming || reply.importedSource ||
    reply.isSubagentItem && !reply.subagentSessionId?.trim() ||
    items.findLast(i=>i.type==='text' && i.subagentSessionId===reply.subagentSessionId && (!i.isSubagentItem||i.subagentSessionId))!==reply)return [];
  const displayed=new Set<string>(),receipts=new Map<string,string>();
  for(const item of items){
    if(item.type==='text' && !item.importedSource && (!item.isSubagentItem||item.subagentSessionId) &&
       item.subagentSessionId===reply.subagentSessionId && typeof item.content==='string'){
      for(const p of visualReplyParts(item.content))if(typeof p!=='string')displayed.add(p.path);
    }
    if(item===reply)break;
    const tool=producerTool(item,reply);if(!tool || !(tool.toolName==='Write'||tool.toolName==='Edit'))continue;
    const record=asRecord(tool.toolResult?.result),uri=visualReceiptPath(record);
    if(typeof uri!=='string' || !isCodexVisualUri(uri))continue;
    if(record?.visualization_checked===false)receipts.delete(uri);else receipts.set(uri,tool.id);
  }
  const published=!reply.subagentSessionId && history.turn.publishedFigures;
  return published?Object.entries(published).filter(([uri,snap])=>snap && isCodexVisualUri(uri) && !displayed.has(uri))
    .map(([uri])=>({...scope,uri,replyId})):[...receipts].filter(([uri])=>!displayed.has(uri)).map(([uri,receiptId])=>({...scope,uri,replyId,receiptId}));
}
