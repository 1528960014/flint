import { useRef, useState, type PointerEvent } from 'react';
import { Expand, Minus, Plus, Scan, X } from 'lucide-react';
import { Button, Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/ui/primitives';

export interface MermaidViewportProps { svg: string; title?: string }
function Canvas({src, title, large = false}: {src: string; title: string; large?: boolean}) {
  const [view, set] = useState({ x: 0, y: 0, scale: 1 });
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    const dx = e.clientX - drag.current.x, dy = e.clientY - drag.current.y;
    drag.current = { id:e.pointerId, x:e.clientX, y:e.clientY };
    set(v => ({ ...v, x:v.x+dx, y:v.y+dy }));
  };
  const zoom = (factor: number) => set(v => ({...v, scale:Math.min(8, Math.max(.25,v.scale*factor))}));
  return <div data-slot="mermaid-viewport" className="flex min-h-0 flex-1 flex-col gap-2">
    <div data-slot="mermaid-canvas" role="group" aria-label={title+'，方向键平移'} tabIndex={0}
      className={'flint-focus relative overflow-hidden rounded-lg bg-canvas active:cursor-grabbing '+(large?'min-h-48 flex-1':'h-72')}
      onPointerDown={e => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current={ id:e.pointerId, x:e.clientX, y:e.clientY }; }}
      onLostPointerCapture={() => {drag.current=null;}} onPointerMove={move}
      onKeyDown={e => {
        if(e.target !== e.currentTarget) return;
        const offsets: Record<string,[number,number]> = {ArrowLeft:[-24,0],ArrowRight:[24,0],ArrowUp:[0,-24],ArrowDown:[0,24]};
        const delta=offsets[e.key]; if(!delta) return;
        e.preventDefault(); set(v => ({...v,x:v.x+delta[0],y:v.y+delta[1]}));
      }}>
      <img data-slot="mermaid-image" src={src} alt={title} draggable={false}
        className="pointer-events-none h-full w-full select-none object-contain p-3"
        style={{ transform:'translate('+view.x+'px,'+view.y+'px) scale('+view.scale+')' }}/>
    </div>
    <div data-slot="mermaid-zoom" role="group" aria-label="图表视口" className="flex items-center justify-end gap-1">
      <Button size="icon" variant="ghost" aria-label="缩小" disabled={view.scale<=.25} onClick={()=>zoom(.8)}><Minus size={16}/></Button>
      <span className="min-w-12 text-center text-xs tabular-nums text-text-muted">{Math.round(view.scale*100)}%</span>
      <Button size="icon" variant="ghost" aria-label="放大" disabled={view.scale>=8} onClick={()=>zoom(1.25)}><Plus size={16}/></Button>
      <Button size="sm" variant="ghost" onClick={()=>set({x:0,y:0,scale:1})}><Scan size={14}/>适配</Button>
    </div>
  </div>;
}
export function MermaidViewport({svg, title='Mermaid 图表'}: MermaidViewportProps) {
  // SVG image context is non-interactive; never adopt renderer DOM in the host.
  const src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
  const trigger=useRef<HTMLButtonElement>(null);
  return <div data-slot="mermaid-preview" className="grid gap-1">
    <Canvas src={src} title={title}/>
    <Dialog>
      <DialogTrigger ref={trigger} render={<Button size="sm" variant="ghost" className="justify-self-end"/>}><Expand size={14}/>全屏</DialogTrigger>
      <DialogContent finalFocus={trigger} className="flex h-dvh max-h-dvh max-w-none flex-col gap-3 rounded-none p-4">
        <div className="flex items-center justify-between"><DialogTitle>{title}</DialogTitle>
        <DialogClose render={<Button size="icon" variant="ghost" aria-label="关闭全屏"/>}><X size={16}/></DialogClose></div>
        <Canvas large src={src} title={title}/>
      </DialogContent>
    </Dialog>
  </div>;
}
