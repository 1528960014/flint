import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { OverflowText } from '@openbitfun/ui';
import './ReasoningEffortSlider.scss';

interface Props {
  options: readonly { value: string; label: string }[];
  value: string;
  valueLabel: string;
  title: string;
  disabled?: boolean;
  crystal?: boolean;
  /** A collapsing settings row lets the user explore before Enter applies. */
  confirmHint?: string;
  sliderRef?: RefObject<HTMLDivElement>;
  onSelect: (value: string) => void;
}

export function ReasoningEffortSlider({
  options, value, valueLabel, title, disabled, crystal, confirmHint, sliderRef, onSelect,
}: Props) {
  const titleId = useId();
  const hintId = useId();
  const ownRef = useRef<HTMLDivElement>(null);
  const rail = sliderRef ?? ownRef;
  const pointer = useRef<number | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const index = options.findIndex(option => option.value === (preview ?? value));
  const last = options.length - 1;
  const label = options[index]?.label ?? valueLabel;
  const optionKeys = JSON.stringify(options.map(option => option.value));

  // A retained exit, new target catalog or externally changed selection must
  // not turn the tail of an old gesture into a write against the new state.
  useLayoutEffect(() => {
    setPreview(null);
    const node = rail.current;
    return () => {
      const id = pointer.current;
      pointer.current = null;
      if (id !== null && node?.hasPointerCapture?.(id)) node.releasePointerCapture(id);
    };
  }, [disabled, optionKeys, rail, value]);

  function cancel() {
    const id = pointer.current;
    pointer.current = null;
    if (id !== null && rail.current?.hasPointerCapture?.(id)) rail.current.releasePointerCapture(id);
    setPreview(null);
  }

  function choose(next: number) {
    cancel();
    if (!disabled && options[next]) onSelect(options[next].value);
  }

  function stopAt(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = getComputedStyle(event.currentTarget).direction === 'rtl'
      ? rect.right - event.clientX : event.clientX - rect.left;
    // Stops sit in the centers of equal-width label cells.
    return Math.max(0, Math.min(last, Math.floor(x / rect.width * options.length)));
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
    if (confirmHint) setPreview(options[next].value);
    else if (index !== next) choose(next);
  }

  if (!options.length) return null;
  return (
    <div
      className="openbitfun-effort-slider"
      data-testid={crystal ? 'prism-effort-slider' : 'reasoning-effort-slider'}
      data-crystal={crystal ? String(options[index]?.value === 'auto') : undefined}
      data-disabled={disabled || undefined}
      style={{ '--effort-count': options.length, '--effort-fill': `${last > 0 && index >= 0 ? index / last * 100 : 0}%` } as CSSProperties}
    >
      <div className="openbitfun-effort-slider__header" data-openbitfun-component="reasoning-preset-selector" data-openbitfun-part="header">
        <span id={titleId}>{title}</span>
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
          event.currentTarget.setPointerCapture(event.pointerId);
          pointer.current = event.pointerId;
          setPreview(options[stopAt(event)].value);
        }}
        onPointerMove={event => {
          if (!disabled && pointer.current === event.pointerId) setPreview(options[stopAt(event)].value);
        }}
        onPointerUp={event => {
          if (pointer.current === event.pointerId) choose(stopAt(event));
        }}
        onPointerCancel={event => { if (pointer.current === event.pointerId) cancel(); }}
        onLostPointerCapture={event => { if (pointer.current === event.pointerId) cancel(); }}
      >
        <span className="openbitfun-effort-slider__track" aria-hidden="true">
          <span className="openbitfun-effort-slider__fill" />
        </span>
        {options.map((option, i) => (
          <span key={option.value} className="openbitfun-effort-slider__tick" aria-hidden="true" data-filled={i <= index} />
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
