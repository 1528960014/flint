import {act} from 'react';
export async function until<T>(read:()=>T|null|undefined|false){
  const deadline=Date.now()+5500;
  for(;;){const result=read();if(result)return result;if(Date.now()>deadline)throw Error('Condition not reached: '+document.body.textContent?.slice(-500));
    await act(async()=>{await new Promise(r=>setTimeout(r,25));});}
}
export const button=(label:string,root:ParentNode=document)=>[...root.querySelectorAll('button')].find(b=>b.textContent===label || b.getAttribute('aria-label')===label);
