import {safeKey} from './genUIContract';
import {genUIContentKey,recordedGenUIState,validateGenUIState} from './genUIState';
import type {GenUIAppDefinition,GenUIAppState} from './genUITypes';
import {KiB,withinBytes,originKey,validOrigin,type VisualOrigin} from '../scope';

export interface GenUIStateSnapshot {origin:VisualOrigin;definitionKey:string;values:GenUIAppState}

/** An explicit per-origin handle, not a process-global cache keyed by a model's app id. */
export function createGenUIReplay(origin:VisualOrigin,app:GenUIAppDefinition,persisted?:GenUIStateSnapshot) {
  if(!validOrigin(origin))throw Error('缺少卡片来源');
  const key=originKey(origin),definitionKey=genUIContentKey(app);
  if(persisted && (!validOrigin(persisted.origin) || originKey(persisted.origin)!==key || persisted.definitionKey!==definitionKey))throw Error('恢复记录与此卡片来源或版本不匹配');
  function checked(value:GenUIAppState){
    if(!withinBytes(JSON.stringify(value),64*KiB)||Object.keys(value).some(k=>!safeKey(k)))throw Error('状态无效或超过上限');
    const issue=validateGenUIState(app,value)[0];if(issue)throw Error(issue.path+': '+issue.message);
    return Object.freeze(structuredClone(value));
  }
  let current={values:checked(recordedGenUIState(app,persisted?.values)),view:{} as Readonly<Record<string,string|number|boolean>>};
  const listeners=new Set<()=>void>();
  const notify=()=>{for(const cb of listeners)cb();};
  return {key,definitionKey,origin:{...origin},
    getSnapshot:()=>current,
    subscribe:(cb:()=>void)=>{listeners.add(cb);return ()=>{listeners.delete(cb);};},
    replace(values:GenUIAppState){current={...current,values:checked(values)};notify();},
    setView(path:string,value:string|number|boolean){current={...current,view:{...current.view,[path]:value}};notify();},
  };
}
export type GenUIReplay=ReturnType<typeof createGenUIReplay>;
