import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePrismSuite } from './usePrismSuite';
import './PrismEffortSlider.scss';

export interface PrismEffortOption {
  value: string;
  label: string;
}

export interface PrismEffortSliderProps {
  options: readonly PrismEffortOption[];
  value: string;
  disabled?: boolean;
  ariaLabel: string;
  onSelect: (value: string) => void;
}

function resolveTierTone(
  value: string,
  index: number,
  total: number,
): 'auto' | 'low' | 'mid' | 'high' | 'max' {
  if (value === 'auto') return 'auto';
  const normalized = value.toLowerCase();
  if (normalized.includes('off') || normalized.includes('min') || normalized.includes('low')) {
    return 'low';
  }
  if (normalized.includes('xhigh') || normalized.includes('max') || normalized.includes('ultra')) {
    return 'max';
  }
  if (normalized.includes('high')) return 'high';
  if (normalized.includes('med')) return 'mid';
  if (total <= 1) return 'high';
  const ratio = index / (total - 1);
  if (ratio <= 0.25) return 'low';
  if (ratio <= 0.55) return 'mid';
  if (ratio <= 0.85) return 'high';
  return 'max';
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface IndicatorGeometry {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Compact Segmented Pill for Reasoning Effort.
 * Inspired by Orca's clean `ToggleGroup variant="segmented"` control:
 * single-layer recessed pill rail, crisp sliding active pill indicator,
 * zero redundant slider/button stacking, and native light/dark optical calibration.
 */
export const PrismEffortSlider: React.FC<PrismEffortSliderProps> = ({
  options,
  value,
  disabled = false,
  ariaLabel,
  onSelect,
}) => {
  const { appearanceId, prefs } = usePrismSuite();
  const railRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [indicator, setIndicator] = useState<IndicatorGeometry | null>(null);
  const [indicatorReady, setIndicatorReady] = useState(false);

  const activeIndex = Math.max(0, options.findIndex(opt => opt.value === value));
  const activeOption = options[activeIndex] ?? options[0];
  const isAutoCrystal = activeOption?.value === 'auto';
  const tierTone = resolveTierTone(activeOption?.value ?? value, activeIndex, options.length);
  const resolvedSpectrum = prefs.accentTone !== 'follow'
    ? prefs.accentTone
    : (appearanceId === 'flint-prism-warm' || appearanceId === 'flint-prism-alabaster'
      ? 'warm'
      : 'default');

  const measureIndicator = useCallback(() => {
    const rail = railRef.current;
    const activeButton = buttonRefs.current[activeIndex];
    if (!rail || !activeButton) {
      setIndicator(null);
      return;
    }
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = activeButton;
    if (offsetWidth <= 0 || offsetHeight <= 0) {
      return;
    }
    setIndicator(prev => {
      if (
        prev
        && prev.left === offsetLeft
        && prev.top === offsetTop
        && prev.width === offsetWidth
        && prev.height === offsetHeight
      ) {
        return prev;
      }
      return {
        left: offsetLeft,
        top: offsetTop,
        width: offsetWidth,
        height: offsetHeight,
      };
    });
  }, [activeIndex]);

  useIsomorphicLayoutEffect(() => {
    measureIndicator();
    if (!indicatorReady) {
      const raf = window.requestAnimationFrame(() => setIndicatorReady(true));
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [measureIndicator, options, indicatorReady]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => measureIndicator());
    observer.observe(rail);
    return () => observer.disconnect();
  }, [measureIndicator]);

  if (options.length === 0) return null;

  const isCompactDensity = options.length >= 5;
  const shouldWrap = options.length > 5;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || options.length < 2) return;
    let nextIdx = activeIndex;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (activeIndex + 1) % options.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (activeIndex - 1 + options.length) % options.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = options.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const chosen = options[nextIdx];
    buttonRefs.current[nextIdx]?.focus({ preventScroll: true });
    if (chosen && chosen.value !== value) {
      onSelect(chosen.value);
    }
  };

  return (
    <div
      ref={railRef}
      className={`prism-effort-pill${isCompactDensity ? ' is-compact' : ''}${shouldWrap ? ' is-wrapped' : ''}${isAutoCrystal ? ' is-crystal' : ''}${disabled ? ' is-disabled' : ''}`}
      data-testid="prism-effort-slider"
      data-crystal={isAutoCrystal ? 'true' : 'false'}
      data-tier-tone={tierTone}
      data-spectrum={resolvedSpectrum}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      onKeyDown={handleKeyDown}
    >
      {indicator && (
        <span
          className={`prism-effort-pill__indicator${indicatorReady ? ' is-animated' : ''}`}
          aria-hidden="true"
          style={{
            transform: `translate3d(${indicator.left}px, ${indicator.top}px, 0)`,
            width: `${indicator.width}px`,
            height: `${indicator.height}px`,
          }}
        />
      )}
      {options.map((opt, idx) => {
        const selected = idx === activeIndex;
        const optTone = resolveTierTone(opt.value, idx, options.length);
        return (
          <button
            key={opt.value}
            ref={el => {
              buttonRefs.current[idx] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-pressed={selected}
            tabIndex={disabled ? -1 : selected ? 0 : -1}
            disabled={disabled}
            data-openbitfun-value={opt.value}
            data-tier-tone={optTone}
            data-testid="prism-effort-stop"
            className={`prism-effort-pill__item${selected ? ' is-selected' : ''}${opt.value === 'auto' ? ' is-auto' : ''}`}
            onClick={event => {
              event.stopPropagation();
              if (!disabled && opt.value !== value) {
                onSelect(opt.value);
              }
            }}
          >
            <span className="prism-effort-pill__label">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
};
