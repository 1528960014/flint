/**
 * SplitHandle component.
 * Divider for adjusting split ratio.
 */

import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { LAYOUT_CONFIG, clampSplitRatio } from '../types';
import './SplitHandle.scss';
import { Tooltip, usePaneResize } from '@openbitfun/ui';

export interface SplitHandleProps {
  /** Split direction */
  direction: 'horizontal' | 'vertical';
  /** Current ratio */
  ratio: number;
  /** Ratio change callback */
  onRatioChange: (ratio: number) => void;
  /** Container ref */
  containerRef: React.RefObject<HTMLElement | null>;
}

export const SplitHandle: React.FC<SplitHandleProps> = ({
  direction,
  ratio,
  onRatioChange,
  containerRef,
}) => {
  const { t } = useTranslation('components');
  const { startResize } = usePaneResize();
  const horizontal = direction === 'horizontal';
  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (!container) return;
    const extent = horizontal ? container.clientWidth : container.clientHeight;
    if (extent <= 0) return;
    const handle = event.currentTarget;
    const property = horizontal ? '--editor-column-size' : '--editor-row-size';
    startResize(event, {
      container,
      axis: horizontal ? 'x' : 'y',
      cancelValue: () => ratio,
      valueAt: delta => clampSplitRatio(ratio + delta / extent),
      paint: next => {
        container.style.setProperty(property, `${next * 100}%`);
        handle.setAttribute('aria-valuenow', String(Math.round(next * 100)));
      },
      commit: onRatioChange,
    });
  }, [containerRef, horizontal, onRatioChange, ratio, startResize]);

  // Double-click to reset
  const handleDoubleClick = useCallback(() => {
    onRatioChange(LAYOUT_CONFIG.DEFAULT_SPLIT_RATIO);
  }, [onRatioChange]);

  // Handle keyboard adjustments
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.currentTarget.hasAttribute('data-resize-active')) return;
    const step = e.shiftKey ? 0.1 : 0.02;
    if (direction === 'horizontal') {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        onRatioChange(clampSplitRatio(ratio - step));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        onRatioChange(clampSplitRatio(ratio + step));
      }
    } else {
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        onRatioChange(clampSplitRatio(ratio - step));
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        onRatioChange(clampSplitRatio(ratio + step));
      }
    }
  }, [direction, ratio, onRatioChange]);

  return (
    <Tooltip content={t('canvas.dragToResize')}>
      <div data-openbitfun-component="content-canvas" data-openbitfun-part="splitHandle" data-openbitfun-direction={direction}
        className={`canvas-split-handle canvas-split-handle--${direction}`}
        data-pane-divider={horizontal ? 'x' : 'y'}
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        tabIndex={0}
        role="separator"
        aria-orientation={horizontal ? 'vertical' : 'horizontal'}
        aria-valuenow={Math.round(ratio * 100)}
        aria-valuemin={LAYOUT_CONFIG.MIN_SPLIT_RATIO * 100}
        aria-valuemax={LAYOUT_CONFIG.MAX_SPLIT_RATIO * 100}
      />
    </Tooltip>
  );
};

SplitHandle.displayName = 'SplitHandle';

export default SplitHandle;
