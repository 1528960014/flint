import { animate, useMotionValue, visualElementStore, type MotionValue } from 'motion/react';
import * as m from 'motion/react-m';
import { useCallback, useLayoutEffect, useRef } from 'react';
import { cn } from '../primitives/cn';
import { useMotionReduced } from './MotionProvider';
import { releaseSpring, springPresets } from './presets';
import type { DragReleaseProps, PressScaleProps } from './recipeTypes';

export type { DragReleaseProps, PressScaleProps } from './recipeTypes';

// Only a held gesture needs a window listener. Changing mode or unmounting
// also interrupts a spring already returning to rest.
function useGestureCleanup(reset: () => void, mode: boolean | string) {
  const remove = useRef<(() => void) | null>(null);
  const unwatch = useCallback(() => {
    remove.current?.();
    remove.current = null;
  }, []);
  const cancel = useCallback(() => { unwatch(); reset(); }, [reset, unwatch]);
  useLayoutEffect(() => cancel, [cancel, mode]);

  function watch(node: HTMLElement) {
    unwatch();
    const win = node.ownerDocument.defaultView;
    win?.addEventListener('blur', cancel);
    remove.current = () => win?.removeEventListener('blur', cancel);
  }
  return { watch, unwatch };
}

export function PressScale({ pressedScale = 0.97, disabled, type = 'button', children, faceClassName, dangerouslySetInnerHTML,
  onPointerDown, onPointerUp, onPointerLeave, onPointerCancel, onLostPointerCapture,
  onKeyDown, onKeyUp, onBlur, ...props }: PressScaleProps) {
  const reduced = useMotionReduced();
  const face = useRef<HTMLSpanElement>(null);
  const scale = useMotionValue(1);
  const held = useRef<number | string | null>(null);
  const enabled = !disabled && !reduced && props['aria-disabled'] !== true && props['aria-disabled'] !== 'true';
  const reset = useCallback(() => {
    held.current = null;
    scale.jump(1);
    // A disabled/hidden control may never receive another animation frame.
    if (face.current) visualElementStore.get(face.current)?.render();
  }, [scale]);
  const { watch, unwatch } = useGestureCleanup(reset, enabled);

  function press(id: number | string, node: HTMLButtonElement) {
    if (!enabled || !node.isConnected || node.matches(':disabled') || held.current !== null ||
        !face.current || !visualElementStore.has(face.current)) return;
    held.current = id;
    watch(node);
    const target = Number.isFinite(pressedScale) ? Math.max(0.94, Math.min(1, pressedScale)) : 0.97;
    void animate(scale, target, springPresets.snappy);
  }
  function release(id = held.current) {
    if (held.current === null || held.current !== id) return;
    held.current = null;
    unwatch();
    void animate(scale, 1, springPresets.snappy);
  }
  return (
    <button data-slot="press-scale" {...props} type={type} disabled={disabled}
      onPointerDown={e => {
        onPointerDown?.(e);
        if (!e.defaultPrevented && e.button === 0 && e.isPrimary !== false) press(e.pointerId, e.currentTarget);
      }}
      onPointerUp={e => { onPointerUp?.(e); release(e.pointerId); }}
      onPointerCancel={e => { onPointerCancel?.(e); release(e.pointerId); }}
      onPointerLeave={e => { onPointerLeave?.(e); release(e.pointerId); }}
      onLostPointerCapture={e => { onLostPointerCapture?.(e); release(e.pointerId); }}
      onKeyDown={e => {
        onKeyDown?.(e);
        if (e.defaultPrevented || e.nativeEvent.isComposing || e.repeat) return;
        if (e.key === ' ' || e.key === 'Enter') press(e.key, e.currentTarget);
        else if (e.key === 'Escape') release();
      }}
      onKeyUp={e => { onKeyUp?.(e); release(e.key); }}
      onBlur={e => { onBlur?.(e); release(); }}>
      <m.span data-slot="press-scale-face" ref={face} className={cn('inline-flex items-center justify-center gap-[inherit]', faceClassName)}
        style={{ scale: enabled ? scale : 1 }} dangerouslySetInnerHTML={dangerouslySetInnerHTML}>
        {dangerouslySetInnerHTML ? undefined : <>{children}</>}
      </m.span>
    </button>
  );
}

