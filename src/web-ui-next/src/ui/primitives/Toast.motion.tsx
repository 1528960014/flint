import type { Toast as Base } from '@base-ui/react/toast';
import type { HTMLProps } from '@base-ui/react/types';
import { calcGeneratorDuration, spring } from 'motion';
import { useId, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { useMotionReduced } from '../motion/core-reduced-motion';
import { SharedElement } from '../motion/LayoutRecipes';
import { releaseSpring } from '../motion/presets';
import { surfaceRender } from './DialogSurface.motion';

type Drag = { x: number; y: number; vx: number; vy: number; t: number };

/** Base owns gesture recognition, direction/dismiss thresholds, capture,
 * timers and the live region. We decorate its drag offset at release. */
export function ToastFace({ dom, state, delegate }: {
  dom: HTMLProps; state: Base.Root.State; delegate?: Base.Root.Props['render'];
}) {
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const release = useRef<Animation | null>(null);
  const reduced = useMotionReduced();
  const open = state.transitionStatus !== 'ending';
  const styles = dom.style as (CSSProperties & { '--toast-offset-y'?: string; '--toast-index'?: number });
  const bottom = `calc(${styles['--toast-offset-y'] ?? '0px'} + ${styles['--toast-index'] ?? 0} * var(--spacing) * 2)`;
  const lastSlot = useRef(bottom);
  useLayoutEffect(() => { if (open) lastSlot.current = bottom; }, [open, bottom]);

  const transform = styles.transform;
  useLayoutEffect(() => {
    const node = host.current;
    if (!node || reduced || !node.animate) {
      release.current?.cancel(); drag.current = null; return;
    }
    if (state.swiping && transform) {
      // On re-grab Base has sampled the displayed transform before this commit.
      release.current?.cancel();
      const matrix = new DOMMatrixReadOnly(transform);
      const t = performance.now(), old = drag.current;
      const dt = old && t > old.t ? (t - old.t) / 1000 : 0;
      drag.current = { x: matrix.m41, y: matrix.m42, t,
        vx: old && dt ? (matrix.m41 - old.x) / dt : 0, vy: old && dt ? (matrix.m42 - old.y) / dt : 0 };
    } else if (drag.current) {
      const { x, y, vx, vy } = drag.current;
      drag.current = null;
      if (!x && !y) return;
      // Accepted swipe fades out from the release position. A short or
      // cancelled swipe springs back; the button/keyboard path stays native.
      if (!open) {
        node.style.transform = `translate(${x}px,${y}px)`;
        // Base may reuse an ending toast ID. Do not strand that next notice
        // at the dismissed offset (also clear on live reduce/unmount).
        return () => { node.style.transform = transform ?? ''; };
      }
      const curve = (v: number, speed: number) => spring({
        ...releaseSpring(v, speed, Math.abs(v)), keyframes: [v, 0],
      });
      const cx = curve(x, vx), cy = curve(y, vy);
      const duration = Math.max(calcGeneratorDuration(cx), calcGeneratorDuration(cy));
      if (duration && Number.isFinite(duration)) {
        const steps = Math.ceil(duration / (1000 / 120));
        release.current = node.animate(Array.from({ length: steps + 1 }, (_, i) => ({
          transform: i === steps ? 'none' : `translate(${cx.next(duration * i / steps).value}px,${cy.next(duration * i / steps).value}px)`,
        })), { duration });
      }
    }
  }, [state.swiping, transform, reduced, open]);
  useLayoutEffect(() => () => release.current?.cancel(), []);

  const render = surfaceRender('toast', typeof delegate === 'function' ? p => delegate(p, state) : delegate, host);
  return <SharedElement data-slot="toast-stack-slot" layoutId={id} layout="position" hidden={state.limited}
    className="pointer-events-none absolute inset-x-0" style={{ bottom: open ? bottom : lastSlot.current }}>
    {render(dom, { open })}
  </SharedElement>;
}
