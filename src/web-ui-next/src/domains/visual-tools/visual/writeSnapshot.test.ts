import {describe,it,expect} from 'vitest';
import {resolveVisualSnapshot,type VisualHistory,type VisualHistoryItem} from './writeSnapshot';
import {missingReplyFigures} from './replyFigures';
import {readVisualReference,visualReplyParts} from './reference';
const uri='openbitfun://current-session/artifacts/visualizations/v2/clock.html';
const ref={ownerId:'host',workspaceId:'ws',sessionId:'s',turnId:'t',replyId:'reply',uri};
const reply={type:'text',id:'reply'};
const h=(...items:VisualHistoryItem[]):VisualHistory=>({...ref,turn:{id:'t',status:'completed',modelRounds:[{items}]}});
function write(id:string,source:string):VisualHistoryItem{
  return {id,type:'tool',status:'completed',toolName:'Write',toolCall:{input:{payload:'+++ '+uri+'\n'+source}},
    toolResult:{success:true,result:{file_path:uri,content_bytes:new TextEncoder().encode(source).length}}};
}
describe('receipt-bound visual history',()=>{
  it('reads the original reply and an explicit earlier receipt, never a later same-URI write',()=>{
    const history=h(write('a','早'),write('b','晚'),reply,write('c','later'));
    expect(resolveVisualSnapshot(ref,history)).toMatchObject({source:'晚',origin:{revision:'b'}});
    expect(resolveVisualSnapshot({...ref,receiptId:'a'},history)).toMatchObject({source:'早'});
    expect(resolveVisualSnapshot({...ref,receiptId:'c'},history)).toEqual({status:'missing'});
  });
  it.each(['ownerId','workspaceId','sessionId','turnId','replyId'] as const)('does not cross %s',k=>
    expect(resolveVisualSnapshot({...ref,[k]:'other'},h(write('a','ok'),reply))).toEqual({status:'missing'}));
  it('requires an exact URI, successful owner, UTF-8 byte count and actual reply anchor',()=>{
    const w=write('a','雨');(w.toolResult!.result as Record<string,unknown>).content_bytes=1;
    expect(resolveVisualSnapshot(ref,h(w,reply))).toEqual({status:'expired'});
    for(const item of [{...w,subagentSessionId:'child'},{...w,importedSource:'another'},{...w,status:'rejected'},
      {...w,toolResult:{success:true,result:{file_path:'/tmp/clock.html'}}}]){
      expect(resolveVisualSnapshot(ref,h(item,reply))).toEqual({status:'missing'});
    }
    expect(resolveVisualSnapshot(ref,h(reply,w))).toEqual({status:'missing'});
  });
  it('recovers deferred writes and path-attested edits; a rejected edit invalidates older bytes',()=>{
    const w=write('w','one'), input=w.toolCall!.input;
    w.toolName='CallDeferredTool';w.toolCall={input:{tool_name:'Write',args:input}};
    const edit={...w,id:'e',toolName:'Edit',toolCall:{input:{file_path:'/owner/clock.html',old_string:'one',new_string:'two'}},
      toolResult:{success:true,result:{file_path:'/owner/clock.html',visualization_uri:uri,old_string:'one',new_string:'two',match_count:1}}};
    expect(resolveVisualSnapshot(ref,h(w,edit,reply))).toMatchObject({source:'two',origin:{revision:'e'}});
    expect(resolveVisualSnapshot(ref,h(w,{...edit,toolResult:{success:true,result:{...edit.toolResult.result,visualization_checked:false}}},reply))).toEqual({status:'expired'});
  });
  it('uses final sealed evidence even without a Write; tombstones never fall back',()=>{
    const history=h(write('a','not sealed'),reply);
    history.turn.publishedFigures={[uri]:{source:'封存',contentBytes:6}};
    expect(resolveVisualSnapshot(ref,history)).toMatchObject({source:'封存',origin:{revision:'reply'}});
    history.turn.publishedFigures[uri]=null;
    expect(resolveVisualSnapshot(ref,history)).toEqual({status:'expired'});
  });
  it('adds only undisplayed evidence at a completed final reply of the correct producer',()=>{
    const text={...reply,status:'completed',content:'Done'},history=h(write('w','ok'),text,write('after','later'));
    expect(missingReplyFigures(ref,'reply',history)).toMatchObject([{uri,receiptId:'w',replyId:'reply'}]);
    expect(missingReplyFigures(ref,'reply',h(write('w','ok'),{...text,isStreaming:true}))).toEqual([]);
    expect(missingReplyFigures(ref,'reply',h(write('w','ok'),{...text,content:'[图]('+uri+')'}))).toEqual([]);
    expect(missingReplyFigures(ref,'reply',h(write('w','ok'),text,{...text,id:'final'}))).toEqual([]);
    history.turn.publishedFigures={[uri]:null};
    expect(missingReplyFigures(ref,'reply',history)).toEqual([]);
  });
  it('recognizes only literal reserved URIs, outside Markdown fences',()=>{
    expect(readVisualReference('[图]('+uri+')')).toMatchObject({path:uri,title:'图'});
    for(const s of [uri+'?a=1',uri.replace('clock','../clock'),uri.replace('clock','%63lock')])
      expect(readVisualReference('[图]('+s+')')).toBeUndefined();
    expect(visualReplyParts('~~~md\n[图]('+uri+')\n~~~').filter(v=>typeof v!=='string')).toEqual([]);
  });
});
