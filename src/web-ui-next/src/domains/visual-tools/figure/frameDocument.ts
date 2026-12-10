import guest from './bridgeGuest.js?raw';
import tabs from './tabsGuest.js?raw';
import controls from './designGuest.js?raw';
import inspect from './inspectGuest.js?raw';
import {readBindings,type BoundValue} from './bindings';
import {cachedVisualRuntime} from './offlineAssets';
import {KiB,withinBytes} from '../scope';
import {guestVariables as figureStyle,guestMotionCss,type VisualPalette} from '../palette';
export {figureStyle};

export const figureCsp = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'", "frame-src 'none'",
  "connect-src 'none'", "worker-src 'none'", "script-src 'unsafe-inline' blob: data:",
  "style-src 'unsafe-inline'", "img-src data: blob:", "font-src data:", "media-src blob: data:", "webrtc 'block'",
].join('; ');
const header='<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+figureCsp+
  '"><meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">';
const script=(source:string)=>'<script>'+source.replace(/<\/script/gi,'<\\/script')+'</script>';
const literal=(v:unknown)=>JSON.stringify(v).replace(/</g,'\\u003c');
function checkedBinding(entry:unknown):entry is BoundValue {
  if(!entry || typeof entry!=='object' || !('kind' in entry) || !('value' in entry))return false;
  if(Object.keys(entry).some(k=>k!=='kind' && k!=='value'))return false;
  if(entry.kind==='json'){const json=JSON.stringify(entry.value);return typeof json==='string' && withinBytes(json,32*KiB);}
  if(entry.kind==='image')return typeof entry.value==='string' && /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(entry.value) && withinBytes(entry.value,360*KiB);
  const file=entry.value;
  if(entry.kind!=='file'||!file||typeof file!=='object'||!('name' in file)||typeof file.name!=='string'||file.name.length>512)return false;
  if(Object.keys(file).some(k=>!['name','mimeType','text','base64'].includes(k)) || !('mimeType' in file) || typeof file.mimeType!=='string' || file.mimeType.length>128 || ('base64' in file && 'text' in file))return false;
  if('base64' in file)return typeof file.base64==='string' && file.base64.length<=349528 && atob(file.base64).length<=256*KiB;
  return 'text' in file && typeof file.text==='string' && withinBytes(file.text,256*KiB);
}
export async function buildFigureDocument(source:string,state:unknown,bindings:Record<string,unknown>|undefined,palette:VisualPalette,signal?:AbortSignal){
  signal?.throwIfAborted();
  if(!withinBytes(source,1024*KiB))throw Error('Figure 源码超过 1 MiB');
  if(!withinBytes(JSON.stringify(state??null),32*KiB))throw Error('Figure 状态超过 32 KiB');
  const declarations=readBindings(source); if(!declarations)throw Error('无效的资源声明');
  const values:Record<string,BoundValue>={};
  for(const [name,decl] of Object.entries(declarations)) {
    const previous=bindings && Object.hasOwn(bindings,name)?bindings[name]:(decl.type==='json'?{kind:'json',value:decl.value}:undefined);
    // Old receipts sometimes contain only the remote URL. It is missing offline,
    // not permission to download from the producing user's network.
    if(decl.type==='image' && (previous as BoundValue|undefined)?.kind==='image' && (previous as BoundValue).value===decl.url)continue;
    if(previous!==undefined){
      const kind=decl.type==='file'||decl.type==='library'?'file':decl.type==='image'?'image':'json';
      if(!checkedBinding(previous)||previous.kind!==kind) throw Error('快照中的绑定资源无效：'+name);
      values[name]=previous;
    }
  }
  if(source.includes('data-visual-atlas')){
    const {materializeAtlas}=await import('./regionalAtlas');source=await materializeAtlas(source,signal);
  }
  signal?.throwIfAborted();
  const nonce=crypto.randomUUID(), cache=await cachedVisualRuntime(source);
  let libs=cache.scripts;
  if(/\becharts\s*\./.test(source)){
    const [runtime,{default:theme}]=await Promise.all([import('./guestECharts').then(m=>m.guestECharts(signal)),import('./chartTheme.js?raw')]);
    libs+=script(runtime)+script(theme);
  }
  signal?.throwIfAborted();
  const initial=literal({state:state??null,values,declarations,style:figureStyle(palette)});
  const inner=header+'<style>body{margin:0;background:var(--background);color:var(--foreground);font:14px var(--font-sans,system-ui)}button,input,select{font:inherit}[hidden]{display:none!important}'+guestMotionCss+'</style><body>'+
    '<script type="application/json" id="flint-initial">'+initial+'</script>'+script(guest)+script(inspect)+script(controls)+libs+script(tabs)+cache.fragment;
  // This trusted outer frame's frame-src policy also blocks outbound self-navigation
  // by the authored inner document. No data traffic uses the global message bus.
  const outer=header+'<style>html,body,iframe{margin:0;width:100%;height:100%;display:block;border:0}</style><body>'+script(
    "const frame=document.createElement('iframe');frame.sandbox='allow-scripts';frame.referrerPolicy='no-referrer';frame.title='Figure';"+
    "const accepted=new Set();addEventListener('message',e=>{if(e.source!==frame.contentWindow||e.origin!=='null'||e.ports.length!==1||"+
    "!['visual-ready','visual-inspect'].includes(e.data)||accepted.has(e.data))return;accepted.add(e.data);parent.postMessage(e.data+':'+"
    +literal(nonce)+",'*',[e.ports[0]]);});frame.srcdoc="+literal(inner)+";document.body.append(frame);");
  return {srcdoc:outer,nonce,declarations,available:Object.keys(values)};
}
