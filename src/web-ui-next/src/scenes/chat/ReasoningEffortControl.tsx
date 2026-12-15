import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { ChevronDown } from 'lucide-react';
import {
  effortPaintForStops,
  useEffortVisuals,
  type EffortStop,
} from '@/domains/appearance/effortVisuals';
import { Popover, PopoverContent, PopoverTrigger, cn } from '@/ui';
import { useComposerEffort } from './composerEffortContext';
import { ComposerSelect } from './ComposerSelect';

export interface ReasoningEffortControlProps {
  label?: string;
  shortLabel?: string;
  value: string;
  options: readonly EffortStop[];
  disabled?: boolean;
  onChange: (value: string) => void;
}

const RING_CIRCUMFERENCE = 2 * Math.PI * 5.25;

function EffortRingGlyph({ position }: { position: number }) {
  const fill = Math.max(0.18, Math.min(1, position));
  return (
    <svg aria-hidden="true" viewBox="0 0 14 14" data-effort-ring="" className="flint-effort-ring">
      <circle cx="7" cy="7" r="5.25" className="flint-effort-ring__track" />
      <circle
        cx="7"
        cy="7"
        r="5.25"
        className="flint-effort-ring__arc"
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={RING_CIRCUMFERENCE * (1 - fill)}
      />
    </svg>
  );
}

export const ReasoningEffortControl = memo(function ReasoningEffortControl({
  label = '思考强度',
  shortLabel = '思考',
  value,
  options,
  disabled = false,
  onChange,
}: ReasoningEffortControlProps) {
  const [fluidVisuals] = useEffortVisuals();
  const feedback = useComposerEffort();
  const owner = useRef(Symbol('effort-control'));
  const [open, setOpen] = useState(false);

  const selectedIndex = Math.max(0, options.findIndex(opt => opt.value === value));
  const activeOption = options[selectedIndex] ?? options[0];
  const canAdjust = !disabled && options.length > 1;
  const selectedPaint = canAdjust && options.length > 1
    ? effortPaintForStops(options, selectedIndex)
    : null;

  useEffect(() => {
    const id = owner.current;
    feedback?.select(id, fluidVisuals ? selectedPaint : null);
    return () => {
      feedback?.select(id, null);
    };
  }, [feedback, fluidVisuals, selectedPaint]);

  if (!fluidVisuals || options.length <= 1) {
    return (
      <ComposerSelect
        label={label}
        shortLabel={shortLabel}
        value={value}
        options={options}
        disabled={disabled}
        onChange={onChange}
      />
    );
  }

  return (
    <Popover open={open && !disabled} onOpenChange={next => setOpen(next && !disabled)}>
      <PopoverTrigger
        disabled={disabled}
        aria-label={label}
        title={label}
        data-testid="reasoning-effort-trigger"
        data-effort-band={selectedPaint?.band}
        className={cn(
          'flint-focus inline-flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-lg bg-hover-wash px-2 text-xs text-text transition-colors hover:bg-hover disabled:pointer-events-none disabled:opacity-50',
        )}
      >
        <EffortRingGlyph position={selectedPaint?.position ?? 0} />
        <span className="shrink-0 text-meta text-text-muted">{shortLabel}</span>
        <span className="max-w-20 truncate font-medium text-text">{activeOption?.label ?? '默认'}</span>
        <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-text-muted" />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-auto p-3">
        {open ? (
          <FluidEffortSlider
            title={label}
            options={options}
            value={value}
            disabled={disabled}
            fluidVisuals={fluidVisuals}
            onSelect={next => {
              onChange(next);
              setOpen(false);
            }}
          />
        ) : null}
      </PopoverContent>
    </Popover>
  );
});

