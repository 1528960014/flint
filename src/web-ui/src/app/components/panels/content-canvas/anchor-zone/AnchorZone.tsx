/**
 * AnchorZone component.
 * Anchor container for fixed content like terminal/output.
 */

import React, { useRef, useState, useCallback, useLayoutEffect } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { AnchorPosition } from '../types';
import { LAYOUT_CONFIG, clampAnchorSize } from '../types';
import './AnchorZone.scss';
import { Icon, Tooltip, usePaneResize } from '@openbitfun/ui';

export interface AnchorZoneProps {
  /** Position */
  position: AnchorPosition;
  /** Size */
  size: number;
  /** Whether maximized */
  isMaximized?: boolean;
  /** Size change callback */
  onSizeChange: (size: number) => void;
  /** Position change callback */
  onPositionChange: (position: AnchorPosition) => void;
  /** Close callback */
  onClose: () => void;
  /** Toggle maximize callback */
  onToggleMaximize?: () => void;
  /** Children */
  children: React.ReactNode;
}

export const AnchorZone: React.FC<AnchorZoneProps> = ({
  position,
  size,
  isMaximized = false,
  onSizeChange,
  onClose,
  onToggleMaximize,
  children,
}) => {
  const { t } = useTranslation('components');
  const containerRef = useRef<HTMLDivElement>(null);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const { startResize, cancelResize } = usePaneResize();

  const isBottom = position === 'bottom';

  useLayoutEffect(() => { cancelResize(); }, [cancelResize, isCollapsed, isMaximized, position]);

  const handleResizeStart = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (!container || isCollapsed || isMaximized) return;
    startResize(event, {
      container,
      axis: isBottom ? 'y' : 'x',
      cancelValue: () => size,
      valueAt: delta => clampAnchorSize(size - delta),
      paint: next => container.style.setProperty('--canvas-anchor-size', `${next}px`),
      commit: onSizeChange,
    });
  }, [isBottom, isCollapsed, isMaximized, onSizeChange, size, startResize]);

  // Double click to reset size
  const handleDoubleClick = useCallback(() => {
    onSizeChange(LAYOUT_CONFIG.DEFAULT_ANCHOR_SIZE);
  }, [onSizeChange]);

  // Collapse/expand
  const toggleCollapse = useCallback(() => {
    setIsCollapsed(!isCollapsed);
  }, [isCollapsed]);

  // Toggle position
  if (position === 'hidden') {
    return null;
  }

  return (
    <div data-openbitfun-component="content-canvas" data-openbitfun-part="anchor" data-openbitfun-position={position}
      data-openbitfun-state={[isCollapsed && 'collapsed', isMaximized && 'maximized'].filter(Boolean).join(' ')}
      ref={containerRef}
      className={`canvas-anchor-zone canvas-anchor-zone--${position}${isCollapsed ? ' is-collapsed' : ''}${isMaximized ? ' is-maximized' : ''}`}
      style={{ '--canvas-anchor-size': `${size}px` } as React.CSSProperties}
    >
      {/* Resize handle */}
      {!isCollapsed && !isMaximized && <Tooltip content={t('canvas.dragToResize')}>
        <div
          className="canvas-anchor-zone__resizer"
          data-openbitfun-component="content-canvas"
          data-openbitfun-part="anchorResizer"
          data-pane-divider={isBottom ? 'y' : 'x'}
          onPointerDown={handleResizeStart}
          onDoubleClick={handleDoubleClick}
        />
      </Tooltip>}

      {/* Header */}
      <div className="canvas-anchor-zone__header" data-openbitfun-component="content-canvas" data-openbitfun-part="anchorHeader">
        <div className="canvas-anchor-zone__title" data-openbitfun-component="content-canvas" data-openbitfun-part="anchorTitle">
          <Icon name="terminal" size="sm" />
          <span>{t('canvas.terminal')}</span>
        </div>

        <div className="canvas-anchor-zone__actions" data-openbitfun-component="content-canvas" data-openbitfun-part="anchorActions">
          {/* Collapse/expand */}
          <Tooltip content={isCollapsed ? t('tooltip.expand') : t('tooltip.collapse')}>
            <button
              className="canvas-anchor-zone__action-btn"
              onClick={toggleCollapse}
            >
              {isCollapsed ? (
                isBottom ? <Icon name="chevron-up" size="sm" /> : <Icon name="chevron-up" size="sm" />
              ) : (
                isBottom ? <Icon name="chevron-down" size="sm" /> : <Icon name="chevron-down" size="sm" />
              )}
            </button>
          </Tooltip>

          {/* Maximize */}
          {onToggleMaximize && (
            <Tooltip content={isMaximized ? t('windowControls.restore') : t('windowControls.maximize')}>
              <button
                className="canvas-anchor-zone__action-btn"
                onClick={onToggleMaximize}
              >
                {isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
            </Tooltip>
          )}

          {/* Close */}
          <Tooltip content={t('tooltip.close')}>
            <button
              className="canvas-anchor-zone__action-btn canvas-anchor-zone__close-btn"
              onClick={onClose}
            >
              <Icon name="xmark" size="sm" />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Content */}
      {!isCollapsed && (
        <div className="canvas-anchor-zone__content" data-openbitfun-component="content-canvas" data-openbitfun-part="anchorContent">
          {children}
        </div>
      )}
    </div>
  );
};

AnchorZone.displayName = 'AnchorZone';

export default AnchorZone;
