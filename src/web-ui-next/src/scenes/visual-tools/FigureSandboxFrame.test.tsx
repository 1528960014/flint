import {act} from 'react';
import {describe,it,expect,vi} from 'vitest';
import {mount,frames,click} from '@/ui/primitives/__tests__/harness';
import {FigureSandboxFrame} from './FigureSandboxFrame';
const origin={sessionId:'s',turnId:'t',itemId:'i',revision:'r',ownerId:'o',workspaceId:'w'};
type PacketPort={onmessage:((e:{data:unknown;ports:unknown[]})=>Promise<void>)|null;postMessage:ReturnType<typeof vi.fn>;close:ReturnType<typeof vi.fn>};
async function attach(frame:HTMLIFrameElement){
  const nonce=frame.srcdoc.match(/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i)?.[0];expect(nonce).toBeTruthy();
  const port:PacketPort={onmessage:null,postMessage:vi.fn(),close:vi.fn()};
  await act(async()=>{window.dispatchEvent(Object.assign(new Event('message'),{source:frame.contentWindow,origin:'null',data:'visual-ready:'+nonce,ports:[port]}));});
  return {port,send:async(packet:unknown)=>act(async()=>port.onmessage!({data:JSON.stringify(packet),ports:[]}))};
}
describe('Figure mounted boundary',()=>{
  it('right slot cannot save or follow, even for valid packets; the main-slot action is scoped',async()=>{
    const save=vi.fn(),follow=vi.fn(),open=vi.fn();
    const v=await mount(<FigureSandboxFrame placement="right" origin={origin} title="Figure" source="<p>Only read</p>" onSaveState={save} onFollowUp={follow} onOpenMain={open}/>);
    await frames();const node=v.host.querySelector('iframe')!,{port,send}=await attach(node);
    expect(node.hasAttribute('inert')).toBe(true);
    await send({type:'state',id:1,value:{n:2}});await send({type:'follow-up',prompt:'No'});
    expect(port.postMessage).toHaveBeenCalledWith({type:'state-result',id:1,ok:false});expect(save).not.toHaveBeenCalled();expect(follow).not.toHaveBeenCalled();
    await click([...v.host.querySelectorAll('button')].find(b=>b.textContent==='在主面板打开')!);expect(open).toHaveBeenCalledWith(origin);
  });
  it('keeps control adjustments local to this port; a follow-up requires the owner button',async()=>{
    const follow=vi.fn();
    const v=await mount(<FigureSandboxFrame origin={origin} title="Tweak" source="<p>Figure</p>" onFollowUp={follow}/>);await frames();
    const {send,port}=await attach(v.host.querySelector('iframe')!);
    await send({type:'presentation',event:{op:'group',group:{registrationId:'g',targets:[{id:'t',visible:true,label:'Plot'}],
      annotationControls:{controls:[{callback:'cb',label:'开启',type:'toggle',currentValue:false}]}}}});
    const b=(label:string)=>[...v.host.querySelectorAll('button')].find(n=>n.textContent===label)!;
    await click(b('调整图形'));await click(v.host.querySelector<HTMLElement>('[role=switch]')!);
    const post=port.postMessage.mock.calls.filter(([msg])=>msg.type==='presentation').at(-1)![0];
    expect(post.globals.visualizationAnnotation.changes).toMatchObject([{registrationId:'g',annotationControlChanges:[{callback:'cb',value:true}]}]);
    expect(follow).not.toHaveBeenCalled();await click(b('使用这些调整追问'));expect(follow).toHaveBeenCalledWith(origin,expect.stringContaining('Plot · 开启 = true'));
  });
  it('closes the bound port and aborts persistence; arbitrary guest operations never reach the owner',async()=>{
    let complete!:()=>void;
    const save=vi.fn((_o:typeof origin,_v:unknown,_signal:AbortSignal)=>new Promise<void>(ok=>{complete=ok;})),follow=vi.fn();
    const v=await mount(<FigureSandboxFrame origin={origin} title="Demo" source="<b>Demo</b>" onSaveState={save} onFollowUp={follow}/>);await frames();
    const f=v.host.querySelector('iframe')!;
    expect(f.getAttribute('sandbox')).toBe('allow-scripts');expect(f.getAttribute('referrerpolicy')).toBe('no-referrer');
    const nonce=f.srcdoc.match(/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/i)?.[0];expect(nonce).toBeTruthy();
    const port={onmessage:undefined as undefined|((e:{data:unknown;ports:unknown[]})=>Promise<void>),postMessage:vi.fn(),close:vi.fn()};
    const ready=(source:unknown)=>window.dispatchEvent(Object.assign(new Event('message'),{source,origin:'null',data:'visual-ready:'+nonce,ports:[port]}));
    await act(async()=>{ready(window);});expect(port.onmessage).toBeUndefined();
    await act(async()=>{ready(f.contentWindow);});expect(port.onmessage).toBeTypeOf('function');
    await act(async()=>{await port.onmessage!({ports:[],data:'{"type":"invoke","method":"read"}'});await port.onmessage!({ports:[],data:'{"type":"follow-up","prompt":"请确认"}'});});
    expect(save).not.toHaveBeenCalled();expect(follow).not.toHaveBeenCalled();expect(v.host.textContent).toContain('将以上内容用于追问');
    const pending=port.onmessage!({ports:[],data:'{"type":"state","id":2,"value":{"page":1}}'});
    expect(save.mock.calls[0]?.slice(0,2)).toEqual([origin,{page:1}]);
    await v.unmount();expect(save.mock.calls[0]?.[2].aborted).toBe(true);expect(port.close).toHaveBeenCalledOnce();
    complete();await pending;expect(port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({type:'state-result'}));
  });
});
