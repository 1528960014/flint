import {webcrypto} from 'node:crypto';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {bindDocumentPort,type BoundTransport,type DocumentOrigin} from './index';
import {createWorkspacePublisher,sha256} from './bytes';
beforeEach(()=>vi.stubGlobal('crypto',webcrypto));afterEach(()=>vi.unstubAllGlobals());
const origin:DocumentOrigin={workspaceId:'w',workspacePath:'/w',surfaceId:'exec',kind:'ssh',connectionId:'conn'};
const makeRoute=()=>({invoke:vi.fn<BoundTransport['invoke']>(),listen:vi.fn(()=>()=>{})});
it('only reads scoped binary base64, never guesses CAS/upload from a command name; no local compiler for SSH',async()=>{
  const route=makeRoute();route.invoke.mockResolvedValueOnce('/wA=');
  const host=bindDocumentPort({origin,transport:route,assertCurrent:()=>{}});
  expect(await host.read('a.pdf')).toEqual(Uint8Array.of(255,0));
  expect(route.invoke).toHaveBeenCalledWith('read_file_content',{request:{workspaceId:'w',workspacePath:'/w',connectionId:'conn',remote:true,filePath:'a.pdf',encoding:'base64'}},
    expect.objectContaining({idempotent:true}));
  expect(host.write).toBeUndefined();expect(host.compile).toBeUndefined();expect(host.ai).toBeUndefined();
  route.invoke.mockResolvedValueOnce({content:'not binary'});await expect(host.read('x')).rejects.toThrow();
  route.invoke.mockResolvedValueOnce({encoding:'base64',content:'eA==',truncated:true});await expect(host.read('x')).rejects.toThrow();
  expect(()=>bindDocumentPort({origin:{...origin,kind:'peer'},assertCurrent:()=>{}})).toThrow();
});
it('never switches an in-flight read to a different workspace',async()=>{
  let current=true;const route=makeRoute();route.invoke.mockImplementation(async()=>{current=false;return 'AA==';});
  const host=bindDocumentPort({origin,transport:route,assertCurrent(){if(!current)throw new Error('stale');}});
  await expect(host.read('x')).rejects.toThrow('stale');expect(route.invoke).toHaveBeenCalledTimes(1);
});
it('routes editor_ai and compiler requests to the captured execution host, keeps errors/logs',async()=>{
  const route=makeRoute(),host=bindDocumentPort({origin:{...origin,kind:'peer'},transport:route,editorAi:true,executionHostLatex:true,assertCurrent:()=>{}});
  const fn=vi.fn();host.ai!.listen('completed',fn);await host.ai!.start('token','rewrite');await host.ai!.cancel('token');
  expect(route.listen).toHaveBeenCalledWith('editor-ai://completed',fn);
  expect(route.invoke.mock.calls.slice(0,2).map(c=>[c[0],c[1].request])).toEqual([
    ['editor_ai_stream',expect.objectContaining({requestId:'token',prompt:'rewrite',workspaceId:'w'})],
    ['editor_ai_cancel',expect.objectContaining({requestId:'token'})]]);
  route.invoke.mockResolvedValueOnce({pdfBase64:'JVBERg==',log:'tex output'});const log=vi.fn();
  expect(Array.from(await host.compile!('main.tex','xelatex',log))).toEqual([37,80,68,70]);expect(log).toHaveBeenCalledWith('tex output');
  expect(route.invoke.mock.calls.at(-1)?.slice(0,2)).toEqual(['compile_workspace_latex',{request:expect.objectContaining({filePath:'main.tex',engine:'xelatex',workspaceId:'w'})}]);
  route.invoke.mockRejectedValueOnce(new Error('TeX Live not on PATH'));await expect(host.compile!('a.tex','pdflatex',log)).rejects.toThrow('PATH');
});
it('reconciles a lost append receipt by exact host cursor, never resends committed bytes',async()=>{
  const bytes=new Uint8Array(230_000).fill(17),expectedHash='a'.repeat(64);
  let next=0,lost=false;const offsets:number[]=[],actions:string[]=[];
  const hash=await sha256(bytes);
  await createWorkspacePublisher(async req=>{
    actions.push(String(req.action));
    if(req.action==='begin')expect(req).toMatchObject({expectedHash,sha256:hash,totalBytes:230000});
    if(req.action==='append') {
      expect(req.offset).toBe(next);offsets.push(next);next+=atob(String(req.contentBase64)).length;
      if(!lost){lost=true;throw new Error('ACK lost');}
    }
    return {transferId:req.transferId,totalBytes:bytes.length,nextOffset:next,completed:req.action==='finish'};
  })('a.pdf',bytes,expectedHash);
  expect(actions).toEqual(['begin','append','status','append','finish']);expect(offsets).toEqual([0,192*1024]);
});
it('does not accept the daemon legacy staging response and never publishes an invalid transfer',async()=>{
  const call=vi.fn(async()=>({uploadId:'u',bytesWritten:1,status:'ok'}));
  await expect(createWorkspacePublisher(call)('x',Uint8Array.of(1),'')).rejects.toThrow('cursor');
  expect(call).toHaveBeenCalledTimes(2);
});
it('resumes the same staged transfer after an offline status check, never duplicates the first chunk', async () => {
  let cursor=0, offline=true;
  const ids=new Set<string>(), offsets:number[]=[], bytes=new Uint8Array(240_000);
  const publish=createWorkspacePublisher(async req => {
    ids.add(String(req.transferId));
    if(req.action==='append'){
      expect(req.offset).toBe(cursor);offsets.push(cursor);cursor+=atob(String(req.contentBase64)).length;
      if(offline)throw new Error('connection lost');
    }
    if(offline && req.action==='status')throw new Error('offline');
    return {transferId:req.transferId,totalBytes:bytes.length,nextOffset:cursor,completed:req.action==='finish'};
  });
  await expect(publish('a.pdf',bytes,'')).rejects.toThrow('offline');
  offline=false;await publish('a.pdf',bytes,'');
  expect(ids.size).toBe(1);expect(offsets).toEqual([0,192*1024]);
});
it('subscribes to negotiated compiler logs before invoking and retires the subscription on completion',async()=>{
  let listener:(line:string)=>void=()=>{};const off=vi.fn(), seen:string[]=[];
  const route={...makeRoute(),watchCompileLog:vi.fn((_id:string,fn:(s:string)=>void)=>{listener=fn;return off;})};
  route.invoke.mockImplementation(async(_,args)=>{
    expect((args.request as Record<string,unknown>).requestId).toBe(route.watchCompileLog.mock.calls[0]![0]);
    listener('running on execution host');expect(seen).toEqual(['running on execution host']);
    return {pdfBase64:'JVBERg==',log:'running on execution host'};
  });
  const port=bindDocumentPort({origin,transport:route,executionHostLatex:true,assertCurrent:()=>{}});
  await port.compile!('a.tex','xelatex',s=>seen.push(s));expect(off).toHaveBeenCalledOnce();
  listener('late');expect(seen).toEqual(['running on execution host']);
});
