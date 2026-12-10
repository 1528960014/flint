import { spring } from 'motion';
import { springPresets } from '@/ui/motion/presets';
import { releaseSpring } from '@/ui/motion/presets';
import { whileVisible } from '@/ui/motion/activity';
import type { Box, Camera, Point } from './canvasGeometry';

export const GRID = 24;
export const snapPoint = (p: Point) => ({ x: Math.round(p.x / GRID) * GRID, y: Math.round(p.y / GRID) * GRID });
export const zero: Point = { x: 0, y: 0 };

export function contentBounds(boxes: readonly Box[]): Box | null {
  if (!boxes.length) return null;
  let x = Infinity, y = Infinity, r = -Infinity, b = -Infinity;
  for (const box of boxes) {
    x = Math.min(x, box.x); y = Math.min(y, box.y);
    r = Math.max(r, box.x + box.width); b = Math.max(b, box.y + box.height);
  }
  return { x, y, width: r - x, height: b - y };
}

// No finite world rectangle: only resist pushing the last reachable content
// completely out of sight. New placements and negative coordinates extend it.
export function boundedPan(p: Point, c: Camera, box: Box | null, view: { width: number; height: number }, elastic: boolean): Point {
  if (!box || !view.width || !view.height) return p;
  const axis = (n: number, l: number, span: number, extent: number) => {
    const inset = Math.min(GRID, extent / 4);
    const bound = Math.max(inset - (l + span) * c.zoom, Math.min(extent - inset - l * c.zoom, n));
    const excess = n - bound;
    return elastic ? bound + 16 * excess / (16 + Math.abs(excess)) : bound;
  };
  return { x: axis(p.x, box.x, box.width, view.width), y: axis(p.y, box.y, box.height, view.height) };
}

export interface Sample { point: Point; time: number; velocity: Point }
export const firstSample = (point: Point, time: number): Sample => ({ point, time, velocity: zero });
export function sample(last: Sample, point: Point, time: number): Sample {
  const dt = time - last.time;
  if (point.x === last.point.x && point.y === last.point.y && dt < 64) return last;
  return { point, time, velocity: dt > 0 && dt < 100
    ? { x: (point.x - last.point.x) * 1000 / dt, y: (point.y - last.point.y) * 1000 / dt } : zero };
}

/** One 2D actor / one frame. Use Motion's physical generator, not an
 * approximation or a second set of spring constants. A grab stops in place;
 * reduce, background or leaving the viewport commits the target. */
export function travel(host: HTMLElement, from: Point, to: Point, velocity: Point, mode: 'snap' | 'pan' | 'zoom',
  paint: (value: Point) => void, done?: () => void): () => void {
  const win = host.ownerDocument.defaultView!;
  let frame: number | null = null, unwatch: (() => void) | null = null;
  function cancel() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null; unwatch?.(); unwatch = null;
  }
  function finish() { cancel(); paint(to); done?.(); }
  if ((from.x === to.x && from.y === to.y) || !(unwatch = whileVisible(host, finish))) { finish(); return cancel; }
  const axis = (key: 'x' | 'y') => spring({
    ...(mode === 'snap' ? releaseSpring(from[key] - to[key], velocity[key], GRID)
      : { ...springPresets[mode === 'pan' ? 'layout' : 'snappy'], velocity: velocity[key] }),
    keyframes: [from[key], to[key]], restDelta: 0.025, restSpeed: 0.5,
  });
  const x = axis('x'), y = axis('y'), start = win.performance.now();
  function tick(now: number) {
    const t = Math.max(0, now - start), a = x.next(t), b = y.next(t);
    if ((a.done && b.done) || !host.isConnected) { finish(); return; }
    paint({ x: a.value, y: b.value });
    frame = win.requestAnimationFrame(tick);
  }
  frame = win.requestAnimationFrame(tick);
  return cancel;
}

export function fling(point: Point, velocity: Point, width: number, height: number): Point {
  const { mass, stiffness } = springPresets.layout;
  const coast = (v: number, size: number) => Math.sign(v) * Math.min(Math.abs(v) * Math.sqrt(mass / stiffness), size / 3);
  return { x: point.x + coast(velocity.x, width), y: point.y + coast(velocity.y, height) };
}
