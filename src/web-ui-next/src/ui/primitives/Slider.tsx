import { Slider as Base } from '@base-ui/react/slider';
import { useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';
import { useMarkSpring } from '../feedback/useMarkSpring';
import { partClass } from './styles';

export type SliderProps = Omit<ComponentPropsWithRef<typeof Base.Root<number>>, 'children' | 'onValueChange' | 'onValueCommitted'> & {
  ariaLabel?: string;
  onValueChange?: (value: number) => void;
  onValueCommitted?: (value: number) => void;
};
function ThumbFace({ dragging, disabled }: Pick<Base.Thumb.State, 'dragging' | 'disabled'>) {
  const ref = useMarkSpring(dragging && !disabled ? 1 : 0, 'bouncy', disabled);
  return <span data-slot="slider-face" aria-hidden ref={ref}
    className="pointer-events-none absolute inset-0 rounded-full border border-control-mark bg-surface-elevated shadow-control group-hover/slider:border-accent"
    style={{ transform: 'scale(calc(1 + .12 * var(--flint-mark, 0)))' }} />;
}

export function Slider({ ariaLabel, 'aria-label': label, 'aria-labelledby': labelledBy, 'aria-valuetext': valueText, 'aria-describedby': describedBy, 'aria-invalid': invalid,
  min = 0, max = 100, step = 1, largeStep = 10, orientation = 'horizontal',
  className, onValueChange, onValueCommitted, ...props }: SliderProps) {
  // Base forwards describedby/valuetext to the native range, but not invalid.
  // Preserve any surrounding Base Field validation when no override is given.
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = input.current;
    if (invalid == null || !el) return;
    const previous = el.getAttribute('aria-invalid');
    el.setAttribute('aria-invalid', String(invalid));
    return () => {
      if (el.getAttribute('aria-invalid') !== String(invalid)) return;
      if (previous === null) el.removeAttribute('aria-invalid'); else el.setAttribute('aria-invalid', previous);
    };
  }, [invalid]);
  return <Base.Root<number> data-slot="slider" min={min} max={max} step={step} largeStep={largeStep}
    orientation={orientation} className={partClass('group/slider w-full min-w-0 data-[orientation=vertical]:h-32 data-[orientation=vertical]:w-8 data-[disabled]:pointer-events-none data-[disabled]:opacity-45', className)}
    onValueChange={value => onValueChange?.(value)} onValueCommitted={value => onValueCommitted?.(value)} {...props}>
    <Base.Control data-slot="slider-control" className="relative flex h-8 w-full touch-none items-center select-none data-[orientation=vertical]:h-full data-[orientation=vertical]:w-8 data-[orientation=vertical]:justify-center">
      <Base.Track data-slot="slider-track" className="relative h-1.5 w-full overflow-hidden rounded-full border-[length:var(--flint-hairline)] border-control-edge bg-surface data-[orientation=vertical]:h-full data-[orientation=vertical]:w-1.5">
        <Base.Indicator data-slot="slider-indicator" className="rounded-full bg-accent" />
      </Base.Track>
      <Base.Thumb data-slot="slider-thumb" aria-label={label ?? ariaLabel} aria-labelledby={labelledBy} aria-valuetext={valueText}
        inputRef={input} aria-describedby={describedBy} className="flint-focus-within size-4 rounded-full"
        render={(attributes, state) => <div {...attributes}>
          <ThumbFace dragging={state.dragging} disabled={state.disabled} />{attributes.children}
        </div>} />
    </Base.Control>
  </Base.Root>;
}