interface Grab { id: number; node: HTMLDivElement; clientX: number; clientY: number; x: number; y: number }

// Direct tracking inside the constraint, then a small bounded elastic margin.
// Re-grabbing in that margin must not compress an already-compressed position.
function travel(origin: number, delta: number, elasticity: number) {
  const target = origin + delta;
  const sign = Math.sign(target);
  const edge = Math.max(16, sign * origin);
  const extra = Math.abs(target) - edge;
  if (extra <= 0) return target;
  const allowance = Math.max(0, 16 * (1 + elasticity) - edge);
  return sign * (edge + allowance * extra / (16 + extra));
}

function returnToOrigin(value: MotionValue<number>, range: number) {
  const offset = value.get(), velocity = value.getVelocity();
  if (offset || velocity) void animate(value, 0, releaseSpring(offset, velocity, range));
}

export function DragRelease({ axis = 'both', disabled, elasticity = 0.35, children, style,
  onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onLostPointerCapture, ...props }: DragReleaseProps) {
  const reduced = useMotionReduced();
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const grab = useRef<Grab | null>(null);
  const enabled = !disabled && !reduced;
  const resistance = Number.isFinite(elasticity) ? Math.max(0, Math.min(1, elasticity)) : 0.35;
  const detach = useCallback(() => {
    const g = grab.current;
    grab.current = null;
    if (g?.node.hasPointerCapture?.(g.id)) g.node.releasePointerCapture(g.id);
  }, []);
  const reset = useCallback(() => { detach(); x.jump(0); y.jump(0); }, [detach, x, y]);
  const { watch, unwatch } = useGestureCleanup(reset, enabled && axis);

  function release(id: number) {
    if (grab.current?.id !== id) return;
    detach();
    unwatch();
    const range = 16 * (1 + resistance);
    returnToOrigin(x, range);
    returnToOrigin(y, range);
  }

  const touchAction = axis === 'x' ? 'pan-y' : axis === 'y' ? 'pan-x' : 'none';
  return (
    <m.div data-slot="drag-release" {...props}
      style={{ ...style, touchAction: enabled ? touchAction : style?.touchAction, x, y }}
      onPointerDown={e => {
        onPointerDown?.(e);
        const node = e.currentTarget;
        if (!enabled || !node.isConnected || !visualElementStore.has(node) ||
            e.defaultPrevented || e.button !== 0 || e.isPrimary === false || grab.current) return;
        if (e.target instanceof Element && e.target.closest('button, a[href], input, select, textarea, summary, [contenteditable="true"]')) return;
        node.setPointerCapture?.(e.pointerId);
        x.stop(); y.stop();
        grab.current = { node, id: e.pointerId, clientX: e.clientX, clientY: e.clientY, x: x.get(), y: y.get() };
        watch(node);
      }}
      onPointerMove={e => {
        onPointerMove?.(e);
        const g = grab.current;
        if (!g || g.id !== e.pointerId || !enabled) return;
        if (axis !== 'y') x.set(travel(g.x, e.clientX - g.clientX, resistance));
        if (axis !== 'x') y.set(travel(g.y, e.clientY - g.clientY, resistance));
      }}
      onPointerUp={e => { onPointerUp?.(e); release(e.pointerId); }}
      onPointerCancel={e => { onPointerCancel?.(e); release(e.pointerId); }}
      onLostPointerCapture={e => { onLostPointerCapture?.(e); release(e.pointerId); }}>
      <>{children}</>
    </m.div>
  );
}
