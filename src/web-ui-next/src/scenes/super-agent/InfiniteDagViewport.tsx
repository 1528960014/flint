import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Minus, Plus, Scan } from 'lucide-react';
import { Button } from '@/ui';
import { connector, outlet, positionGraph, type Box, type Camera, type Point } from './canvasGeometry';
import { DagCard } from './DagCard';
import { DagProjection } from './dagProjection';
import { firstSample, GRID, sample, snapPoint, travel, zero, type Sample } from './dagMotion';
import { useDagCamera } from './useDagCamera';
import type { DagGraphLayout, DagNodeLayout } from './types';

interface Props {
  layout: DagGraphLayout;
  scope: string;
  positions: ReadonlyMap<string, Point>;
  selectedId: string | null;
  draft: boolean;
  busy: boolean;
  onPlace: (id: string, point: Point) => void;
  onInspect: (id: string) => void;
  onLink: (from: string, to: string) => void;
  onChain: (from: string) => void;
  onAdd: (at: Point) => void;
}
type Gesture = {
  pointer: number; capture: Element; client: Point; moved: boolean; track: Sample; zoom: number;
} & ({ kind: 'pan'; start: Camera; view: Box } | { kind: 'node' | 'edge'; node: DagNodeLayout; start: Point });
const cardId = (el: Element) => el.closest<HTMLElement>('[data-card]')?.dataset.card;

