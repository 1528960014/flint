import { useRender } from '@base-ui/react/use-render';
import type { HTMLProps } from '@base-ui/react/types';
import { calcGeneratorDuration, spring } from 'motion';
import { useLayoutEffect, useRef, type ReactElement, type Ref } from 'react';
import { useMotionReduced } from '../motion/core-reduced-motion';
import { presenceExitSpring, springPresets } from '../motion/presets';

type Surface = 'dialog' | 'command' | 'sheet' | 'menu' | 'tooltip' | 'scrim' | 'toast';
type Pose = { x: number; y: number; scale: number; opacity: number; blur: number };
const rest: Pose = { x: 0, y: 0, scale: 1, opacity: 1, blur: 0 };
const still: Pose = { ...rest, scale: 0, opacity: 0 };
const channels = Object.keys(rest) as (keyof Pose)[];
const enterToken = {
  dialog: 'bouncy', command: 'bouncy', sheet: 'layout', menu: 'snappy',
  tooltip: 'snappy', scrim: 'snappy', toast: 'snappy',
} as const;

// Base owns this very DOM node (including its ref, focus and removal).
// An AnimatePresence outside the Portal cannot own its exit. Use Motion's
// physical generator on the compositor. Owners retain an exiting face for
// its actual finite effect, never for an estimated unmount timeout.
function edge(kind: Surface, side: string, entering: boolean): Pose {
  const p = { ...rest, opacity: 0 };
  if (kind === 'dialog' || kind === 'command') {
    p.y = entering ? 6 : 0;
    p.scale = entering ? .97 : .99;
    if (kind === 'command') p.blur = entering ? 3 : 0;
  } else if (kind === 'toast') {
    p.y = entering ? 8 : 2;
  } else if (kind !== 'scrim') {
    const sheet = kind === 'sheet';
    const distance = sheet ? (entering ? 24 : 12) : kind === 'menu' ? (entering ? 4 : 2) : (entering ? 2 : 1);
    // Anchored surfaces travel FROM their anchor; drawers travel from outside.
    const d = sheet ? distance : -distance;
    if (side === 'left' || side === 'right') p.x = side === 'left' ? -d : d;
    else p.y = side === 'top' ? -d : d;
    if (kind === 'menu') p.scale = entering ? .98 : .99;
  }
  return p;
}

function keyframe(kind: Surface, p: Pose): Keyframe {
  const frame: Keyframe = { opacity: Math.max(0, Math.min(1, p.opacity)) };
  if (kind === 'toast') frame.translate = '0px ' + p.y + 'px'; // Base owns swipe transform.
  else if (kind !== 'scrim') frame.transform = `translate(${p.x}px, ${p.y}px) scale(${p.scale})`;
  if (kind === 'command') frame.filter = `blur(${Math.max(0, p.blur).toFixed(2).replace(/\.00$/, '')}px)`;
  return frame;
}

type Flight = { effect: Animation; sample: (t: number, velocity?: boolean) => Pose };
type StaticFlight = { frames: Keyframe[]; duration: number; sample: (t: number, velocity?: boolean) => Pose };
const staticFlightCache = new Map<string, StaticFlight | null>();

function buildFlight(kind: Surface, from: Pose, to: Pose, velocity: Pose, open: boolean): StaticFlight | null {
  const token = open ? springPresets[enterToken[kind]] : presenceExitSpring;
  const tracks = channels.filter(k => from[k] !== to[k] || velocity[k]).map(k => ({
    k, curve: spring({ ...token, keyframes: [from[k], to[k]], velocity: velocity[k] }),
  }));
  const duration = Math.max(0, ...tracks.map(({ curve }) => calcGeneratorDuration(curve)));
  if (!duration || !Number.isFinite(duration)) return null;
  const sample = (t: number, speed = false) => {
    const pose = speed ? { ...still } : { ...to };
    for (const { k, curve } of tracks) pose[k] = speed ? curve.velocity?.(t) ?? 0 : curve.next(t).value;
    return pose;
  };
  // Sampling density only; duration and reversal velocity come from the token.
  const steps = Math.max(2, Math.ceil(duration / (1000 / 60)));
  const frames = Array.from({ length: steps + 1 }, (_, i) =>
    keyframe(kind, i === steps ? to : sample(duration * i / steps)));
  return { frames, duration, sample };
}

