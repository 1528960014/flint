import { useCallback, useEffect, useRef, useState } from 'react';

export function useAction() {
  const [busy,setBusy]=useState(false),[message,report]=useState(''),[error,fail]=useState('');
  const locked=useRef(false),generation=useRef(0);
  useEffect(()=>()=>{generation.current++;},[]);
  const run=useCallback(async(fn:()=>Promise<unknown>,success='')=>{
    if(locked.current)return;
    const id=generation.current;
    locked.current=true;setBusy(true);report('');fail('');
    try{await fn();if(id===generation.current)report(success);}
    catch(e){if(id===generation.current)fail(String(e));}
    finally{locked.current=false;if(id===generation.current)setBusy(false);}
  },[]);
  return {busy,run,error,feedback:error?<p role="alert" className="text-danger">{error}</p>:message?<p role="status">{message}</p>:null};
}
