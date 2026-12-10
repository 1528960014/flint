import { AnimatePresence, MotionContext, useIsPresent, visualElementStore } from 'motion/react';
import * as m from 'motion/react-m';
import { Component, forwardRef, useCallback, useLayoutEffect, useRef, type ReactNode, type Ref, type RefObject } from 'react';
import { cn } from '../primitives/cn';
import { useJoinedRef } from '../primitives/useJoinedRef';
import { useMotionReduced } from './MotionProvider';
import { springPresets } from './presets';
import type { LayoutListProps, SharedElementProps, SpringPillProps } from './recipeTypes';

export type { LayoutListProps, SharedElementProps, SpringPillProps } from './recipeTypes';

const atRest = { opacity: 1, y: 0 };
const appear = { opacity: 0, y: 6 };
const disappear = { opacity: 0, y: -2, transition: { duration: 0.1 } };
const instant = { type: false } as const;

// Motion 12 snapshots reducedMotion/skipAnimations when a visual element
// mounts. Sync *this* projection on live policy changes rather than keying
// the subtree (which would throw away focus, drafts and the shared actor).
function useProjectionHost<T extends HTMLElement>(reduced: boolean, ref?: Ref<T>) {
  const host = useRef<T>(null);
  useLayoutEffect(() => {
    const visual = host.current && visualElementStore.get(host.current);
    if (!visual) return;
    visual.shouldReduceMotion = reduced;
    visual.shouldSkipAnimations = reduced;
    if (reduced) {
      visual.projection?.finishAnimation();
      // Complete instead of stopping: a pending exit must still resolve.
      visual.getValue('opacity')?.animation?.complete();
      visual.getValue('y')?.animation?.complete();
    }
  }, [reduced]);
  return { host, attach: useJoinedRef(host, ref) };
}

// popLayout measures this ref before removing the row from normal flow.
const Row = forwardRef<HTMLLIElement, { children: ReactNode; className?: string }>(
  function Row({ children, className }, ref) {
    const present = useIsPresent();
    const reduced = useMotionReduced();
    const { attach } = useProjectionHost(reduced, ref);
    // No renderer yet (cold LazyMotion, SSR or static use): never hide a
    // new row waiting for an animation that may not run.
    return <MotionContext.Consumer>{({ visualElement: listRenderer }) => (
      <m.li ref={attach} data-slot="layout-list-item" className={className}
        layout="position" layoutDependency={reduced ? false : undefined} tabIndex={-1}
        {...{ inert: !present }} hidden={reduced && !present} aria-hidden={!present || undefined}
        initial={reduced || !listRenderer ? false : appear} animate={atRest} exit={reduced ? atRest : disappear}
        transition={reduced ? instant : springPresets.layout}>
        <>{children}</>
      </m.li>
    )}</MotionContext.Consumer>;
  },
);

// Capture the actual focused control before React moves a keyed row (which can
// blur it) or Motion makes a departing row inert. Never steal focus from outside.
interface ListFocusProps { list: RefObject<HTMLUListElement | null>; children: ReactNode }
interface FocusSnapshot { control: HTMLElement; row: Element; neighbors: Element[] }

class ListFocus extends Component<ListFocusProps, unknown, FocusSnapshot | null> {
  getSnapshotBeforeUpdate(): FocusSnapshot | null {
    const list = this.props.list.current;
    const control = list?.ownerDocument.activeElement;
    if (!list || !(control instanceof HTMLElement) || !list.contains(control)) return null;
    const rows = Array.from(list.children).filter(row => !row.hasAttribute('inert'));
    const index = rows.findIndex(row => row.contains(control));
    const row = rows[index];
    return row ? { control, row, neighbors: [...rows.slice(index + 1), ...rows.slice(0, index).reverse()] } : null;
  }