function fly(node: HTMLElement, kind: Surface, from: Pose, to: Pose, velocity: Pose, open: boolean, cacheKey?: string): Flight | null {
  let plan: StaticFlight | null | undefined;
  if (cacheKey) {
    plan = staticFlightCache.get(cacheKey);
    if (plan === undefined) {
      plan = buildFlight(kind, from, to, velocity, open);
      staticFlightCache.set(cacheKey, plan);
    }
  } else {
    plan = buildFlight(kind, from, to, velocity, open);
  }
  if (!plan) return null;
  return { effect: node.animate(plan.frames, { duration: plan.duration, fill: 'both' }), sample: plan.sample };
}

type PopupState = { open: boolean; side?: string };
type Delegate<S> = ReactElement | ((props: HTMLProps, state: S) => ReactElement);
interface FaceProps {
  dom: HTMLProps;
  render?: useRender.RenderProp;
  kind: Surface;
  open: boolean;
  side?: string;
  onNode?: Ref<HTMLDivElement>;
  onExitStart?: (effect?: Animation) => void;
}

function SurfaceFace({ dom, render, kind, open, side, onNode, onExitStart }: FaceProps) {
  const host = useRef<HTMLDivElement>(null);
  const flight = useRef<Flight | null>(null);
  const last = useRef<boolean | undefined>(undefined);
  const reduced = useMotionReduced();
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const old = flight.current;
    const time = Number(old?.effect.currentTime ?? 0);
    const was = last.current;
    last.current = open;
    old?.effect.cancel();
    flight.current = null;
    if (reduced || typeof node.animate !== 'function' || (!old && was === open) || (!open && was === undefined)) {
      if (was && !open) onExitStart?.();
      return;
    }
    const logical = side ?? node.dataset.side ?? 'bottom';
    let physical = logical;
    if (['start', 'end', 'inline-start', 'inline-end'].includes(logical)) {
      const inlineDir = node.style.direction;
      const dir = inlineDir || (node.closest('[dir]')?.getAttribute('dir') ?? node.ownerDocument.documentElement.dir);
      const isRtl = dir ? dir === 'rtl' : getComputedStyle(node).direction === 'rtl';
      physical = logical.endsWith('start') !== isRtl ? 'left' : 'right';
    }
    const interrupted = !!(old && (time > 0 || was !== open));
    const from = interrupted ? old.sample(time) : open ? edge(kind, physical, true) : rest;
    const cacheKey = interrupted ? undefined : `${kind}:${physical}:${open ? 1 : 0}`;
    const next = fly(node, kind, from, open ? rest : edge(kind, physical, false), old?.sample(time, true) ?? still, open, cacheKey);
    flight.current = next;
    if (was && !open) onExitStart?.(next?.effect);
    if (next) next.effect.onfinish = () => {
      if (flight.current !== next) return;
      next.effect.cancel(); // release the containing block of any fixed descendants
      flight.current = null;
    };
  }, [open, kind, side, reduced, onExitStart]);
  useLayoutEffect(() => () => {
    flight.current?.effect.cancel();
    flight.current = null;
    // Strict Effects runs setup again on the same host. This is a fresh
    // presentation, unlike switching reduce off on a settled open surface.
    last.current = undefined;
  }, []);

  return useRender({ render, ref: [host, onNode ?? null], props: {
    ...dom, 'data-arc-surface': kind,
    ...(!open && { inert: true, 'aria-hidden': true }),
    style: { ...dom.style,
      ...((kind === 'menu' || kind === 'tooltip') && { transformOrigin: dom.style?.transformOrigin ?? 'var(--transform-origin, center)' }),
      ...(!open && { pointerEvents: 'none', opacity: 0 }) },
  } });
}

/** Preserve caller-supplied elements, render functions, refs and Base handlers. */
export function surfaceRender<S extends PopupState>(kind: Surface, delegate?: Delegate<S>, onNode?: Ref<HTMLDivElement>,
  onExitStart?: FaceProps['onExitStart']) {
  return (dom: HTMLProps, state: S) => <SurfaceFace dom={dom} kind={kind} open={state.open} side={state.side}
    onNode={onNode} onExitStart={onExitStart} render={typeof delegate === 'function' ? p => delegate(p, state) : delegate} />;
}