function FluidEffortSlider({
  title,
  options,
  value,
  disabled,
  fluidVisuals,
  onSelect,
}: {
  title: string;
  options: readonly EffortStop[];
  value: string;
  disabled?: boolean;
  fluidVisuals: boolean;
  onSelect: (value: string) => void;
}) {
  const titleId = useId();
  const feedback = useComposerEffort();
  const owner = useRef(Symbol('effort-slider'));
  const surface = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  const position = useRef(0);
  const pointer = useRef<number | null>(null);
  const geometry = useRef({ left: 0, width: 1, rtl: false });
  const [preview, setPreview] = useState<string | null>(null);

  const index = Math.max(0, options.findIndex(o => o.value === (preview ?? value)));
  const last = Math.max(0, options.length - 1);
  const paint = effortPaintForStops(options, index);
  const activeLabel = options[index]?.label ?? '';
  const optionKeys = options.map(o => o.value).join('\u0000');

  const clearPreview = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    surface.current?.style.removeProperty('--effort-position');
    surface.current?.removeAttribute('data-dragging');
    feedback?.preview(owner.current, null);
  }, [feedback]);

  useLayoutEffect(() => {
    setPreview(null);
    const node = rail.current;
    return () => {
      clearPreview();
      const id = pointer.current;
      pointer.current = null;
      if (id !== null && node?.hasPointerCapture?.(id)) node.releasePointerCapture(id);
    };
  }, [clearPreview, disabled, optionKeys, value]);

  const cancel = () => {
    clearPreview();
    const id = pointer.current;
    pointer.current = null;
    if (id !== null && rail.current?.hasPointerCapture?.(id)) rail.current.releasePointerCapture(id);
    setPreview(null);
  };

  const choose = (next: number) => {
    cancel();
    const target = options[next];
    if (!disabled && target) {
      feedback?.settle();
      onSelect(target.value);
    }
  };

  const stopAt = (event: PointerEvent<HTMLDivElement>) => {
    const { left, width, rtl } = geometry.current;
    const x = rtl ? left + width - event.clientX : event.clientX - left;
    return Math.max(0, Math.min(last, (x / Math.max(1, width)) * options.length - 0.5));
  };

  const drag = (event: PointerEvent<HTMLDivElement>) => {
    position.current = stopAt(event);
    feedback?.preview(owner.current, effortPaintForStops(options, position.current), true);
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const x = position.current;
      const fraction = last > 0 ? x / last : 0;
      surface.current?.setAttribute('data-dragging', '');
      surface.current?.style.setProperty('--effort-position', `${fraction * 100}%`);
      setPreview(options[Math.round(x)]?.value ?? null);
    });
  };

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      cancel();
      return;
    }
    if (disabled || event.altKey || event.ctrlKey || event.metaKey || pointer.current !== null) return;
    let next = index;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      case 'ArrowLeft':
      case 'ArrowDown': next = index - 1; break;
      case 'ArrowRight':
      case 'ArrowUp': next = index + 1; break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) choose(index);
        return;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    next = Math.max(0, Math.min(last, next));
    if (next !== index) choose(next);
  };

  return (
    <div
      ref={surface}
      className="flint-effort-slider"
      data-testid="reasoning-effort-slider"
      data-effort-fluid={fluidVisuals ? 'true' : 'false'}
      data-effort-band={paint.band}
      style={{ '--effort-count': options.length, '--effort-fill': `${paint.position * 100}%` } as CSSProperties}
    >
      <div className="flex items-center justify-between gap-3 px-0.5 text-xs">
        <span id={titleId} className="font-medium text-text">{title}</span>
        <span className="font-mono text-meta font-medium text-accent">{activeLabel}</span>
      </div>
      <div
        ref={rail}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-labelledby={titleId}
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={index}
        aria-valuetext={activeLabel}
        aria-disabled={disabled || undefined}
        className="flint-focus flint-effort-slider__rail rounded-full"
        onKeyDown={keyDown}
        onBlur={cancel}
        onPointerDown={event => {
          if (disabled || pointer.current !== null || event.button !== 0 || event.isPrimary === false) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          const { left, width } = event.currentTarget.getBoundingClientRect();
          geometry.current = { left, width, rtl: getComputedStyle(event.currentTarget).direction === 'rtl' };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          pointer.current = event.pointerId;
          drag(event);
        }}
        onPointerMove={event => {
          if (!disabled && pointer.current === event.pointerId) drag(event);
        }}
        onPointerUp={event => {
          if (pointer.current === event.pointerId) choose(Math.round(stopAt(event)));
        }}
        onPointerCancel={event => {
          if (pointer.current === event.pointerId) cancel();
        }}
        onLostPointerCapture={event => {
          if (pointer.current === event.pointerId) cancel();
        }}
      >
        <span className="flint-effort-slider__track" aria-hidden="true">
          <span className="flint-effort-slider__fill" />
        </span>
        {options.map((opt, i) => (
          <span
            key={opt.value}
            className="flint-effort-slider__tick"
            aria-hidden="true"
            data-filled={i <= index}
            data-current={i === index || undefined}
          />
        ))}
        <span className="flint-effort-slider__handle-lane" aria-hidden="true">
          <span className="flint-effort-slider__handle" />
        </span>
      </div>
      <div className="flint-effort-slider__labels">
        {options.map((opt, i) => (
          <button
            key={opt.value}
            type="button"
            tabIndex={-1}
            disabled={disabled}
            aria-pressed={i === index}
            data-effort-stop={opt.value}
            onClick={() => {
              rail.current?.focus({ preventScroll: true });
              choose(i);
            }}
            className={cn(
              'truncate rounded-md px-1 py-0.5 text-center text-meta transition-colors',
              i === index ? 'font-semibold text-text' : 'text-text-muted hover:text-text',
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}
