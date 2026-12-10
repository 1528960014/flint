import {expect,it,vi} from 'vitest';
import type {EditorAiEvent,EditorAiPort} from '@/daemon-sdk/domains/document-tools/types';
import {InlineRewrite} from './inlineAi';
function harness(){
  const taps=new Map<EditorAiEvent,(v:unknown)=>void>(),off=vi.fn();
  const port:EditorAiPort={listen:(k,fn)=>{taps.set(k,fn);return off;},start:vi.fn(async()=>{}),cancel:vi.fn(async()=>{})};
  let fresh=true;const target={current:()=>fresh,apply:vi.fn(),selected:'old'};
  const ai=new InlineRewrite(port); const send=(k:EditorAiEvent,id:string,fields={})=>taps.get(k)!({requestId:id,...fields});
  const id=()=>vi.mocked(port.start).mock.calls.at(-1)![0];
  return {port,target,ai,id,send,taps,off,move:()=>{fresh=false;}};
}
it('subscribes to all request-scoped events BEFORE invoking; chunks only build a preview',async()=>{
  const {port,target,ai,id,send,taps}=harness();vi.mocked(port.start).mockImplementation(async requestId=>{
    expect([...taps.keys()]).toEqual(['text-chunk','completed','error']);
    send('text-chunk',requestId,{text:'draft'});send('text-chunk','other',{text:'bad'});
  });
  await ai.start(target,'revise');expect(ai.getSnapshot().text).toBe('draft');expect(()=>ai.apply()).toThrow();
  send('completed',id(),{fullText:'final'});expect(target.apply).not.toHaveBeenCalled();ai.apply();
  expect(target.apply).toHaveBeenCalledWith('final');
});
it('cancels before RPC, ignores already queued callbacks even after another rewrite starts',async()=>{
  const {port,target,ai,id,taps,off}=harness();await ai.start(target,'first');const first=id(),late=[...taps.values()];
  ai.cancel();expect(port.cancel).toHaveBeenCalledWith(first);expect(off).toHaveBeenCalledTimes(3);
  await ai.start(target,'second');
  for(const fn of late)fn({requestId:first,text:'late',fullText:'late'});
  expect(ai.getSnapshot()).toMatchObject({status:'streaming',text:''});expect(target.apply).not.toHaveBeenCalled();
});
it('refuses stale selection/version and does not turn provider errors into draft text',async()=>{
  const {target,ai,id,send,move}=harness();await ai.start(target,'revise');send('error',id(),{error:'No model'});
  expect(ai.getSnapshot().error).toBe('No model');await ai.start(target,'again');send('completed',id(),{fullText:'preview'});
  move();expect(()=>ai.apply()).toThrow('changed');expect(target.apply).not.toHaveBeenCalled();
});
it('a route cancellation while the start acknowledgement is in flight also retires the accepted request',async()=>{
  const {port,target,ai,id}=harness();let accept!:()=>void;
  vi.mocked(port.start).mockImplementation(()=>new Promise<void>(r=>{accept=r;}));
  const running=ai.start(target,'revise'),request=id();ai.cancel();accept();await running;
  expect(vi.mocked(port.cancel).mock.calls).toEqual([[request],[request]]);
  expect(ai.getSnapshot()).toMatchObject({status:'idle',text:''});expect(target.apply).not.toHaveBeenCalled();
});
