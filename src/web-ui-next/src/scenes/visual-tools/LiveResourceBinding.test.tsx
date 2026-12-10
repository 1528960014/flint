import {act} from 'react';
import {it,expect,vi} from 'vitest';
import {mount,click} from '@/ui/primitives/__tests__/harness';
import {until,button} from './__tests__/waitFor';
import {LiveResourceBinding} from './LiveResourceBinding';
import type {ResourceApi} from '@/domains/visual-tools/liveResource';

it('never discovers or reads on mount, and a detached peer cannot deliver late bytes',async()=>{
  let finish!:(value:unknown)=>void;
  const owner=new AbortController(),sample={uri:'resource://chosen',name:'Source'};
  const api:ResourceApi={lease:{ownerId:'peer',workspaceId:'w',control:'peer',execution:'local',signal:owner.signal,
    assertCurrent:()=>owner.signal.throwIfAborted(),allowsServer:()=>true,allowsResource:()=>true},
    discover:vi.fn(async()=>[{id:'server',name:'Visible'}]),list:vi.fn(async()=>[sample]),
    read:vi.fn(()=>new Promise(ok=>{finish=ok;}))};
  const data=vi.fn(),clear=vi.fn();
  const v=await mount(<LiveResourceBinding api={api} format="json" onData={data} onClear={clear}/>);
  expect(v.host.textContent).toContain('远端设备');
  expect(api.discover).not.toHaveBeenCalled();await click(button('浏览资源',v.host)!);
  const select=async(label:string,value:string)=>{
    const input=await until(()=>v.host.querySelector<HTMLSelectElement>('select[aria-label="'+label+'"]'));
    await act(async()=>{input.value=value;input.dispatchEvent(new Event('change',{bubbles:true}));});
  };
  expect(api.list).not.toHaveBeenCalled();await select('资源服务器','server');expect(api.read).not.toHaveBeenCalled();
  await select('绑定资源',sample.uri);await until(()=>vi.mocked(api.read).mock.calls.length===1);
  await act(async()=>owner.abort());expect(v.host.textContent).toContain('取消');
  finish({contents:[{...sample,text:'{"late":true}'}]});await act(async()=>{});
  expect(data).not.toHaveBeenCalled();expect(v.host.querySelector('select')).toBeNull();expect(clear).toHaveBeenCalled();
});
