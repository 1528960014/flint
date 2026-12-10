import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { useStore } from 'zustand';
import { OverflowText } from '@openbitfun/ui';
import { effortVisualsStore } from '@/infrastructure/appearance/preferences/effortVisualsStore';
import { reasoningEffortPaint, type EffortStop } from './reasoningPresetPresentation';
import { useComposerEffort } from './composer/ComposerEffortSurface';
import './ReasoningEffortSlider.scss';

interface Props {
  options: readonly (EffortStop & { label: string })[];
  value: string;
  valueLabel: string;
  title: string;
  disabled?: boolean;
  crystal?: boolean;
  /** A collapsing settings row lets the user explore before Enter applies. */
  confirmHint?: string;
  sourceLabel?: string;
  sliderRef?: RefObject<HTMLDivElement>;
  onSelect: (value: string) => void;
}

export function ReasoningEffortSlider({
  options, value, valueLabel, title, disabled, crystal, confirmHint, sourceLabel, sliderRef, onSelect,
}: Props) {
  const titleId = useId();
  const hintId = useId();
  const fluidVisuals = useStore(effortVisualsStore, state => state.enabled);
  const ownRef = useRef<HTMLDivElement>(null);
  const rail = sliderRef ?? ownRef;
  const feedback = useComposerEffort();
  const owner = useRef(Symbol());
  const surface = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  const position = useRef(0);
  const pointer = useRef<number | null>(null);
  const geometry = useRef({ left: 0, width: 1, rtl: false });
  const [preview, setPreview] = useState<string | null>(null);
  const index = options.findIndex(option => option.value === (preview ?? value));
  const last = options.length - 1;
  const paint = reasoningEffortPaint(options, index);
  const label = options[index]?.label ?? valueLabel;
  const optionKeys = JSON.stringify(options.map(option => option.value));

  function clearPreview() {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    surface.current?.style.removeProperty('--effort-position');

    surface.current?.removeAttribute('data-dragging');
    feedback?.preview(owner.current, null);
  }

  // A retained exit, new target catalog or externally changed selection must
  // not turn the tail of an old gesture into a write against the new state.
  useLayoutEffect(() => {
    setPreview(null);
    const node = rail.current;
    return () => {
      clearPreview();
      const id = pointer.current;
      pointer.current = null;
      if (id !== null && node?.hasPointerCapture?.(id)) node.releasePointerCapture(id);
    };
  }, [disabled, optionKeys, rail, value, feedback]);

  function cancel() {
    clearPreview();
    const id = pointer.current;
    pointer.current = null;
    if (id !== null && rail.current?.hasPointerCapture?.(id)) rail.current.releasePointerCapture(id);
    setPreview(null);
  }

  function choose(next: number) {
    cancel();
    if (!disabled && options[next]) {
      // Alternate names so a second release can restart an unfinished sweep.
      const node = surface.current;
      if (node && fluidVisuals) node.dataset.sweep = node.dataset.sweep === 'a' ? 'b' : 'a';
      feedback?.settle();
      onSelect(options[next].value);
    }
  }

  function stopAt(event: PointerEvent<HTMLDivElement>) {
    const { left, width, rtl } = geometry.current;
    const x = rtl ? left + width - event.clientX : event.clientX - left;
    // Stops sit in the centers of equal-width label cells.
    return Math.max(0, Math.min(last, x / Math.max(1, width) * options.length - 0.5));
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    position.current = stopAt(event);
    feedback?.preview(owner.current, reasoningEffortPaint(options, position.current), true);
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const x = position.current;
      const fraction = last > 0 ? x / last : 0;
      surface.current?.setAttribute('data-dragging', '');
      surface.current?.style.setProperty('--effort-position', `${fraction * 100}%`);

      setPreview(options[Math.round(x)].value);
    });
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      cancel();
      return; // The owning popover/expanded row handles dismissal and focus.
    }
    if (disabled || event.altKey || event.ctrlKey || event.metaKey || pointer.current !== null) return;
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      case 'ArrowLeft': next = index + (rtl ? 1 : -1); break;
      case 'ArrowRight': next = index + (rtl ? -1 : 1); break;
      case 'ArrowUp': next = index + 1; break;
      case 'ArrowDown': next = index - 1; break;
      case 'Enter': case ' ':
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) choose(index);
        return;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    next = Math.max(0, Math.min(last, next));
    if (confirmHint) {
      setPreview(options[next].value);
      feedback?.preview(owner.current, reasoningEffortPaint(options, next));
    }
    else if (index !== next) choose(next);
  }

  if (!options.length) return null;
  return (
    <div
      ref={surface}
      className="openbitfun-effort-slider"
      data-testid={crystal ? 'prism-effort-slider' : 'reasoning-effort-slider'}
      data-crystal={crystal ? String(options[index]?.value === 'auto') : undefined}
      data-effort-fluid={fluidVisuals ? 'true' : 'false'}
      data-disabled={disabled || undefined}
      data-effort-band={paint.band}
      style={{ '--effort-count': options.length, '--effort-fill': `${paint.position * 100}%` } as CSSProperties}
    >
      <div className="openbitfun-effort-slider__header" data-openbitfun-component="reasoning-preset-selector" data-openbitfun-part="header">
        <span id={titleId}>{title}</span>
        {sourceLabel && <small className="openbitfun-effort-slider__source">{sourceLabel}</small>}
        <OverflowText className="openbitfun-effort-slider__value">{label}</OverflowText>
      </div>
      <div
        className="openbitfun-effort-slider__rail"
        ref={rail}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-labelledby={titleId}
        aria-describedby={confirmHint ? hintId : undefined}
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={Math.max(0, index)}
        aria-valuetext={label}
        aria-disabled={disabled || undefined}
        onKeyDown={keyDown}
        onBlur={cancel}
        onPointerDown={event => {
          if (disabled || pointer.current !== null || event.button !== 0 || event.isPrimary === false) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          const { left, width } = event.currentTarget.getBoundingClientRect();
          geometry.current = { left, width, rtl: getComputedStyle(event.currentTarget).direction === 'rtl' };
          event.currentTarget.setPointerCapture(event.pointerId);
          pointer.current = event.pointerId;
          drag(event);
        }}
        onPointerMove={event => {
          if (!disabled && pointer.current === event.pointerId) drag(event);
        }}
        onPointerUp={event => {
          if (pointer.current === event.pointerId) choose(Math.round(stopAt(event)));
        }}
        onPointerCancel={event => { if (pointer.current === event.pointerId) cancel(); }}
        onLostPointerCapture={event => { if (pointer.current === event.pointerId) cancel(); }}
      >
        <span className="openbitfun-effort-slider__track" aria-hidden="true">
          {index >= 0 && <span className="openbitfun-effort-slider__fill" />}
        </span>
        {options.map((option, i) => (
          <span key={option.value} className="openbitfun-effort-slider__tick" aria-hidden="true" data-filled={i <= index} data-current={i === index || undefined} />
        ))}
        {index >= 0 && <span className="openbitfun-effort-slider__handle-lane" aria-hidden="true"><span className="openbitfun-effort-slider__handle" /></span>}
      </div>
      <div className="openbitfun-effort-slider__labels" data-openbitfun-component="reasoning-preset-selector" data-openbitfun-part="options">
        {options.map((option, i) => {
          const props = {
            type: 'button' as const,
            tabIndex: -1,
            disabled,
            'aria-pressed': i === index,
            'data-overflow-trigger': true,
            'data-openbitfun-state': i === index ? 'selected' : undefined,
            'data-openbitfun-value': option.value,
            'data-testid': crystal ? 'prism-effort-stop' : undefined,
            onClick: () => {
              rail.current?.focus({ preventScroll: true });
              choose(i);
            },
            children: <OverflowText>{option.label}</OverflowText>,
          };
          return option.value === 'auto'
            ? <button key={option.value} {...props} data-openbitfun-component="reasoning-preset-selector" data-openbitfun-part="auto" />
            : <button key={option.value} {...props} data-openbitfun-component="reasoning-preset-selector" data-openbitfun-part="option" data-preset-id={option.value.slice('preset:'.length)} />;
        })}
      </div>
      {confirmHint && <span className="openbitfun-effort-slider__hint" id={hintId}>{confirmHint}</span>}
    </div>
  );
}