export function InfiniteDagViewport({ layout, scope, positions, selectedId, draft, busy, onPlace, onInspect, onLink, onChain, onAdd }: Props) {
  const [source, setSource] = useState<string | null>(null);
  const [projection] = useState(() => new DagProjection());
  const graph = useMemo(() => positionGraph(layout, positions), [layout, positions]);
  const byId = useMemo(() => new Map(graph.nodes.map(n => [n.id, n])), [graph]);
  const previous = useRef(byId);
  const { viewport, world, percent, camera, move, fit, zoom, fromClient, pan, stop, restore, interacting, viewBox } = useDagCamera(graph.boxes, scope);
  useLayoutEffect(() => {
    previous.current = byId;
    if (world.current) projection.sync(world.current, graph);
  }, [projection, world, graph, byId]);
  const gesture = useRef<Gesture | null>(null), edge = useRef<SVGPathElement>(null);
  const frame = useRef<number | null>(null), pending = useRef<(() => void) | null>(null);
  const settle = useRef<(() => void) | null>(null), suppress = useRef(false);
  const marker = useId(), hint = useId();
  const schedule = (paint: () => void) => {
    pending.current = paint;
    if (frame.current === null) frame.current = requestAnimationFrame(() => {
      frame.current = null; pending.current?.(); pending.current = null;
    });
  };
  const end = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null; pending.current = null;
    const g = gesture.current;
    gesture.current = null; interacting.current = false;
    if (g?.capture.hasPointerCapture?.(g.pointer)) g.capture.releasePointerCapture(g.pointer);
    edge.current?.removeAttribute('d');
  }, [interacting]);
  const cancel = useCallback(() => {
    const g = gesture.current;
    end(); settle.current?.(); settle.current = null; projection.clear();
    if (g?.kind === 'pan') restore(g.start); else stop();
  }, [end, projection, restore, stop]);
  useEffect(() => {
    const hidden = () => { if (document.hidden) cancel(); };
    window.addEventListener('blur', cancel); document.addEventListener('visibilitychange', hidden);
    return () => { window.removeEventListener('blur', cancel); document.removeEventListener('visibilitychange', hidden); cancel(); };
  }, [cancel]);
  const start = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (gesture.current || (e.button !== 0 && e.button !== 1)) return;
    const el = e.target as Element, button = el.closest('button'), id = cardId(el);
    const node = id ? byId.get(id) : undefined;
    if (button?.hasAttribute('data-inlet')) return;
    stop(); settle.current?.(); settle.current = null;
    const client = { x: e.clientX, y: e.clientY };
    const base = { pointer: e.pointerId, capture: button ?? e.currentTarget, client, moved: false,
      track: firstSample(client, e.timeStamp), zoom: camera.current.zoom };
    suppress.current = false;
    if (e.button === 1 || !node) {
      projection.clear();
      gesture.current = { ...base, kind: 'pan', start: camera.current, view: viewBox() };
      e.currentTarget.focus({ preventScroll: true }); e.preventDefault();
    } else if (button?.hasAttribute('data-outlet')) {
      if (busy || !draft) return;
      projection.clear();
      gesture.current = { ...base, kind: 'edge', node, start: fromClient(e.clientX, e.clientY) };
    } else {
      const origin = projection.position(node.id) ?? node;
      projection.clear(); projection.draw(node.id, origin);
      gesture.current = { ...base, kind: 'node', node, start: origin };
    }
    interacting.current = true;
    base.capture.setPointerCapture?.(e.pointerId);
  };
  const land = (node: DagNodeLayout, point: Point, target: Point, velocity: Point) => {
    // Commit once at release, not on animation completion. sync() rebases the
    // leased transform against the new left/top in the SAME layout commit.
    projection.draw(node.id, point);
    onPlace(node.id, target);
    const host = projection.element(node.id);
    if (host) settle.current = travel(host, point, target, velocity, 'snap',
      p => projection.draw(node.id, p), () => projection.clear());
  };
  const update = (e: ReactPointerEvent<HTMLDivElement>, finish: boolean) => {
    const g = gesture.current;
    if (!g || g.pointer !== e.pointerId) return;
    if (g.kind !== 'pan' && !byId.has(g.node.id)) { cancel(); return; }
    const client = { x: e.clientX, y: e.clientY };
    const dx = client.x - g.client.x, dy = client.y - g.client.y;
    g.track = sample(g.track, client, e.timeStamp);
    if (Math.hypot(dx, dy) >= 3) g.moved = true;
    if (finish) { suppress.current = g.moved; end(); }
    if (!g.moved) { if (finish) projection.clear(); return; }
    if (g.kind === 'pan') {
      pan({ x: g.start.x + dx, y: g.start.y + dy }, g.view, finish ? g.track.velocity : undefined);
      return;
    }
    const p = { x: g.start.x + dx / g.zoom, y: g.start.y + dy / g.zoom };
    if (g.kind === 'node') {
      if (finish) land(g.node, p, snapPoint(p), { x: g.track.velocity.x / g.zoom, y: g.track.velocity.y / g.zoom });
      else schedule(() => projection.draw(g.node.id, p));
    } else if (!finish) {
      schedule(() => edge.current?.setAttribute('d', connector(outlet(g.node), p).pathD));
    } else {
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      const target = hit && viewport.current?.contains(hit) ? cardId(hit) : null;
      if (target && !busy) onLink(g.node.id, target);
      setSource(null);
    }
  };

  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p id={hint} className="text-xs text-text-muted">
        {source && draft ? '选择下游步骤，Esc 取消连线。' : '滚轮定点缩放 · 拖动空白平移 · 双击适应视口 · Alt + 方向键移动焦点节点'}
        {draft ? ' · 从右端连至下游卡片 · Shift + 双击建步骤' : ' · 已派任务依赖只读，右端 + 接续派单'}
      </p>
      <div className="flex items-center gap-1" role="group" aria-label="画布相机">
        <Button size="sm" aria-label="缩小" onClick={() => zoom('out')}><Minus size={14} /></Button>
        <Button size="sm" aria-label="重置缩放到 100%" title="重置到 100%" onClick={() => zoom('reset')}><span ref={percent} className="min-w-10 tabular-nums">100%</span></Button>
        <Button size="sm" aria-label="放大" onClick={() => zoom('in')}><Plus size={14} /></Button>
        <Button size="sm" onClick={fit} title="Fit View"><Scan size={14} />适应视口</Button>
      </div>
    </div>
    <div ref={viewport} data-testid="dag-viewport" tabIndex={0} role="region" aria-label="无限作战画布" aria-describedby={hint}
      className="relative h-[clamp(280px,47vh,640px)] min-w-0 touch-none select-none rounded-xl border-[length:var(--flint-hairline)] border-border bg-field cursor-grab active:cursor-grabbing focus-visible:outline-accent"
      style={{ overflow: 'clip', backgroundImage: 'radial-gradient(circle at center, var(--flint-border-strong) 1px, transparent 1.25px)' }}
      onPointerDown={start} onPointerMove={e => update(e, false)} onPointerUp={e => update(e, true)}
      onPointerCancel={e => { if (gesture.current?.pointer === e.pointerId) cancel(); }}
      onLostPointerCapture={e => { if (gesture.current?.pointer === e.pointerId) cancel(); }}
      onClickCapture={e => { if (suppress.current && e.detail !== 0) { suppress.current = false; e.stopPropagation(); } }}
      onClick={e => {
        const el = e.target as Element, id = cardId(el), button = el.closest('button');
        if (!id) { setSource(null); return; }
        if (busy || !button) return;
        if (button.hasAttribute('data-outlet')) { if (draft) setSource(source === id ? null : id); else onChain(id); }
        else if (draft && source) { onLink(source, id); setSource(null); }
        else onInspect(id);
      }}
      onDoubleClick={e => {
        if (cardId(e.target as Element)) return;
        if (e.shiftKey && draft && !busy) onAdd(fromClient(e.clientX, e.clientY)); else fit();
      }}
      onFocusCapture={e => {
        const el = e.target as HTMLElement;
        if (!cardId(el) || !el.matches(':focus-visible')) return;
        const r = el.getBoundingClientRect(), v = viewBox(), c = camera.current;
        const dx = Math.max(0, v.x - r.left) - Math.max(0, r.right - v.x - v.width);
        const dy = Math.max(0, v.y - r.top) - Math.max(0, r.bottom - v.y - v.height);
        if (dx || dy) move({ ...c, x: c.x + dx, y: c.y + dy });
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') { setSource(null); cancel(); return; }
        const arrows: Record<string, Point> = { ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 },
          ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 } };
        const direction = arrows[e.key], c = camera.current;
        if (e.target !== e.currentTarget) {
          const id = (e.target as HTMLElement).dataset.dagNode, node = id && byId.get(id);
          if (!node || !e.altKey || !direction || gesture.current) return;
          settle.current?.();
          const p = projection.position(node.id) ?? node;
          land(node, p, snapPoint({ x: node.x + GRID * direction.x, y: node.y + GRID * direction.y }), zero);
        } else if (direction) move({ ...c, x: c.x - direction.x * 48, y: c.y - direction.y * 48 });
        else if (e.key === '+' || e.key === '=') zoom('in');
        else if (e.key === '-') zoom('out');
        else if (e.key === '0') zoom('reset');
        else if (e.key === 'f') fit(); else return;
        e.preventDefault();
      }}>
      {!graph.nodes.length && <p className="pointer-events-none absolute inset-0 grid place-items-center p-4 text-center text-sm text-text-muted">暂无任务拓扑节点 · 快捷派单或新建蓝图开始编排</p>}
      <div ref={world} data-testid="dag-world" className="absolute left-0 top-0" style={{ width: 0, height: 0, overflow: 'visible', transformOrigin: '0 0' }}>
        <svg data-testid="dag-edges" aria-hidden="true" width="1" height="1" className="pointer-events-none absolute left-0 top-0" style={{ overflow: 'visible' }}>
          <defs><marker id={marker} markerWidth="8" markerHeight="8" refX={draft ? 18 : 8} refY="4" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M 0 0 L 8 4 L 0 8 Z" fill="context-stroke" />
          </marker></defs>
          {graph.edges.map(e => <path key={e.id} data-edge={e.id} d={e.pathD} fill="none" markerEnd={`url(#${marker})`}
            stroke={e.active ? 'var(--flint-accent)' : 'var(--flint-text-muted)'} strokeWidth={e.active ? 2 : 1.5} />)}
          <path ref={edge} fill="none" stroke="var(--flint-accent)" strokeWidth="2" strokeDasharray="5 4" />
        </svg>
        {graph.nodes.map(n => <DagCard key={n.id} node={n} draft={draft} busy={busy} linking={!!source}
          selected={(draft && source === n.id) || selectedId === n.id}
          added={!previous.current.has(n.id) && previous.current.size + 3 >= byId.size} />)}
      </div>
    </div>
  </div>;
}
