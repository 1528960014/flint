import { animate, useMotionValue } from 'motion/react';
import { useLayoutEffect, useRef } from 'react';
import { whileVisible } from '../motion/activity';
import { useMotionReduced } from '../motion/core-reduced-motion';
import { releaseSpring, springPresets, type SpringPresetName } from '../motion/presets';

/** Only the small decorative mark moves. Base retains the track, pointer
 * capture, form value and hit rect. Retarget the live value on reversals. */
export function useMarkSpring(target: 0 | 1, preset: SpringPresetName, disabled: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  const value = useMotionValue(target as number);
  const reduced = useMotionReduced();
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const paint = (n: number) => node.style.setProperty('--flint-mark', String(n));
    const finish = () => { value.jump(target); paint(target); };
    if (reduced || disabled || value.get() === target && !value.isAnimating()) { finish(); return; }
    let unwatch: (() => void) | null;
    const off = value.on('change', paint);
    const dispose = () => { off(); unwatch?.(); unwatch = null; };
    unwatch = whileVisible(node, () => { dispose(); finish(); });
    if (!unwatch) { dispose(); finish(); return; }
    const spring = preset === 'bouncy' && !target ? releaseSpring(value.get(), value.getVelocity(), 1) : springPresets[preset];
    const run = animate(value, target, { ...spring, onComplete: dispose });
    return () => { dispose(); run.stop(); };
  }, [value, target, reduced, disabled, preset]);
  return ref;
}
