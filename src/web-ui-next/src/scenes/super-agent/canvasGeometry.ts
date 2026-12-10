import type { DagGraphLayout, DagNodeLayout } from './types';

export interface Point { x: number; y: number }
export interface Box extends Point { width: number; height: number }
export interface Camera extends Point { zoom: number }

export const HOME: Camera = { x: 0, y: 0, zoom: 1 };
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2.5;

export function toWorld(c: Camera, p: Point): Point {
  return { x: (p.x - c.x) / c.zoom, y: (p.y - c.y) / c.zoom };
}

export function zoomAt(c: Camera, anchor: Point, scale: number): Camera {
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale));
  const world = toWorld(c, anchor);
  return { zoom, x: anchor.x - world.x * zoom, y: anchor.y - world.y * zoom };
}

export function gridStyle(c: Camera) {
  // Always a power-of-two subdivision of the same world grid, including at rescue scales.
  const base = 24 * c.zoom;
  const size = base * 2 ** Math.max(0, Math.ceil(Math.log2(8 / base)));
  const phase = (v: number) => (v % size) - size / 2;
  return { backgroundSize: size + 'px ' + size + 'px', backgroundPosition: phase(c.x) + 'px ' + phase(c.y) + 'px' };
}

export function connector(from: Point, to: Point) {
  const arm = Math.max(24, Math.min(128, Math.abs(to.x - from.x) * 0.45));
  const a = from.x + arm, b = to.x - arm;
  const left = Math.min(from.x, to.x, b), right = Math.max(from.x, to.x, a);
  return {
    pathD: `M ${from.x} ${from.y} C ${a} ${from.y}, ${b} ${to.y}, ${to.x} ${to.y}`,
    // Bezier lies inside its control hull, including backward links; include marker/stroke.
    bounds: { x: left - 8, y: Math.min(from.y, to.y) - 8, width: right - left + 16, height: Math.abs(to.y - from.y) + 16 },
  };
}

export const outlet = (n: Box): Point => ({ x: n.x + n.width, y: n.y + n.height / 2 });
export const inlet = (n: Box): Point => ({ x: n.x, y: n.y + n.height / 2 });

export function positionGraph(layout: DagGraphLayout, positions: ReadonlyMap<string, Point>) {
  const nodes = layout.nodes.map(n => positions.has(n.id) ? { ...n, ...positions.get(n.id)! } : n);
  const byId = new Map<string, DagNodeLayout>(nodes.map(n => [n.id, n]));
  const edges = layout.edges.map(e => ({
    ...e, ...connector(outlet(byId.get(e.fromId)!), inlet(byId.get(e.toId)!)),
  }));
  return { nodes, edges, boxes: [...nodes, ...edges.map(e => e.bounds)] };
}

export function fitView(boxes: readonly Box[], width: number, height: number): Camera {
  if (!boxes.length || width <= 0 || height <= 0) return HOME;
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const box of boxes) {
    l = Math.min(l, box.x); t = Math.min(t, box.y);
    r = Math.max(r, box.x + box.width); b = Math.max(b, box.y + box.height);
  }
  const pad = Math.min(32, width / 8, height / 8);
  // Fit is a rescue operation. A manual 25% floor here would strand far-away nodes.
  const zoom = Math.min(1, (width - 2 * pad) / Math.max(1, r - l), (height - 2 * pad) / Math.max(1, b - t));
  return { zoom, x: width / 2 - (l + r) / 2 * zoom, y: height / 2 - (t + b) / 2 * zoom };
}
