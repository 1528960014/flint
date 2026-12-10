import {lazy,Suspense,useEffect,useRef,useState,type ReactNode} from 'react';
import {Badge,Button} from '@/ui/primitives';
import {safeLink,type OpenNode} from '@/domains/visual-tools/genui/genUIOpenUI';
import type {VisualSpec} from '@/domains/visual-tools/visual/document';
const Spec=lazy(()=>import('../VisualSpecView').then(m=>({default:m.VisualSpecView})));
const num=(v:unknown,fallback=0)=>typeof v==='number' && Number.isFinite(v)?v:fallback;
export function OpenMath({tex,inline}:{tex:string;inline:boolean}){
  const el=useRef<HTMLSpanElement>(null),[error,set]=useState('');
  useEffect(()=>{const target=el.current;let live=true;set('');
    import('katex').then(({default:kt})=>{if(live && target)kt.render(tex,target,
      {output:'mathml',displayMode:!inline,trust:false,strict:'error',throwOnError:true,maxExpand:500,maxSize:12});})
      .catch(()=>{if(live)set('公式无法排版：'+tex);});
    return ()=>{live=false;target?.replaceChildren();};
  },[tex,inline]);
  return <span data-slot="openui-math"><span ref={el}/>{error}</span>;
}
const colors:Record<string,string>={primary:'var(--flint-accent)',accent:'var(--flint-accent)',success:'var(--flint-success)',danger:'var(--flint-danger)',warning:'var(--flint-warning)',muted:'var(--flint-text-muted)',none:'none'};
export function OpenShape({node,children}:{node:OpenNode;children:ReactNode}){
  const p=node.props,n=(k:string)=>num(p[k]),str=(k:string)=>typeof p[k]==='string'?p[k] as string:'';
  const paint=(v:unknown)=>typeof v==='string' && Object.hasOwn(colors,v)?colors[v]:typeof v==='string' && /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(v)?v:'currentColor';
  const attrs={fill:p.fill===undefined && p.stroke?'none':paint(p.fill),stroke:p.stroke?paint(p.stroke):undefined,strokeWidth:Math.min(32,n('strokeWidth')||1),opacity:Math.max(0,Math.min(1,num(p.opacity,1)))};
  switch(node.component){
    case 'Svg':return <svg data-slot="openui-svg" role="img" aria-label="矢量图" className="max-h-96 w-full text-text" viewBox={/^[\d\s.eE,+-]{1,120}$/.test(str('viewBox'))?str('viewBox'):'0 0 100 100'}>{children}</svg>;
    case 'G':return <g opacity={attrs.opacity} transform={/^(?:(?:translate|rotate|scale|matrix|skewX|skewY)\([\d.,eE+ -]+\)\s*)+$/.test(str('transform'))?str('transform'):undefined}>{children}</g>;
    case 'Rect':return <rect {...attrs} x={n('x')} y={n('y')} width={n('width')} height={n('height')} rx={n('rx')}/>;
    case 'Circle':return <circle {...attrs} cx={n('cx')} cy={n('cy')} r={n('r')}/>;
    case 'Ellipse':return <ellipse {...attrs} cx={n('cx')} cy={n('cy')} rx={n('rx')} ry={n('ry')}/>;
    case 'Path':return <path {...attrs} d={/^[MmLlHhVvCcSsQqTtAaZz\d\s,.eE+-]+$/.test(str('d'))?str('d'):undefined}/>;
    case 'Line':return <line {...attrs} stroke={paint(p.stroke)} x1={n('x1')} y1={n('y1')} x2={n('x2')} y2={n('y2')}/>;
    case 'SvgText':return <text {...attrs} x={n('x')} y={n('y')} textAnchor={p.anchor==='end'?'end':p.anchor==='middle'?'middle':'start'}>{str('text')}</text>;
    default:{const pts=/^[\d\s,.eE+-]+$/.test(str('points'))?str('points'):undefined;
      return node.component==='Polyline'?<polyline {...attrs} points={pts}/>:<polygon {...attrs} points={pts}/>;}
  }
}
export function OpenChart({props:p}:{props:OpenNode['props']}){
  const data=(Array.isArray(p.data)?p.data:[]) as Record<string,string|number>[];
  if(!data[0] || data.length>2000)return <p>没有可显示的图表数据</p>;
  const x=typeof p.x==='string'?p.x:Object.keys(data[0])[0]!;
  let series=Array.isArray(p.series)?p.series.map(String):Object.keys(data[0]).filter(k=>k!==x && typeof data[0]![k]==='number');
  const kind=p.type==='donut'?'pie':p.type;
  if(kind==='scatter'||kind==='pie')series=series.slice(0,1);
  if(!['line','area','bar','scatter','pie'].includes(String(kind)) || !series.length || series.length>31 || data.some(r=>r[x]==null || series.some(k=>typeof r[k]!=='number')))return <p>图表字段不匹配</p>;
  const spec:VisualSpec={version:1,kind:kind as VisualSpec['kind'],columns:[x,...series],rows:data.map(r=>[r[x]!,...series.map(k=>r[k]!)]),
    options:{innerRadius:p.type==='donut'?.54:0},stacked:p.stacked===true?'absolute':undefined};
  return <Suspense fallback={<p role="status">正在载入图表…</p>}><Spec title={x+' · '+series.join(' / ')} height={num(p.height,240)} spec={spec}/></Suspense>;
}
export function OpenMap({p,onSelect}:{p:OpenNode['props'];onSelect?:(label:string)=>void}){
  const points=(Array.isArray(p.markers)?p.markers:[]) as {label:string;lat:number;lng:number}[];
  if(!points.length)return <p>无标记地点</p>;
  const xy=points.map(m=>[180+m.lng,90-m.lat] as const);
  const xs=xy.map(v=>v[0]),ys=xy.map(v=>v[1]),left=Math.min(...xs)-1,top=Math.min(...ys)-1;
  const w=Math.max(...xs)-left+1,h=Math.max(...ys)-top+1;
  return <figure data-slot="openui-map" className="grid gap-2"><svg aria-label="地点相对位置示意" role="img" viewBox={[left,top,w,h].join(' ')} className="h-44 w-full rounded-lg bg-canvas text-accent">
    {p.route===true && <polyline points={xy.map(v=>v.join(',')).join(' ')} fill="none" stroke="currentColor" strokeWidth={w/200}/>}
    {xy.map(([cx,cy],i)=><circle key={i} cx={cx} cy={cy} r={w/70} fill="currentColor"><title>{points[i]?.label}</title></circle>)}</svg>
    <figcaption className="text-xs text-text-muted">坐标示意 · 非道路导航</figcaption>
    {points.map((m,i)=><Button key={i} size="sm" disabled={!onSelect} aria-pressed={p.selected===m.label} onClick={()=>onSelect?.(m.label)}>{m.label} · {m.lat}, {m.lng}</Button>)}</figure>;
}
export function MediaReference({node,onOpen}:{node:OpenNode;onOpen?:(url:string)=>void}){
  const p=node.props,label=String(p.alt??p.title??p.query??'媒体');
  if(node.component==='Image' && typeof p.src==='string' && /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z\d+/=]+$/i.test(p.src))return <img loading="lazy" className="max-h-80 max-w-full rounded-lg object-contain" src={p.src} alt={label}/>;
  const url=safeLink(p.src??p.video)??(typeof p.video==='string' && /^[\w-]{11}$/.test(p.video)?'https://www.youtube.com/watch?v='+p.video:undefined);
  return <div className="flex flex-wrap items-center gap-2"><Badge>外部媒体</Badge><span>{label}</span>{url&&onOpen&&<Button size="sm" onClick={()=>onOpen(url)}>打开来源</Button>}</div>;
}
