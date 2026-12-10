import atlasCss from '../../../../../shared/visualize/regional-map.css?raw';
import {KiB,withinBytes} from '../scope';

// Load topology as fixed local assets only on atlas intent. The browser worker
// checks each layer digest before parsing. No place names leave this process.
const assets=import.meta.glob<string>('../../../../../../third_party/visualize/atlas/*.json',{
  import:'default',query:'?url&no-inline',eager:true,
});
async function project(spec:unknown,signal?:AbortSignal):Promise<string>{
  signal?.throwIfAborted();
  const urls=Object.fromEntries(Object.entries(assets).map(([path,url])=>[path.split('/').pop()!.slice(0,-5),new URL(url,location.href).href]));
  const worker=new Worker(new URL('./regionalProjection.js',import.meta.url),{type:'module'});
  return new Promise((resolve,reject)=>{
    const finish=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);worker.terminate();};
    const abort=()=>{finish();reject(new DOMException('已取消','AbortError'));};
    const timer=setTimeout(()=>{finish();reject(Error('离线地图投影超时'));},15000);
    worker.onmessage=({data})=>{finish();if(typeof data.svg!=='string'||!withinBytes(data.svg,1024*KiB))reject(Error(data.issue||'无法绘制离线地图'));else resolve(data.svg);};
    worker.onerror=()=>{finish();reject(Error('无法载入离线地图图层'));};
    signal?.addEventListener('abort',abort,{once:true});
    worker.postMessage({spec,urls,language:document.documentElement.lang,labels:{north:'N',km:'km',m:'m'}});
  });
}
export async function materializeAtlas(source:string,signal?:AbortSignal) {
  signal?.throwIfAborted();
  if(!withinBytes(source,1024*KiB))throw Error('地图声明超过上限');
  const doc=document.createElement('template');doc.innerHTML=source;
  const declarations=doc.content.querySelectorAll('script[type="application/json"][data-visual-atlas="1"]');
  if(declarations.length>8)throw Error('地图数量超过上限');
  for(const declaration of declarations){
    const spec=JSON.parse(declaration.textContent??'null');
    if(!spec || spec.detail==='street')throw Error('此街区图缺少生成端的底图快照；不会联网查询位置');
    const svg=await project(spec,signal);
    const drawing=document.createElement('template');drawing.innerHTML=svg;
    const style=document.createElementNS('http://www.w3.org/2000/svg','style');style.textContent=atlasCss;
    drawing.content.querySelector('svg')?.prepend(style);
    const credit=document.createElement('small');credit.textContent='Natural Earth · 离线区域图';
    declaration.replaceWith(drawing.content,credit);
  }
  const html=doc.innerHTML;if(!withinBytes(html,1024*KiB))throw Error('投影超出 Figure 容量');
  return html;
}
