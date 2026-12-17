/**
 * SnapLayoutPicker — Win11 / OMP Studio style 6-template layout popover.
 *
 * Triggered by hovering a pane's snap/maximize button (280ms delay) or clicking
 * the topbar layout button. Declares `data-openbitfun-native-webview-occlusion`
 * so embedded native browsers yield to their cached preview beneath the popover.
 */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createOverlayPortal } from '@openbitfun/ui';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useI18n } from '@/infrastructure/i18n';
import {
  computeSnapCells,
  createSnapTree,
  SNAP_TEMPLATE_META,
  type SnapMultiTemplate,
} from './snapTree';
import './SnapLayoutPicker.scss';

export interface SnapLayoutPickerProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  targetLabel?: string;
  currentTemplate?: SnapMultiTemplate | null;
  currentCell?: number | null;
  onSelect: (template: SnapMultiTemplate, cell: number) => void;
  onClose: () => void;
  onPopoverEnter?: () => void;
  onPopoverLeave?: () => void;
}

const POPOVER_WIDTH = 336;
const POPOVER_HEIGHT_ESTIMATE = 216;
const TEMPLATE_BOX = { width: 96, height: 60 } as const;

export const SnapLayoutPicker: React.FC<SnapLayoutPickerProps> = ({
  open,
  anchorEl,
  targetLabel,
  currentTemplate,
  currentCell,
  onSelect,
  onClose,
  onPopoverEnter,
  onPopoverLeave,
}) => {
  const { currentLanguage } = useI18n();
  const isZh = currentLanguage?.toLowerCase().startsWith('zh');
  const popoverRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchorEl) {
      setCoords(null);
      return;
    }
    const updatePosition = () => {
      const rect = anchorEl.getBoundingClientRect();
      const left = Math.max(
        10,
        Math.min(window.innerWidth - POPOVER_WIDTH - 10, rect.right - POPOVER_WIDTH),
      );
      const belowTop = rect.bottom + 6;
      const top =
        belowTop + POPOVER_HEIGHT_ESTIMATE > window.innerHeight - 10
          ? Math.max(10, rect.top - POPOVER_HEIGHT_ESTIMATE - 6)
          : belowTop;
      setCoords({ left, top });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => window.removeEventListener('resize', updatePosition);
  }, [open, anchorEl]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || anchorEl?.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, anchorEl, onClose]);

  if (!open || !coords || typeof document === 'undefined') return null;

  return createOverlayPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={isZh ? '选择布局和位置' : 'Choose layout and position'}
      className="openbitfun-snap-picker"
      data-openbitfun-component="snap-layout-picker"
      data-openbitfun-part="root"
      data-testid="workbench-snap-picker"
      data-openbitfun-native-webview-occlusion="true"
      style={{ left: coords.left, top: coords.top, width: POPOVER_WIDTH }}
      onMouseEnter={onPopoverEnter}
      onMouseLeave={onPopoverLeave}
      onPointerDown={e => e.stopPropagation()}
    >
      <div className="openbitfun-snap-picker__header" data-openbitfun-component="snap-layout-picker" data-openbitfun-part="header">
        <span className="openbitfun-snap-picker__title">
          {isZh ? '选择布局和位置' : 'Choose layout & slot'}
        </span>
        {targetLabel && (
          <span className="openbitfun-snap-picker__target" title={targetLabel}>
            {targetLabel}
          </span>
        )}
      </div>
      <div className="openbitfun-snap-picker__grid" data-openbitfun-component="snap-layout-picker" data-openbitfun-part="grid" role="menu">
        {SNAP_TEMPLATE_META.map(meta => {
          const cells = computeSnapCells(createSnapTree(meta.id), TEMPLATE_BOX, 4);
          const name = isZh ? meta.labelZh : meta.labelEn;
          return (
            <div key={meta.id} className="openbitfun-snap-picker__card" data-openbitfun-component="snap-layout-picker" data-openbitfun-part="card" role="group" aria-label={name}>
              <div className="openbitfun-snap-picker__cells">
                {cells.map((cellRect, cellIdx) => {
                  const isCurrent = currentTemplate === meta.id && currentCell === cellIdx;
                  return (
                    <button
                      key={cellIdx}
                      type="button"
                      role="menuitem"
                      className={`openbitfun-snap-picker__cell${isCurrent ? ' is-current' : ''}`}
                      data-testid={`snap-picker-${meta.id}-${cellIdx}`}
                      aria-label={`${name} · ${isZh ? `位置 ${cellIdx + 1}` : `Slot ${cellIdx + 1}`}`}
                      style={{
                        left: cellRect.x,
                        top: cellRect.y,
                        width: cellRect.width,
                        height: cellRect.height,
                      }}
                      onClick={() => {
                        onClose();
                        onSelect(meta.id, cellIdx);
                      }}
                    />
                  );
                })}
              </div>
              <span className="openbitfun-snap-picker__name">{name}</span>
            </div>
          );
        })}
      </div>
    </div>,
    getAppearanceOverlayHost(),
  );
};
