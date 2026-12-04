import { createContext, useContext, useLayoutEffect, useRef } from 'react';
import { getSceneViewId } from '../../components/SceneBar/types';
import type { SnapDropTarget, SnapMultiTemplate, SnapRect } from './snapTree';
import type { SnapMemberId } from './workbenchSnapStore';

export interface SnapDeckContextValue {
  active: boolean;
  resizing: boolean;
  template: SnapMultiTemplate;
  members: Record<number, SnapMemberId>;
  focusedCell: number;
  cells: readonly SnapRect[];
  /** Offset of the snap stage origin (including padding) inside SplitView root. */
  stageOffset: { x: number; y: number };
  draggingMemberId: SnapMemberId | null;
  resolveMemberLabel: (memberId: SnapMemberId) => string;
  focusCell: (cell: number) => void;
  toggleMaximizeCell: (cell: number) => void;
  removeCell: (cell: number) => void;
  startMemberDrag: (
    event: React.PointerEvent<HTMLElement>,
    memberId: SnapMemberId,
    label: string,
  ) => void;
  openPickerForCell: (
    anchor: HTMLElement,
    memberId: SnapMemberId,
    cell: number,
    label: string,
  ) => void;
  schedulePickerForCell: (
    anchor: HTMLElement,
    memberId: SnapMemberId,
    cell: number,
    label: string,
  ) => void;
  scheduleHidePicker: () => void;
}

export const SnapDeckContext = createContext<SnapDeckContextValue | null>(null);

export function useSnapDeck(): SnapDeckContextValue | null {
  return useContext(SnapDeckContext);
}

/**
 * Finds which snap cell hosts a given rendered scene view ID.
 * When `primarySessionMemberId` is provided, the shared `'session'` host binds
 * strictly to that member so additional `session:*` panes can render in parallel.
 */
export function findSnapCellForView(
  members: Record<number, SnapMemberId>,
  viewId: string,
  primarySessionMemberId?: SnapMemberId | null,
): { cell: number; memberId: SnapMemberId } | null {
  for (const [cellKey, memberId] of Object.entries(members)) {
    if (memberId === viewId) {
      return { cell: Number(cellKey), memberId };
    }
    if (
      viewId === 'session'
      && memberId !== 'canvas'
      && (primarySessionMemberId ? memberId === primarySessionMemberId : getSceneViewId(memberId) === 'session')
    ) {
      return { cell: Number(cellKey), memberId };
    }
  }
  return null;
}

export function getSnapMemberTone(memberId: SnapMemberId): string {
  if (memberId === 'canvas') return 'canvas';
  const viewId = getSceneViewId(memberId);
  if (viewId === 'session') return 'session';
  if (viewId === 'browser') return 'browser';
  if (viewId === 'terminal' || viewId === 'shell') return 'terminal';
  if (viewId === 'git') return 'git';
  if (String(viewId).startsWith('content:')) return 'code';
  if (String(viewId).startsWith('miniapp:')) return 'miniapp';
  return 'default';
}

export function formatDropTargetLabel(target: SnapDropTarget, isZh: boolean): string {
  if (target.kind === 'cell') {
    return target.memberId
      ? (isZh ? '松手交换两格位置' : 'Release to swap panes')
      : (isZh ? '放入此空位' : 'Drop into empty slot');
  }
  if (target.labelKey === 'leftHalf') return isZh ? '吸附到左半屏' : 'Snap to left half';
  if (target.labelKey === 'rightHalf') return isZh ? '吸附到右半屏' : 'Snap to right half';
  if (target.labelKey === 'topFull') return isZh ? '展开为单栏全屏' : 'Expand to single view';
  const side = target.side === 'right' ? (isZh ? '右侧' : 'Right') : (isZh ? '左侧' : 'Left');
  const vert = target.vertical === 'bottom' ? (isZh ? '下格' : 'bottom') : (isZh ? '上格' : 'top');
  const tpl = target.templateMeta ? (isZh ? target.templateMeta.labelZh : target.templateMeta.labelEn) : '';
  return isZh ? `吸附到${side}${vert}${tpl ? `（${tpl}）` : ''}` : `Snap ${side} ${vert}${tpl ? ` (${tpl})` : ''}`;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Plays a lightweight WAAPI FLIP transition when a snap surface moves or
 * resizes due to template changes or swaps (skipped during live divider drags).
 */
export function useSnapFlip(
  elementRef: React.RefObject<HTMLElement | null>,
  rect: SnapRect | null,
  enabled: boolean,
  resizing: boolean,
): void {
  const prevRectRef = useRef<SnapRect | null>(null);
  const x = rect?.x ?? null;
  const y = rect?.y ?? null;
  const width = rect?.width ?? null;
  const height = rect?.height ?? null;

  useLayoutEffect(() => {
    const el = elementRef.current;
    if (!enabled || x === null || y === null || width === null || height === null || !el) {
      prevRectRef.current = null;
      return;
    }

    const nextRect: SnapRect = { x, y, width, height };
    const from = prevRectRef.current;
    prevRectRef.current = nextRect;

    if (resizing || prefersReducedMotion() || typeof el.animate !== 'function') {
      return;
    }

    if (!from || from.width <= 0 || from.height <= 0 || width <= 0 || height <= 0) {
      el.animate(
        [
          { opacity: 0.72, transform: 'scale(0.985)' },
          { opacity: 1, transform: 'scale(1)' },
        ],
        { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
      return;
    }

    const dx = from.x - x;
    const dy = from.y - y;
    const sx = from.width / width;
    const sy = from.height / height;

    if (
      Math.abs(dx) < 0.5 &&
      Math.abs(dy) < 0.5 &&
      Math.abs(sx - 1) < 0.005 &&
      Math.abs(sy - 1) < 0.005
    ) {
      return;
    }

    el.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
        { transform: 'translate(0px, 0px) scale(1, 1)' },
      ],
      { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }, [elementRef, x, y, width, height, enabled, resizing]);
}
