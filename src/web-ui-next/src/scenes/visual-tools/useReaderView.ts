import {useState} from 'react';
import {KiB,withinBytes} from '@/domains/visual-tools/scope';

interface ReaderView {group:string;row:number;hidden:string[];limit:number}
const defaults:ReaderView={group:'',row:0,hidden:[],limit:0};
function restore(key?:string):ReaderView{
  try{
    const raw=key && localStorage.getItem(key);if(!raw || !withinBytes(raw,16*KiB))return defaults;
    const v=JSON.parse(raw);
    if(typeof v.group!=='string' || !/^\d{0,5}$/.test(v.group) || !Number.isSafeInteger(v.row) || v.row<0 ||
       !Number.isSafeInteger(v.limit) || v.limit<0 || !Array.isArray(v.hidden) || v.hidden.length>128 ||
       v.hidden.some((s:unknown)=>typeof s!=='string'||s.length>2048))return defaults;
    return {group:v.group,row:v.row,hidden:v.hidden,limit:v.limit};
  }catch{return defaults;}
}
/** The key is the full immutable origin + chart id, or absent for a transient
 * surface. No saved data rows or "nearest" session/filename lookups. */
export function useReaderView(identity?:string,readOnly=false){
  const key=identity && 'flint.visual-tools.reader.v1:'+identity;
  const [view,setView]=useState(()=>restore(key)),[saveFailed,fail]=useState(false);
  function update(patch:Partial<ReaderView>){
    const next={...view,...patch};setView(next);
    if(key && !readOnly){
      try{const raw=JSON.stringify(next);if(!withinBytes(raw,16*KiB))throw Error();localStorage.setItem(key,raw);fail(false);}
      catch{fail(true);}
    }
  }
  return {view,update,saveFailed};
}
