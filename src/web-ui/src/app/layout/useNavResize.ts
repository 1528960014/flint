import { useCallback, useLayoutEffect, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { usePaneResize } from '@openbitfun/ui';

interface NavResizeOptions {
  workspaceRef: RefObject<HTMLDivElement | null>;
  width: number;
  minWidth: number;
  maxWidth: number;
  minSceneWidth: number;
  collapseThreshold: number;
  collapsed: boolean;
  onWidthChange: (width: number) => void;
  onCollapse: () => void;
  onResizeStateChange?: (resizing: boolean) => void;
}

export function useNavResize({
  workspaceRef, width, minWidth, maxWidth, minSceneWidth, collapseThreshold,
  collapsed, onWidthChange, onCollapse, onResizeStateChange,
}: NavResizeOptions) {
  const { startResize, cancelResize } = usePaneResize();
  useLayoutEffect(() => { if (collapsed) cancelResize(); }, [collapsed, cancelResize]);

  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const container = workspaceRef.current;
    if (!container || collapsed) return;
    const divider = event.currentTarget;
    const sceneLimit = Math.max(minWidth, Math.min(maxWidth, container.clientWidth - minSceneWidth));
    const startWidth = Math.min(width, sceneLimit);
    startResize(event, {
      container,
      cancelValue: () => width,
      valueAt: delta => Math.max(minWidth, Math.min(sceneLimit, startWidth + delta)),
      paint: next => {
        container.style.setProperty('--nav-width', `${next}px`);
        divider.setAttribute('aria-valuenow', String(Math.min(next, sceneLimit)));
      },
      commit: (next, delta) => {
        onWidthChange(next);
        if (startWidth + delta <= minWidth - collapseThreshold) onCollapse();
      },
      onResizeStateChange,
    });
  }, [collapsed, collapseThreshold, maxWidth, minWidth, minSceneWidth, onCollapse, onWidthChange, onResizeStateChange, startResize, width, workspaceRef]);

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const container = workspaceRef.current;
    if (!container || collapsed || event.currentTarget.hasAttribute('data-resize-active')) return;
    const sceneLimit = Math.max(minWidth, Math.min(maxWidth, container.clientWidth - minSceneWidth));
    const current = Math.min(width, sceneLimit);
    const step = event.shiftKey ? 40 : 10;
    let nextWidth: number;
    switch (event.key) {
      case 'ArrowLeft': nextWidth = current - step; break;
      case 'ArrowRight': nextWidth = current + step; break;
      case 'Home': nextWidth = minWidth; break;
      case 'End': nextWidth = sceneLimit; break;
      default: return;
    }
    event.preventDefault();
    onWidthChange(Math.max(minWidth, Math.min(sceneLimit, nextWidth)));
  }, [collapsed, maxWidth, minWidth, minSceneWidth, onWidthChange, width, workspaceRef]);

  return { onPointerDown, onKeyDown };
}
