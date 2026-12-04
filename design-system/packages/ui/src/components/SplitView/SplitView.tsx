import {
  createContext, useContext, useId, useLayoutEffect, useRef, useState,
  type CSSProperties, type HTMLAttributes, type ReactNode,
} from 'react';
import { classNames } from '../../internal/classNames';
import { inertProps } from '../../internal/inert';
import { usePaneResize } from '../../internal/usePaneResize';
import styles from './SplitView.module.css';

export type SplitViewMode = 'split' | 'primary' | 'secondary';
const SplitViewModeContext = createContext<SplitViewMode>('split');
const SplitViewLayoutContext = createContext<'split' | 'overlay'>('split');

/** Stable sibling hosts can change panes without reparenting their React tree. */
export function SplitViewSurface({ pane, active = true, className, children, ...props }:
  HTMLAttributes<HTMLDivElement> & { pane: 'primary' | 'secondary'; active?: boolean }) {
  const mode = useContext(SplitViewModeContext);
  const layout = useContext(SplitViewLayoutContext);
  const hidden = mode !== 'split' && mode !== pane;
  return <div {...props} tabIndex={-1}
    className={classNames(styles.pane, styles[pane], styles.surface, className)}
    hidden={hidden} aria-hidden={hidden || !active}
    {...inertProps(Boolean(hidden || !active))}
    data-split-surface={pane} data-split-active={!hidden && active} data-pane-layout={layout}>
    {children}
  </div>;
}

/** Absolutely positioned primary content that stays clear of the secondary overlay. */
export function SplitViewPrimaryDock({ className, children, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div {...props} className={classNames(styles.primaryDock, className)}
    data-openbitfun-component="split-view" data-openbitfun-part="primaryDock">{children}</div>;
}

export interface SplitViewHeaderGeometry {
  /** Shares the pane's live CSS size, including pointer resizing and clamping. */
  columnClassName: string;
}

export interface SplitViewProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  primary?: ReactNode;
  secondary?: ReactNode;
  /** A flat deck of SplitViewSurface children; keys belong to content, not panes. */
  surfaces?: ReactNode;
  /** Shared geometry for chrome that must align with the pane divider. */
  header?: ReactNode | ((geometry: SplitViewHeaderGeometry) => ReactNode);
  mode?: SplitViewMode;
  layout?: 'split' | 'overlay';
  secondarySide?: 'left' | 'right';
  /** Physical right slot width in split layout; secondary width in overlay layout. */
  rightSize: number;
  minLeftSize?: number;
  minRightSize?: number;
  maxRightSize?: number;
  defaultRightSize?: number;
  onRightSizeChange: (size: number) => void;
  onResizeStateChange?: (resizing: boolean) => void;
  dividerLabel: string;
  dividerActions?: ReactNode;
  primaryPaneProps?: HTMLAttributes<HTMLDivElement>;
  secondaryPaneProps?: HTMLAttributes<HTMLDivElement>;
}

/** Shrink to the available space without mutating the owner's preferred size. */
function sizeBounds(width: number, dividerWidth: number, minLeft: number, minRight: number, maxRight: number) {
  const available = Math.max(0, width - dividerWidth);
  // Preserve both minimums when they fit, then keep the right pane usable
  // without letting it consume more than half of a very narrow workspace.
  const left = Math.min(minLeft, Math.max(available / 2, available - minRight));
  const max = Math.max(0, Math.min(maxRight, available - left));
  return { min: Math.min(minRight, max), max };
}

