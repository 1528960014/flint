import {presentationEvent} from './presentation';
import { KiB, withinBytes } from '../scope';
export const MAX_MESSAGE=32*KiB;
const {z}=await import('zod/v4');
const message=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('external-link'),href:z.string().max(4096).refine(value=>{
    try{const url=new URL(value);return url.protocol==='https:' && !url.username && !url.password;}catch{return false;}
  })}),
  z.strictObject({type:z.literal('presentation'),event:presentationEvent}),
  z.strictObject({type:z.literal('height'),height:z.number().finite().min(0).max(100000)}),
  z.strictObject({type:z.literal('state'),id:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),value:z.json()}),
  z.strictObject({type:z.literal('follow-up'),prompt:z.string().trim().min(1).max(4096)}),
]);
/** Only strings are legal wire packets. Never stringify an unbounded structured
 * clone (cyclic objects, Blobs, transferables, etc.) to discover its size. */
export function decodeFigureMessage(raw:unknown){
  if(typeof raw!=='string' || !withinBytes(raw,MAX_MESSAGE))return null;
  try {
    const parsed=JSON.parse(raw,(k,v:unknown)=>{if(['__proto__','prototype','constructor'].includes(k))throw Error();return v;});
    const res=message.safeParse(parsed);return res.success?res.data:null;
  }catch{return null;}
}
export function acceptFigurePort(event:MessageEvent,frame:HTMLIFrameElement,nonce:string,kind:'visual-ready'|'visual-inspect'){
  if(!frame.contentWindow || event.source!==frame.contentWindow || event.origin!=='null' || event.ports.length!==1 ||
    event.data!==kind+':'+nonce) return null;
  return event.ports[0]??null;
}
