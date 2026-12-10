import {describe, expect, it} from 'vitest';
import {resolveVisualSnapshot, type VisualHistory, type VisualHistoryItem} from './writeSnapshot';
const uri='openbitfun://current-session/artifacts/visualizations/v2/report.html';
const data=uri.replace('report.html','frozen/data.csv'), lib='openbitfun://current-session/artifacts/library/libfile_r';
const ref={ownerId:'host',workspaceId:'repo',sessionId:'sess',turnId:'turn',replyId:'reply',uri};
const declaration={stats:{type:'tool',tool:'Summary',arguments:{a:1,b:2},refreshIntervalSeconds:60},
  table:{type:'file',path:'./frozen/data.csv'},lib:{type:'library',libraryFileId:'libfile_r',refreshIntervalSeconds:15}};
const source='<!-- vis-bindings\n'+JSON.stringify(declaration)+'\n-->\n<script>document.title="Report"</script>';
const receipt=(id:string,path:string,text:string):VisualHistoryItem=>({id,type:'tool',toolName:'Write',status:'completed',
  toolCall:{id:'call-'+id,input:{payload:'+++ '+path+'\n'+text}},toolResult:{success:true,result:{file_path:path,content_bytes:new TextEncoder().encode(text).length}}});
const stats=(id:string,n:unknown):VisualHistoryItem=>({id,type:'tool',toolName:'CallDeferredTool',status:'completed',
  toolCall:{input:{tool_name:'Summary',args:{b:2,a:1}}},toolResult:{success:true,result:n}});
const reply={type:'text',id:'reply'};
const turn=(...items:VisualHistoryItem[]):VisualHistory=>({...ref,turn:{id:'turn',status:'completed',modelRounds:[{items}]}});
async function read(history:VisualHistory) {
  const snap=resolveVisualSnapshot(ref,history);if(snap.status!=='ready')throw Error('Missing fixture');
  return snap.loadBindings!();
}
describe('historical bindings without a filesystem or tool dispatcher',()=>{
  it('takes exact relative sidecars, library files and argument-matched results, only before the producing call',async()=>{
    const history=turn(stats('a',{count:0}),receipt('lib',lib,'库'),receipt('csv',data,'值,7'),
      receipt('wrong-path',data.replace('/frozen/','/other/'),'same basename'),
      {...stats('child',{count:8}),subagentSessionId:'other'},
      {...stats('unknown-child',2),isSubagentItem:true},{...stats('imported',3),importedSource:'foreign'},
      {...stats('args',4),toolCall:{input:{tool_name:'Summary',args:{a:2,b:1}}}},
      receipt('figure',uri,source),stats('after-write',5),reply,receipt('after-reply',lib,'wrong'));
    expect(await read(history)).toEqual({stats:{kind:'json',value:{count:0}},lib:{kind:'file',value:{name:'libfile_r',text:'库',mimeType:'application/octet-stream'}},
      table:{kind:'file',value:{name:'data.csv',text:'值,7',mimeType:'text/csv'}}});
    expect(resolveVisualSnapshot({...ref,receiptId:'call-figure'},history)).toMatchObject({status:'ready',origin:{revision:'figure'}});
    expect(resolveVisualSnapshot({...ref,ownerId:'other'},history)).toEqual({status:'missing'});
  });
  it('honors checked values, does not fall back through a truncated or oversize latest match',async()=>{
    const fig=receipt('fig',uri,source);Object.assign(fig.toolResult!.result as object,{visualization_checked:true,visualization_bindings:{lib:{kind:'file',value:{name:'report',text:'checked',mimeType:'text/plain'}}}});
    const broken=receipt('new',data,'雨');(broken.toolResult!.result as Record<string,unknown>).content_bytes=1;
    expect(await read(turn(receipt('old',data,'old'),stats('ok',0),stats('big','雨'.repeat(11000)),broken,receipt('l',lib,'other'),fig,reply)))
      .toEqual({lib:{kind:'file',value:{name:'report',text:'checked',mimeType:'text/plain'}}});
  });
  it('anchors script-generated seals at their final parent reply, never fills from conflicting writes or imported replies',async()=>{
    const history=turn(stats('a',false),reply,stats('b',true));
    history.turn.publishedFigures={[uri]:{source,contentBytes:new TextEncoder().encode(source).length}};
    expect(await read(history)).toEqual({stats:{kind:'json',value:false}});
    history.turn.modelRounds=[{items:[stats('a',false),receipt('old',uri,'<p>other</p>'),reply]}];
    expect(await read(history)).toEqual({});
    history.turn.modelRounds=[{items:[{...reply,importedSource:'foreign'}]}];
    expect(resolveVisualSnapshot(ref,history)).toEqual({status:'missing'});
  });
});
