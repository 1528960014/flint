/**
 * SnapDeckOverlay — renders shared 60fps resize dividers, Snap Assist empty-cell
 * pickers, and the magnetic drag-to-snap ghost preview over the workbench stage.
 */

import React from 'react';
import { X } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import {
  computeSnapCells,
  computeSnapDividers,
  resizeSnapTree,
  SNAP_PANE_GAP,
  snapCellCount,
  type SnapDropTarget,
  type SnapMultiTemplate,
  type SnapNode,
  type SnapRect,
} from './snapTree';
import { formatDropTargetLabel, getSnapMemberTone } from './snapDeckContext';
import type { SnapMemberId } from './workbenchSnapStore';

export interface SnapAssistCandidate {
  id: SnapMemberId;
  label: string;
  subtitle?: string;
}

export interface SnapDeckOverlayProps {
  stageRef: React.RefObject<HTMLDivElement | null>;
  active: boolean;
  template: SnapMultiTemplate;
  tree: SnapNode;
  members: Record<number, SnapMemberId>;
  stageSize: { width: number; height: number };
  assistCandidates: readonly SnapAssistCandidate[];
  dropPreview: { rect: SnapRect; target: SnapDropTarget } | null;
  dragCard: { x: number; y: number; label: string; tone: string; hint: string } | null;
  onCommitTree: (tree: SnapNode) => void;
  onResetRatios: () => void;
  onResizeStateChange: (resizing: boolean) => void;
  onFillAssistCell: (cell: number, memberId: SnapMemberId) => void;
  onDismissAssistCell: (cell: number) => void;
}

function paintLiveTree(
  stage: HTMLElement,
  tree: SnapNode,
  size: { width: number; height: number },
): void {
  const splitRoot = stage.parentElement;
  const stageRect = stage.getBoundingClientRect();
  const rootRect = splitRoot?.getBoundingClientRect();
  const offsetX = (rootRect ? stageRect.left - rootRect.left : stage.offsetLeft) + SNAP_PANE_GAP;
  const offsetY = (rootRect ? stageRect.top - rootRect.top : stage.offsetTop) + SNAP_PANE_GAP;
  const cells = computeSnapCells(tree, size);
  (splitRoot ?? stage).querySelectorAll<HTMLElement>('[data-snap-cell]').forEach(el => {
    const idx = Number(el.dataset.snapCell);
    const r = cells[idx];
    if (!r) return;
    el.style.left = `${offsetX + r.x}px`;
    el.style.top = `${offsetY + r.y}px`;
    el.style.width = `${r.width}px`;
    el.style.height = `${r.height}px`;
  });

  stage.querySelectorAll<HTMLElement>('[data-snap-assist-cell]').forEach(el => {
    const idx = Number(el.dataset.snapAssistCell);
    const r = cells[idx];
    if (!r) return;
    el.style.left = `${r.x}px`;
    el.style.top = `${r.y}px`;
    el.style.width = `${r.width}px`;
    el.style.height = `${r.height}px`;
  });

  const dividers = computeSnapDividers(tree, size);
  for (const d of dividers) {
    const node = stage.querySelector<HTMLElement>(`[data-snap-divider="${d.path}"]`);
    if (!node) continue;
    node.style.left = `${d.rect.x}px`;
    node.style.top = `${d.rect.y}px`;
    node.style.width = `${d.rect.width}px`;
    node.style.height = `${d.rect.height}px`;
  }
}

