import { animate, AnimatePresence, PresenceContext, useMotionValue, usePresence, useTransform, visualElementStore } from 'motion/react';
import * as m from 'motion/react-m';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { useJoinedRef } from '../primitives/useJoinedRef';
import { useMotionReduced } from './core-reduced-motion';
import { presenceExitSpring, springPresets, type SpringPresetName } from './presets';
import type { PresencePreset, SpringPresenceProps } from './recipeTypes';

export type { PresencePreset, SpringPresenceProps } from './recipeTypes';

const rest = { x: 0, y: 0, scale: 1, opacity: 1, blur: 0 };
type Pose = typeof rest;
type Channel = keyof Pose;
const channels: Channel[] = ['x', 'y', 'scale', 'opacity', 'blur'];

interface Recipe {
  spring: SpringPresetName;
  from: Partial<Pose>;
  out: Partial<Pose>;
}

// ARC_MOTION_SPEC §3. Exits have their own short travel; they aren't entries played backwards.
const recipes: Record<PresencePreset, Recipe> = {
  sidebarPeek: { spring: 'snappy', from: { x: -16 }, out: { x: -8 } },
  command: { spring: 'bouncy', from: { scale: 0.97, y: 6, blur: 3 }, out: { scale: 0.99 } },
  menu: { spring: 'snappy', from: { y: -4, scale: 0.98 }, out: { y: -2, scale: 0.99 } },
  tooltip: { spring: 'snappy', from: { y: -2 }, out: { y: -1 } },
  sheet: { spring: 'layout', from: { x: 24 }, out: { x: 12 } },
  scene: { spring: 'gentle', from: { y: 6 }, out: {} },
  message: { spring: 'gentle', from: { y: 4 }, out: {} },
  thought: { spring: 'snappy', from: { y: -4 }, out: { y: -1 } },
  toast: { spring: 'snappy', from: { y: 8 }, out: { y: 2 } },
};

function blurFilter(radius: number) { return radius > 0 ? `blur(${radius}px)` : 'none'; }

function edgePose(preset: PresencePreset, offsets: Partial<Pose>, node: HTMLElement): Pose {
  const pose = { ...rest, opacity: 0, ...offsets };
  if (preset === 'sidebarPeek' || preset === 'sheet' || preset === 'menu' || preset === 'tooltip') {
    const direction = getComputedStyle(node).direction || node.closest('[dir]')?.getAttribute('dir');
    const rtl = direction === 'rtl';
    if (preset === 'sidebarPeek') {
      if (rtl) pose.x *= -1;
    } else {
      const sheet = preset === 'sheet';
      const edge = node.closest('[data-side]')?.getAttribute('data-side');
      // Flint SheetContent uses start/end; Base positioning uses physical or inline-* sides.
      const side = edge === 'start' || edge === 'end' ? 'inline-' + edge
        : edge ?? (sheet ? 'inline-end' : 'bottom');
      const distance = sheet ? pose.x : pose.y;
      const left = side === 'left' || side === (rtl ? 'inline-end' : 'inline-start');
      const right = side === 'right' || side === (rtl ? 'inline-start' : 'inline-end');
      pose.x = left ? -distance : right ? distance : 0;
      pose.y = left || right ? 0 : side === 'top' ? -distance : distance;
    }
  }
  return pose;
}

type ActorProps = Omit<SpringPresenceProps, 'presenceKey' | 'present' | 'initial'>;

function Actor({ preset = 'scene', children, ref, style, enterOnMount, ...props }: ActorProps & { enterOnMount: boolean }) {
  const [present, remove] = usePresence();
  const reduced = useMotionReduced();
  const host = useRef<HTMLDivElement>(null);
  const joinedRef = useJoinedRef(host, present ? ref : undefined);
  const first = useRef(enterOnMount);
  const onExit = useRef(remove);
  useLayoutEffect(() => { onExit.current = remove; }, [remove]);

  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const scale = useMotionValue(1);
  const opacity = useMotionValue(1);
  const blur = useMotionValue(0);
  const values = useMemo(() => ({ x, y, scale, opacity, blur }), [x, y, scale, opacity, blur]);
  const filter = useTransform(blur, blurFilter);
  const alpha = useTransform(opacity, n => Math.max(0, Math.min(1, n)));

  // Sample the renderer on a committed intent, not on bundle arrival. A late
  // LazyMotion load or a policy change must never replay a static first paint.
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const fresh = first.current;
    first.current = false;
    let live = true;
    if (!present) {
      const active = node.ownerDocument.activeElement;
      if (active instanceof HTMLElement && node.contains(active)) active.blur();
    }
    const renderer = visualElementStore.get(node);
    const snap = (pose: Pose) => {
      for (const c of channels) values[c].jump(pose[c]);
      // Derived values and DOM writes normally flush on the next frame. A
      // hidden tab may never get that frame; commit a static pose now.
      alpha.jump(pose.opacity);
      filter.jump(blurFilter(pose.blur));
      renderer?.render();
    };
    let visibility: IntersectionObserver | undefined;
    const finish = () => {
      if (!live) return;
      live = false;
      visibility?.disconnect();
      if (!present) onExit.current?.();
    };
    const recipe = recipes[preset];
    if (reduced || !renderer) {
      snap(rest);
      // AnimatePresence registers the exiting key in its parent layout effect.
      if (!present) queueMicrotask(finish);
    } else {
      if (fresh && present) snap(edgePose(preset, recipe.from, node));
      const target = present ? rest : edgePose(preset, recipe.out, node);
      const spring = present ? springPresets[recipe.spring] : presenceExitSpring;
      const tracks = channels.flatMap(c => {
        const value = values[c];
        const velocity = value.getVelocity();
        if (value.get() === target[c] && velocity === 0) return [];
        return [animate(value, target[c], { ...spring, velocity, restDelta: 0.001, restSpeed: 0.05 })];
      });
      const Observer = node.ownerDocument.defaultView?.IntersectionObserver;
      if (tracks.length && Observer) {
        visibility = new Observer(entries => {
          if (live && entries.some(entry => !entry.isIntersecting)) { snap(target); finish(); }
        });
        visibility.observe(node);
      }
      if (!present || tracks.length) void Promise.all(tracks).then(finish);
    }
    return () => {
      live = false;
      visibility?.disconnect();
      // stop preserves the motion values' last samples for the next target.
      for (const c of channels) values[c].stop();
    };
  }, [alpha, filter, present, preset, reduced, values]);

  return (
    <m.div data-slot="spring-presence" {...props} ref={joinedRef}
      {...{ inert: !present || props.inert }} aria-hidden={present ? props['aria-hidden'] : true}
      style={{ ...style, x, y, scale, opacity: alpha, ...(preset === 'command' && { filter }),
        ...((preset === 'menu' || preset === 'tooltip') && { transformOrigin: style?.transformOrigin ?? 'var(--transform-origin, center top)' }),
        ...(!present && { pointerEvents: 'none' }) }}>
      <>{children}</>
    </m.div>
  );
}

export function SpringPresence({ present, presenceKey, initial = false, ...props }: SpringPresenceProps) {
  return <AnimatePresence initial={initial}>
    {present && <PresenceContext.Consumer key={presenceKey ?? 'presence'}>
      {context => <Actor {...props} enterOnMount={context?.initial !== false} />}
    </PresenceContext.Consumer>}
  </AnimatePresence>;
}
