import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useMotionReduced } from '@/ui/motion/core-reduced-motion';
import { fitView, gridStyle, HOME, MAX_ZOOM, MIN_ZOOM, toWorld, zoomAt, type Box, type Camera, type Point } from './canvasGeometry';
import { boundedPan, contentBounds, firstSample, fling, sample, travel, zero } from './dagMotion';

function viewBox(el: HTMLDivElement) {
  const r = el.getBoundingClientRect();
  return { x: r.left + el.clientLeft, y: r.top + el.clientTop, width: el.clientWidth || r.width, height: el.clientHeight || r.height };
}
export function useDagCamera(boxes: readonly Box[], scope: string) {
  const reduced = useMotionReduced();
  const viewport = useRef<HTMLDivElement>(null), world = useRef<HTMLDivElement>(null);
  const percent = useRef<HTMLSpanElement>(null);
  const camera = useRef<Camera>(HOME), frame = useRef<number | null>(null);
  const bounds = useRef(boxes), content = useMemo(() => contentBounds(boxes), [boxes]);
  useLayoutEffect(() => { bounds.current = boxes; }, [boxes]);
  const animation = useRef<(() => void) | undefined>(undefined);
  const zoomTarget = useRef<number | null>(null), velocity = useRef(firstSample(zero, 0));
  const interacting = useRef(false);
  const stop = useCallback(() => { animation.current?.(); animation.current = undefined; zoomTarget.current = null; }, []);
  const paint = useCallback(() => {
    frame.current = null;
    const c = camera.current;
    if (world.current) world.current.style.transform = `translate(${c.x}px, ${c.y}px) scale(${c.zoom})`;
    if (viewport.current) Object.assign(viewport.current.style, gridStyle(c));
    const label = Math.round(c.zoom * 100) ? Math.round(c.zoom * 100) + '%' : '<1%';
    if (percent.current && percent.current.textContent !== label) percent.current.textContent = label;
  }, []);
  const move = useCallback((next: Camera) => {
    stop();
    camera.current = next;
    if (frame.current === null) frame.current = requestAnimationFrame(paint);
  }, [stop, paint]);
  // Springs already run on a frame: do not schedule a second one to paint it.
  const draw = useCallback((next: Camera) => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    camera.current = next; paint();
  }, [paint]);
  const restore = useCallback((prior: Camera) => { stop(); draw(prior); }, [stop, draw]);
  const fit = useCallback(() => {
    if (!viewport.current) return;
    const r = viewBox(viewport.current);
    move(fitView(bounds.current, r.width, r.height));
  }, [move]);
  const scaleTo = useCallback((anchor: Point, scale: number) => {
    const host = viewport.current;
    if (!host) return;
    const c = camera.current, target = zoomAt(c, anchor, scale);
    const v = zoomTarget.current !== null ? velocity.current.velocity : zero;
    stop();
    const z = (value: number) => ({ x: value * 1000, y: 0 });
    zoomTarget.current = target.zoom;
    velocity.current = firstSample(z(c.zoom), performance.now());
    animation.current = travel(host, z(c.zoom), z(target.zoom), v, 'zoom', p => {
      velocity.current = sample(velocity.current, p, performance.now());
      const value = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, p.x / 1000));
      draw(zoomAt(c, anchor, value));
    }, () => { zoomTarget.current = null; });
  }, [draw, stop]);
  const zoom = (action: 'in' | 'out' | 'reset') => {
    if (!viewport.current) return;
    const r = viewBox(viewport.current);
    scaleTo({ x: r.width / 2, y: r.height / 2 }, action === 'reset' ? 1
      : (zoomTarget.current ?? camera.current.zoom) * (action === 'in' ? 1.25 : 0.8));
  };
  const fromClient = (x: number, y: number) => {
    const r = viewBox(viewport.current!);
    return toWorld(camera.current, { x: x - r.x, y: y - r.y });
  };
  const pan = (point: Point, view: Box, release?: Point) => {
    const c = camera.current;
    const pos = boundedPan(point, c, content, view, !reduced);
    if (!release) { move({ ...c, ...pos }); return; }
    const target = reduced ? pos : boundedPan(fling(pos, release, view.width, view.height), c, content, view, false);
    stop();
    draw({ ...c, ...pos });
    if (viewport.current) animation.current = travel(viewport.current, pos, target, release, 'pan', p =>
      draw({ ...c, ...p }));
  };
  const empty = !boxes.length;
  useLayoutEffect(() => {
    fit();
    return () => {
      stop(); if (frame.current !== null) cancelAnimationFrame(frame.current); frame.current = null;
    };
  }, [fit, stop, scope, empty]);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      if (interacting.current || e.buttons || !e.deltaY) return;
      const r = viewBox(el);
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1);
      scaleTo({ x: e.clientX - r.x, y: e.clientY - r.y }, (zoomTarget.current ?? camera.current.zoom) * Math.exp(-delta * 0.002));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [scaleTo]);
  return { viewport, world, percent, camera, move, fit, zoom, fromClient, pan, stop, restore, interacting,
    viewBox: () => viewBox(viewport.current!) };
}