export const SnapDeckOverlay: React.FC<SnapDeckOverlayProps> = ({
  stageRef,
  active,
  template,
  tree,
  members,
  stageSize,
  assistCandidates,
  dropPreview,
  dragCard,
  onCommitTree,
  onResetRatios,
  onResizeStateChange,
  onFillAssistCell,
  onDismissAssistCell,
}) => {
  const { currentLanguage } = useI18n();
  const isZh = currentLanguage?.toLowerCase().startsWith('zh');

  const cells = active && stageSize.width > 0 && stageSize.height > 0
    ? computeSnapCells(tree, stageSize)
    : [];
  const dividers = active && stageSize.width > 0 && stageSize.height > 0
    ? computeSnapDividers(tree, stageSize)
    : [];
  const totalCells = active ? snapCellCount(template) : 0;

  return (
    <>
      {/* 1. Snap Assist empty cells */}
      {active && cells.length > 0 && (
        <div className="openbitfun-snap-assist-layer">
          {Array.from({ length: totalCells }, (_, cellIdx) => {
            if (members[cellIdx] || !cells[cellIdx]) return null;
            const rect = cells[cellIdx];
            return (
              <section
                key={cellIdx}
                className="openbitfun-snap-assist-card"
                data-snap-assist-cell={cellIdx}
                data-testid={`snap-assist-cell-${cellIdx}`}
                style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
                aria-label={isZh ? '选择页面填入此格' : 'Fill empty snap slot'}
              >
                <div className="openbitfun-snap-assist-card__head">
                  <div>
                    <div className="openbitfun-snap-assist-card__title">
                      {isZh ? '选择工作对象填入此格' : 'Choose a view for this slot'}
                    </div>
                    <div className="openbitfun-snap-assist-card__sub">
                      {isZh ? '点击即可填入，或从顶栏拖拽进来' : 'Click to place or drag a tab here'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="openbitfun-snap-pane-header__btn"
                    aria-label={isZh ? '收起空位' : 'Dismiss empty slot'}
                    onClick={() => onDismissAssistCell(cellIdx)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
                <div className="openbitfun-snap-assist-card__list">
                  {assistCandidates.map(candidate => (
                    <button
                      key={candidate.id}
                      type="button"
                      className="openbitfun-snap-assist-card__item"
                      data-snap-tone={getSnapMemberTone(candidate.id)}
                      onClick={() => onFillAssistCell(cellIdx, candidate.id)}
                    >
                      <span className="openbitfun-snap-pane-header__dot" aria-hidden="true" />
                      <span className="openbitfun-snap-assist-card__item-text">
                        <strong>{candidate.label}</strong>
                        {candidate.subtitle && <small>{candidate.subtitle}</small>}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* 2. 60fps direct-DOM resize dividers */}
      {active && dividers.length > 0 && (
        <div className="openbitfun-snap-divider-layer">
          {dividers.map(divider => (
            <div
              key={divider.path}
              role="separator"
              tabIndex={0}
              aria-orientation={divider.axis === 'column' ? 'vertical' : 'horizontal'}
              aria-label={isZh ? '拖动调整分栏比例，双击恢复默认' : 'Drag to resize panes, double-click to reset'}
              aria-valuenow={Math.round(divider.ratio * 100)}
              className={`openbitfun-snap-divider openbitfun-snap-divider--${divider.axis}`}
              data-snap-divider={divider.path}
              style={{
                left: divider.rect.x,
                top: divider.rect.y,
                width: divider.rect.width,
                height: divider.rect.height,
              }}
              onDoubleClick={() => onResetRatios()}
              onPointerDown={event => {
                if (event.button !== 0) return;
                const stage = stageRef.current;
                if (!stage) return;
                const stageEl: HTMLElement = stage;
                event.preventDefault();
                event.stopPropagation();

                const handle = event.currentTarget;
                handle.setPointerCapture?.(event.pointerId);
                handle.classList.add('is-active');
                document.body.classList.add('openbitfun-snap-resizing');
                onResizeStateChange(true);

                const startX = event.clientX;
                const startY = event.clientY;
                const rectNow = stageEl.getBoundingClientRect();
                const currentSize = {
                  width: Math.max(0, rectNow.width - SNAP_PANE_GAP * 2),
                  height: Math.max(0, rectNow.height - SNAP_PANE_GAP * 2),
                };
                const currentDivider = computeSnapDividers(tree, currentSize).find(d => d.path === divider.path) ?? divider;
                const extent = Math.max(
                  1,
                  (divider.axis === 'column' ? currentDivider.area.width : currentDivider.area.height) - SNAP_PANE_GAP,
                );

                let workingTree = tree;
                let frame = 0;

                const onMove = (moveEvent: PointerEvent) => {
                  const delta = divider.axis === 'column'
                    ? moveEvent.clientX - startX
                    : moveEvent.clientY - startY;
                  workingTree = resizeSnapTree(tree, currentDivider, currentDivider.ratio + delta / extent);
                  if (!frame) {
                    frame = requestAnimationFrame(() => {
                      frame = 0;
                      paintLiveTree(stageEl, workingTree, currentSize);
                    });
                  }
                };

                function finish(commit: boolean) {
                  cancelAnimationFrame(frame);
                  handle.classList.remove('is-active');
                  document.body.classList.remove('openbitfun-snap-resizing');
                  handle.removeEventListener('pointermove', onMove);
                  handle.removeEventListener('pointerup', onUp);
                  handle.removeEventListener('pointercancel', onCancel);
                  if (commit) {
                    onCommitTree(workingTree);
                  } else {
                    paintLiveTree(stageEl, tree, currentSize);
                  }
                  onResizeStateChange(false);
                }

                function onUp() {
                  finish(true);
                }

                function onCancel() {
                  finish(false);
                }

                handle.addEventListener('pointermove', onMove);
                handle.addEventListener('pointerup', onUp);
                handle.addEventListener('pointercancel', onCancel);
              }}
            />
          ))}
        </div>
      )}

      {/* 3. Magnetic drop preview ghost */}
      {dropPreview && (
        <div className="openbitfun-snap-drop-layer" aria-hidden="true">
          <div
            className="openbitfun-snap-drop-ghost"
            style={{
              left: dropPreview.rect.x,
              top: dropPreview.rect.y,
              width: dropPreview.rect.width,
              height: dropPreview.rect.height,
            }}
          >
            <span className="openbitfun-snap-drop-ghost__label">
              {formatDropTargetLabel(dropPreview.target, Boolean(isZh))}
            </span>
          </div>
        </div>
      )}

      {/* 4. Floating drag badge while dragging a snap pane header */}
      {dragCard && (
        <div
          className="openbitfun-snap-drag-badge"
          data-snap-tone={dragCard.tone}
          style={{ left: dragCard.x, top: dragCard.y }}
          aria-hidden="true"
        >
          <span className="openbitfun-snap-pane-header__dot" />
          <span className="openbitfun-snap-drag-badge__title">{dragCard.label}</span>
          <span className="openbitfun-snap-drag-badge__hint">{dragCard.hint}</span>
        </div>
      )}
    </>
  );
};
