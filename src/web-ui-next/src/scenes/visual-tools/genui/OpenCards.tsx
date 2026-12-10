import {Fragment,lazy,Suspense,useEffect,useRef,useState,type ReactNode} from 'react';
import {Activity,Check,Circle,Clock,Info,Star} from 'lucide-react';
import {Badge,Button,Card,CardContent,Checkbox,Collapsible,CollapsiblePanel,CollapsibleTrigger,Input,NativeSelect,
  Popover,PopoverContent,PopoverTrigger,Separator,Slider,Table,TableBody,TableCaption,TableCell,TableHead,TableHeader,TableRow,
  Tabs,TabsList,TabsPanel,TabsTrigger,Textarea,ToggleGroup,ToggleGroupItem} from '@/ui/primitives';
import {type OpenNode,type GenUIAction,safeLink} from '@/domains/visual-tools/genui/genUIOpenUI';
import type {ActionPlan} from '@openuidev/lang-core';
import {OpenShape,OpenChart,OpenMap,MediaReference,OpenMath} from './OpenMedia';
import {StaticDocument} from '../StaticDocument';
const Markdown=lazy(()=>import('./OpenMarkdown').then(m=>({default:m.OpenMarkdown})));
export interface CardController {
  readonly:boolean; view:Readonly<Record<string,string|number|boolean>>;
  setView:(key:string,value:string|number|boolean)=>void; write:(key:string,value:unknown)=>void;
  run:(plan:ActionPlan)=>void; dispatch?:(action:GenUIAction)=>void;
}
const num=(v:unknown,d:number)=>typeof v==='number' && Number.isFinite(v)?v:d;
const text=(v:unknown)=>typeof v==='string'||typeof v==='number'?String(v):'';
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
// A disclosure trigger cannot contain a second button/input from an authored slot.
function summary(value:unknown):string {
  if(Array.isArray(value))return value.map(summary).join(' ');
  if(object(value) && object(value.props))return summary(value.props.text??value.props.label??value.props.title??value.props.children);
  return text(value);
}
function Timer({seconds,label,write}:{seconds:number;label:string;write?:(s:number)=>void}){
  const [running,set]=useState(false),start=useRef(seconds),next=useRef(write);next.current=write;
  const enabled=!!write;
  useEffect(()=>{
    if(!running || seconds<=0 || !enabled)return;
    const tick=()=>{if(!document.hidden)next.current?.(Math.max(0,seconds-1));};
    let timer:ReturnType<typeof setTimeout>;
    const arm=()=>{clearTimeout(timer);if(!document.hidden)timer=setTimeout(tick,1000);};
    document.addEventListener('visibilitychange',arm);arm();
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',arm);};
  },[seconds,running,enabled]);
  return <div className="flex items-center gap-2"><strong>{label} · {seconds}s</strong><Button size="sm" disabled={!write||seconds<=0} onClick={()=>set(!running)}>{running?'暂停':'开始'}</Button>
    <Button size="sm" variant="ghost" disabled={!write} onClick={()=>{set(false);write?.(start.current);}}>重置</Button></div>;
}
export function OpenCards({node,control,path='root'}:{node:OpenNode;control:CardController;path?:string}){
  const p={...node.props},name=node.component,label=text(p.label)||name;
  const localKey=(k:string)=>path+'.field.'+k;
  for(const k of ['value','checked','seconds','selected']){
    if(!node.bindings[k] && Object.hasOwn(control.view,localKey(k)))p[k]=control.view[localKey(k)];
  }
  const render=(v:unknown,k:string):ReactNode=>Array.isArray(v)?v.map((c,i)=><Fragment key={i}>{render(c,k+'.'+i)}</Fragment>):
    object(v)&&typeof v.component==='string'&&object(v.props)&&object(v.bindings)?<OpenCards node={v as unknown as OpenNode} control={control} path={path+'.'+k}/>:text(v);
  const list=Array.isArray(p.children)?p.children:[], kids=render(list,'children');
  const write=(k:string)=>{
    if(control.readonly)return;
    const binding=node.bindings[k];
    return (v:unknown)=>{
      if(typeof v==='number' && !Number.isFinite(v))return;
      if(binding)control.write(binding,v);
      else if(typeof v==='string'||typeof v==='boolean'||typeof v==='number')control.setView(localKey(k),v);
    };
  };
  const field=write('value'),checked=write('checked');
  const action=node.action,disabled=control.readonly||p.disabled===true||!action;
  const options=(Array.isArray(p.options)?p.options:[]).map(v=>object(v)?{value:text(v.value),label:text(v.label)}:{value:text(v),label:text(v)});
  switch(name){
    case 'Col': case 'Box': case 'Row':return <div data-slot="openui-layout" className={name==='Row'||p.direction==='row'?'flex flex-wrap items-center gap-2':'grid min-w-0 content-start gap-3'}>{kids}</div>;
    case 'Grid':return <div data-slot="openui-grid" className="grid gap-3" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,'+Math.min(400,Math.max(96,num(p.minChildWidth,160)))+'px),1fr))'}}>{kids}</div>;
    case 'Card':return <Card variant="outlined"><CardContent className="grid gap-3">{kids}</CardContent></Card>;
    case 'Form':return <form data-slot="openui-form" className="grid gap-3" onSubmit={e=>e.preventDefault()}>{kids}</form>;
    case 'Carousel':return <Tabs value={text(control.view[path])||'0'} onValueChange={v=>control.setView(path,String(v))}>
      <TabsList aria-label="卡片分页">{list.map((_,i)=><TabsTrigger key={i} value={String(i)}>第 {i+1} 页</TabsTrigger>)}</TabsList>
      {list.map((c,i)=><TabsPanel key={i} value={String(i)}>{render(c,'slide'+i)}</TabsPanel>)}</Tabs>;
    case 'Flashcard':return <Collapsible open={control.view[path]===true} onOpenChange={v=>control.setView(path,v)}><CollapsibleTrigger render={<Button variant="secondary"/>}>{summary(p.front)||'显示背面'}</CollapsibleTrigger>
      {p.hint!=null&&<small className="ps-2 text-text-muted">{text(p.hint)}</small>}<CollapsiblePanel className="p-3">{render(p.back,'back')}</CollapsiblePanel></Collapsible>;
    case 'Popover':return <Popover><PopoverTrigger render={<Button size="sm"/>}>{summary(p.trigger)||'查看详情'}</PopoverTrigger><PopoverContent>{render(p.content,'content')}</PopoverContent></Popover>;
    case 'Divider':return <Separator/>;
    case 'Spacer':return <div aria-hidden="true" className="h-2"/>;
    case 'Title':return <h3 className="text-lg font-semibold">{render(p.text,'title')}</h3>;
    case 'Caption':case 'Label':return <span className="text-xs text-text-muted">{render(p.text,'caption')}</span>;
    case 'Text':return <div data-slot={p.tabularNums?'openui-metric':'openui-text'} className={p.tabularNums?'text-xl font-semibold tabular-nums':'text-sm leading-6'}>{render(p.text,'text')}</div>;
    case 'Markdown':return <Suspense fallback={<p>{text(p.text)}</p>}><Markdown content={text(p.text)} onOpen={control.dispatch?url=>control.dispatch?.({type:'open-link',url}):undefined}/></Suspense>;
    case 'Quote':return <blockquote className="border-s-2 border-accent ps-3">{text(p.text)} <cite>{text(p.cite)}</cite></blockquote>;
    case 'Code':return <pre tabIndex={0} className="flint-focus overflow-auto rounded-lg bg-code-bg p-3"><code>{text(p.code)}</code></pre>;
    case 'List':return <ul className="grid list-inside list-disc gap-2">{(Array.isArray(p.items)?p.items:[]).map((x,i)=><li key={i}>{object(x)?<>{text(x.title)} <small>{text(x.description)}</small>{render(x.children,'li'+i)}</>:text(x)}</li>)}</ul>;
    case 'ListItem':return <div className="border-s border-border ps-3"><strong>{text(p.title)}</strong><p>{text(p.description)}</p>{kids}</div>;
    case 'Badge':return <Badge tone={p.color==='success'||p.color==='danger'||p.color==='warning'||p.color==='info'?p.color:'neutral'}>{text(p.text)}</Badge>;
    case 'Math':return <OpenMath tex={text(p.tex)} inline={p.inline===true}/>;
    case 'Link':{const url=safeLink(p.url);return <Button size="sm" variant="ghost" disabled={!url||!control.dispatch} onClick={()=>url&&control.dispatch?.({type:'open-link',url})}>{text(p.text)}</Button>;}
    case 'Pressable':return <div className="grid gap-2 rounded-lg border border-border p-3">{kids}<Button size="sm" disabled={disabled} onClick={()=>{if(action)control.run(action);}}>{summary(list)||'选择'}</Button></div>;
    case 'Button':case 'IconButton':return <Button aria-label={name==='IconButton'?text(p.label??p.icon):undefined}
      variant={p.color==='danger'?'danger':p.variant==='solid'?'primary':'secondary'} size="sm" disabled={disabled} onClick={()=>{if(action)control.run(action);}}>{text(p.label??p.icon)}</Button>;
    case 'Input':case 'DatePicker':return <label className="grid gap-1 text-sm">{label}<Input type={name==='DatePicker'?'date':p.type==='number'?'number':'text'}
      value={text(p.value)} readOnly={!field} placeholder={text(p.placeholder)} onChange={e=>field?.(p.type==='number'?e.target.valueAsNumber:e.target.value)}/></label>;
    case 'TextArea':return <label className="grid gap-1 text-sm">{label}<Textarea value={text(p.value)} readOnly={!field} placeholder={text(p.placeholder)} onChange={e=>field?.(e.target.value)}/></label>;
    case 'Select':return <label className="grid gap-1 text-sm">{label}<NativeSelect disabled={!field} value={text(p.value)} onChange={e=>field?.(e.target.value)}>{options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</NativeSelect></label>;
    case 'SegmentedControl':case 'RadioGroup':return <ToggleGroup aria-label={label} value={[text(p.value)]} onValueChange={v=>{if(v[0])field?.(v[0]);}}>{options.map(o=><ToggleGroupItem key={o.value} disabled={!field} value={o.value}>{o.label}</ToggleGroupItem>)}</ToggleGroup>;
    case 'Checkbox':return <label className="flex items-center gap-2 text-sm"><Checkbox checked={p.checked===true} disabled={!checked} onCheckedChange={checked}/>{label}</label>;
    case 'Slider':return <div><p>{label} · {text(p.value)} {text(p.unit)}</p><Slider ariaLabel={label} value={num(p.value,0)} min={num(p.min,0)} max={num(p.max,100)} step={num(p.step,1)} disabled={!field} onValueChange={field}/></div>;
    case 'Timer':return <Timer label={label} seconds={num(p.seconds,0)} write={write('seconds')}/>;
    case 'Table':return <Table><TableCaption>卡片数据</TableCaption><TableHeader><TableRow>{(Array.isArray(p.columns)?p.columns:[]).map((c,i)=><TableHead key={i}>{text(c)}</TableHead>)}</TableRow></TableHeader>
      <TableBody>{(Array.isArray(p.rows)?p.rows:[]).map((r,i)=><TableRow key={i}>{(Array.isArray(r)?r:[]).map((c,j)=><TableCell key={j}>{render(c,i+'-'+j)}</TableCell>)}</TableRow>)}</TableBody></Table>;
    case 'Chart':return <OpenChart props={p}/>;
    case 'Map':return <OpenMap p={p} onSelect={write('selected')}/>;
    case 'MapMarker':return <span>{text(p.label)} · {text(p.lat)}, {text(p.lng)}</span>;
    case 'Image':case 'SearchImage':case 'YouTube':return <MediaReference node={node} onOpen={control.dispatch?url=>control.dispatch?.({type:'open-link',url}):undefined}/>;
    case 'Icon':{const icon=text(p.name),icons={activity:Activity,check:Check,clock:Clock,info:Info,star:Star},Icon=Object.hasOwn(icons,icon)?icons[icon as keyof typeof icons]:Circle;return <Icon size={16} aria-label={icon}/>;}
    case 'Celebration':return p.when?<Badge tone="success">已完成</Badge>:null;
    case 'HtmlView':return <StaticDocument html={text(p.html)} title={text(p.title)||'静态文档'} readOnly={control.readonly}/>;
    case 'Svg':case 'G':case 'Rect':case 'Circle':case 'Ellipse':case 'Line':case 'Path':case 'Polyline':case 'Polygon':case 'SvgText':return <OpenShape node={node}>{kids}</OpenShape>;
    default:return <p role="status">不支持组件：{name}</p>;
  }
}
