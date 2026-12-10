import {KiB,withinBytes,originKey,validOrigin,type VisualOrigin} from '../scope';

function storageKey(origin:VisualOrigin) {
  if(!validOrigin(origin))throw Error('无效的图形来源');
  return 'flint.visual-tools.figure-state.v1:'+originKey(origin);
}
export interface FigureStateSnapshot {origin:VisualOrigin;value:unknown}
/** Never probe other keys or choose a similarly named document. A missing or
 * corrupt record is not durable evidence. Do NOT persist live resource data here. */
export function restoreFigureState(origin:VisualOrigin,snapshot?:FigureStateSnapshot) {
  if(!validOrigin(origin))return null;
  if(snapshot && validOrigin(snapshot.origin) && originKey(snapshot.origin)===originKey(origin)){
    try{const raw=JSON.stringify(snapshot.value);return typeof raw==='string' && withinBytes(raw,32*KiB)?JSON.parse(raw):null;}catch{return null;}
  }
  try{
    const saved=localStorage.getItem(storageKey(origin));
    return saved!==null && withinBytes(saved,32*KiB)?JSON.parse(saved):null;
  }catch{return null;}
}
export function saveFigureState(origin:VisualOrigin,value:unknown,signal:AbortSignal) {
  signal.throwIfAborted();const raw=JSON.stringify(value);
  if(typeof raw!=='string' || !withinBytes(raw,32*KiB))throw Error('状态超过 32 KiB');
  localStorage.setItem(storageKey(origin),raw);
}
