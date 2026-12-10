import {act,type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {afterEach,beforeEach,vi} from 'vitest';
export function viewHarness(){
  const cleanups:Array<()=>Promise<void>>=[];
  beforeEach(()=>vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true));
  afterEach(async()=>{while(cleanups.length)await cleanups.pop()!();vi.unstubAllGlobals();});
  return async(node:ReactNode)=>{
    const el=document.createElement('div');document.body.append(el);const root=createRoot(el);
    const render=(next:ReactNode)=>act(async()=>{root.render(next);});
    let alive=true;
    const close=async()=>{if(alive){alive=false;await act(async()=>root.unmount());el.remove();}};
    cleanups.push(close);await render(node);
    return {el,render,close};
  };
}