  componentDidUpdate(_prev: ListFocusProps, _state: unknown, snapshot?: FocusSnapshot | null) {
    const list = this.props.list.current;
    if (!snapshot || !list) return;
    const { control, row, neighbors } = snapshot;
    const active = list.ownerDocument.activeElement;
    if (active !== control && active !== list.ownerDocument.body) return;
    if (row.parentElement === list && !row.hasAttribute('inert') && control.isConnected) {
      if (active !== control) control.focus({ preventScroll: true });
      return;
    }
    const neighbor = [row, ...neighbors].find(el => el.parentElement === list && !el.hasAttribute('inert'))
      ?? list.querySelector(':scope > li:not([inert])');
    const next = neighbor?.querySelector<HTMLElement>(
      'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
    );
    (next ?? (neighbor instanceof HTMLElement ? neighbor : list)).focus({ preventScroll: true });
  }

  render() { return this.props.children; }
}

export function LayoutList<T>({ items, getKey, renderItem, itemClassName, initial = false,
  style, ref, ...props }: LayoutListProps<T>) {
  const list = useRef<HTMLUListElement>(null);
  const joinedRef = useJoinedRef(list, ref);
  return (
    <ListFocus list={list}>
      <m.ul data-slot="layout-list" tabIndex={-1} {...props} ref={joinedRef} style={{ position: 'relative', ...style }}>
        <AnimatePresence initial={initial} mode="popLayout">
          {items.map((item, i) =>
            <Row key={getKey(item)} className={itemClassName}>{renderItem(item, i)}</Row>)}
        </AnimatePresence>
      </m.ul>
    </ListFocus>
  );
}

// A portal can move between windows in one JS realm. Keep document identity
// (not a detached tree) for the measured source of a shared projection.
const owner = new WeakMap<object, WeakRef<Document>>();

export function SharedElement({ layoutId, layout = true, children, ref, ...props }: SharedElementProps) {
  const reduced = useMotionReduced();
  const { host, attach } = useProjectionHost(reduced, ref);
  const register = useCallback((node: HTMLDivElement | null) => {
    const projection = node && visualElementStore.get(node)?.projection;
    if (projection) owner.set(projection, new WeakRef(node.ownerDocument));
    return attach(node);
  }, [attach]);

  function checkHandoff() {
    const node = host.current;
    const projection = node && visualElementStore.get(node)?.projection;
    const source = projection?.resumeFrom;
    const box = source?.snapshot?.measuredBox;
    const win = node?.ownerDocument.defaultView;
    if (!source || !box || !win || !projection) return;
    // Reuse Motion's commit-time page-space snapshot; do not add an observer
    // or a second geometry read, and never fly a card in from another viewport.
    const sourceDoc = owner.get(source)?.deref();
    if ((sourceDoc && sourceDoc !== node.ownerDocument) ||
        box.x.max <= win.scrollX || box.x.min >= win.scrollX + win.innerWidth ||
        box.y.max <= win.scrollY || box.y.min >= win.scrollY + win.innerHeight) {
      projection.setOptions({ transition: instant });
    }
  }

  return (
    <m.div data-slot="shared-element" {...props} ref={register} layoutId={layoutId}
      layout={layout} layoutDependency={reduced ? false : undefined} onLayoutMeasure={checkHandoff}
      transition={reduced ? instant : springPresets.layout}>
      <>{children}</>
    </m.div>
  );
}

export function SpringPill({ layoutId, active = true, style, className, ref, ...props }: SpringPillProps) {
  const reduced = useMotionReduced();
  const { attach } = useProjectionHost(reduced, ref);
  if (!active) return null;
  return (
    <m.span data-slot="spring-pill" {...props} ref={attach} aria-hidden="true" initial={false}
      layoutId={layoutId} layoutDependency={reduced ? false : undefined} transition={reduced ? instant : springPresets.layout}
      className={cn('absolute inset-0 -z-10 rounded-[inherit] bg-surface-elevated', className)}
      style={{ ...style, pointerEvents: 'none' }} />
  );
}