export function SplitView({
  primary, secondary, surfaces, header, mode = 'split', layout = 'split', secondarySide = 'right', rightSize,
  minLeftSize = 0, minRightSize = 0, maxRightSize = Number.MAX_SAFE_INTEGER,
  defaultRightSize = rightSize, onRightSizeChange, onResizeStateChange,
  dividerLabel, dividerActions, primaryPaneProps, secondaryPaneProps,
  className, style, onKeyDown, ...rest
}: SplitViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const dividerRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLDivElement>(null);
  const secondaryRef = useRef<HTMLDivElement>(null);
  const generatedId = useId();
  const primaryId = primaryPaneProps?.id ?? `${generatedId}-primary`;
  const secondaryId = secondaryPaneProps?.id ?? `${generatedId}-secondary`;
  const [width, setWidth] = useState<number | null>(null);
  const [dividerWidth, setDividerWidth] = useState(0);
  const { startResize, cancelResize } = usePaneResize();
  const paintedSize = useRef(rightSize);
  const callbacks = useRef({ onRightSizeChange, onResizeStateChange });
  callbacks.current = { onRightSizeChange, onResizeStateChange };
  const bounds = width === null ? { min: minRightSize, max: maxRightSize }
    : sizeBounds(width, dividerWidth, minLeftSize, minRightSize, maxRightSize);
  // The observer keeps these current without a layout read in pointer handlers.
  // A queued frame must also use any bounds published since it was scheduled.
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const resizeDirection = layout === 'overlay' && secondarySide === 'left' ? -1 : 1;
  const resolvedSize = Math.min(bounds.max, Math.max(bounds.min, rightSize));
  const resolvedSizeRef = useRef(resolvedSize);
  resolvedSizeRef.current = resolvedSize;

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const next = root.getBoundingClientRect().width;
      // A hidden host has no useful dimensions; wait until its next layout.
      if (next > 0) setWidth(previous => previous === next ? previous : next);
      const divider = dividerRef.current?.getBoundingClientRect().width ?? 0;
      if (divider > 0) setDividerWidth(divider);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(root);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [mode, layout]);

  // React may publish new observer bounds while a drag is in progress.
  useLayoutEffect(() => { paintedSize.current = resolvedSize; }, [resolvedSize]);
  useLayoutEffect(() => { cancelResize(); }, [mode, layout, secondarySide, cancelResize]);

  useLayoutEffect(() => {
    const hiddenSurface = document.activeElement?.closest('[data-split-surface]');
    const hiddenPane = mode === 'primary' ? secondaryRef.current : mode === 'secondary' ? primaryRef.current : null;
    if ((hiddenSurface && rootRef.current?.contains(hiddenSurface) && mode !== 'split' && hiddenSurface.getAttribute('data-split-surface') !== mode) || hiddenPane?.contains(document.activeElement) || (mode !== 'split' && dividerRef.current?.contains(document.activeElement))) {
      (rootRef.current?.querySelector<HTMLElement>(`[data-split-surface="${mode}"][data-split-active="true"]`)
        ?? (mode === 'primary' ? primaryRef : secondaryRef).current)?.focus({ preventScroll: true });
    }
  }, [mode]);

  return (
    <SplitViewLayoutContext.Provider value={layout}><SplitViewModeContext.Provider value={mode}><div
      {...rest}
      ref={rootRef}
      className={classNames(styles.root, className)}
      style={{ ...style, '--_split-view-right-size': `${resolvedSize}px` } as CSSProperties}
      data-openbitfun-component="split-view" data-openbitfun-part="root"
      data-has-header={header ? true : undefined} data-mode={mode} data-layout={layout} data-secondary-side={secondarySide}
      onKeyDown={event => {
        onKeyDown?.(event);
        if (event.defaultPrevented || event.key !== 'F6' || event.altKey || event.ctrlKey || event.metaKey) return;
        const primaryTarget = rootRef.current?.querySelector<HTMLElement>('[data-split-surface="primary"][data-split-active="true"]') ?? primaryRef.current;
        const secondaryTarget = rootRef.current?.querySelector<HTMLElement>('[data-split-surface="secondary"][data-split-active="true"]') ?? secondaryRef.current;
        const panes = mode === 'primary' ? [primaryTarget] : mode === 'secondary' ? [secondaryTarget]
          : secondarySide === 'left' ? [secondaryTarget, primaryTarget] : [primaryTarget, secondaryTarget];
        const current = panes.findIndex(pane => pane?.contains(document.activeElement));
        const next = current < 0 ? (event.shiftKey ? panes.length - 1 : 0)
          : (current + (event.shiftKey ? -1 : 1) + panes.length) % panes.length;
        event.preventDefault();
        event.stopPropagation();
        panes[next]?.focus({ preventScroll: true });
      }}
    >
      {header && <div className={styles.header}>{typeof header === 'function'
        ? header({ columnClassName: styles.headerColumns! }) : header}</div>}
      <div {...primaryPaneProps} ref={primaryRef} id={primaryId} tabIndex={-1}
        className={classNames(styles.pane, styles.primary, primaryPaneProps?.className)}
        data-openbitfun-component="split-view" data-openbitfun-part="primary" data-pane-layout={layout} hidden={mode === 'secondary'}>
        {primary}
      </div>
      <div ref={dividerRef} className={styles.divider} data-openbitfun-component="split-view" data-openbitfun-part="divider" hidden={mode !== 'split'}>
        <div className={styles.resizeHandle} role="separator" tabIndex={mode === 'split' ? 0 : -1}
          data-openbitfun-component="split-view" data-openbitfun-part="resizeHandle" data-pane-divider="x"
          aria-label={dividerLabel} aria-orientation="vertical" aria-controls={layout === 'overlay' || secondarySide === 'right' ? secondaryId : primaryId}
          aria-valuemin={Math.round(bounds.min)} aria-valuemax={Math.round(bounds.max)} aria-valuenow={Math.round(resolvedSize)}
          onPointerDown={event => {
            const container = rootRef.current;
            const handle = event.currentTarget;
            if (!container) return;
            startResize(event, {
              container,
              cancelValue: () => resolvedSizeRef.current,
              valueAt: delta => {
                const { min, max } = boundsRef.current;
                return Math.min(max, Math.max(min, resolvedSize - delta * resizeDirection));
              },
              paint: (size, final) => {
                if (final ? size === paintedSize.current : Math.round(size) === Math.round(paintedSize.current)) return;
                paintedSize.current = size;
                container.style.setProperty('--_split-view-right-size', `${size}px`);
                handle.setAttribute('aria-valuenow', String(Math.round(size)));
              },
              commit: size => callbacks.current.onRightSizeChange(size),
              onResizeStateChange: resizing => callbacks.current.onResizeStateChange?.(resizing),
            });
          }}
          onDoubleClick={() => onRightSizeChange(Math.min(bounds.max, Math.max(bounds.min, defaultRightSize)))}
          onKeyDown={event => {
            if (event.currentTarget.hasAttribute('data-resize-active')) return;
            let next: number;
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              next = resolvedSize + (event.key === 'ArrowRight' ? -1 : 1) * resizeDirection * (event.shiftKey ? 50 : 10);
            } else if (event.key === 'Home') next = bounds.min;
            else if (event.key === 'End') next = bounds.max;
            else return;
            event.preventDefault();
            event.stopPropagation();
            onRightSizeChange(Math.min(bounds.max, Math.max(bounds.min, next)));
          }}
        />
        {dividerActions && <div className={styles.actions} data-openbitfun-component="split-view" data-openbitfun-part="actions">{dividerActions}</div>}
      </div>
      <div {...secondaryPaneProps} ref={secondaryRef} id={secondaryId} tabIndex={-1}
        className={classNames(styles.pane, styles.secondary, secondaryPaneProps?.className)}
        data-openbitfun-component="split-view" data-openbitfun-part="secondary" data-pane-layout={layout} hidden={mode === 'primary'}>
        {secondary}
      </div>
      {surfaces}
    </div></SplitViewModeContext.Provider></SplitViewLayoutContext.Provider>
  );
}
