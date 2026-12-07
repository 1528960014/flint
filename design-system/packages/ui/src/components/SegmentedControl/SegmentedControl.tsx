import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { classNames } from "../../internal/classNames";
import { OverflowText } from "../../primitives/OverflowText";
import styles from "./SegmentedControl.module.css";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export interface SegmentedControlOption {
  disabled?: boolean;
  icon?: ReactNode;
  label: ReactNode;
  value: string;
}

export interface SegmentedControlProps
  extends Omit<
    HTMLAttributes<HTMLDivElement>,
    "children" | "defaultValue" | "onChange"
  > {
  /** Buttons keep every option in Tab order and leave arrow keys to the owner. */
  interaction?: "radio" | "buttons";
  labelBehavior?: "overflow" | "static";
  defaultValue?: string;
  disabled?: boolean;
  distribution?: "content" | "fill";
  onValueChange?: (value: string) => void;
  options: readonly SegmentedControlOption[];
  size?: "sm" | "md";
  tone?: "accent" | "neutral";
  value?: string;
  variant?: "bar" | "pills";
}

function getFirstEnabledValue(options: readonly SegmentedControlOption[]): string {
  return options.find((option) => !option.disabled)?.value ?? "";
}

function getSelectedValue(
  options: readonly SegmentedControlOption[],
  candidate: string | undefined,
): string {
  const candidateOption = options.find((option) => option.value === candidate);
  return candidateOption && !candidateOption.disabled
    ? candidateOption.value
    : getFirstEnabledValue(options);
}

export const SegmentedControl = forwardRef<HTMLDivElement, SegmentedControlProps>(
  function SegmentedControl({
    className,
    defaultValue,
    interaction = "radio",
    labelBehavior = "overflow",
    disabled = false,
    distribution = "content",
    onPointerCancel,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onLostPointerCapture,
    onValueChange,
    options,
    size = "sm",
    tone = "accent",
    value,
    variant = "bar",
    ...props
  }, ref) {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const thumbRef = useRef<HTMLSpanElement | null>(null);
    const segmentRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const [uncontrolledValue, setUncontrolledValue] = useState(
      () => defaultValue ?? getFirstEnabledValue(options),
    );
    const [pressed, setPressed] = useState(false);
    const selectedValue = getSelectedValue(options, value ?? uncontrolledValue);
    const latestValueRef = useRef(selectedValue);
    latestValueRef.current = selectedValue;
    const placedValueRef = useRef<string | undefined>(undefined);
    const prevLeftRef = useRef<number | null>(null);
    const dragStateRef = useRef<{ id: number; touch: boolean; dragging: boolean; startX: number; moved: boolean } | null>(null);
    const hasThumb = variant === "bar";

    function selectOption(option: SegmentedControlOption) {
      if (disabled || option.disabled || (interaction === "radio" && option.value === latestValueRef.current)) {
        return;
      }
      latestValueRef.current = option.value;
      if (value === undefined) {
        setUncontrolledValue(option.value);
      }
      onValueChange?.(option.value);
    }

    function placeThumb(animate: boolean) {
      const root = rootRef.current;
      const thumb = thumbRef.current;
      if (!hasThumb || !root || !thumb) {
        return;
      }
      const activeIndex = options.findIndex((option) => option.value === latestValueRef.current);
      const activeButton = activeIndex >= 0 ? segmentRefs.current[activeIndex] : null;
      if (!activeButton || activeButton.offsetWidth <= 0) {
        thumb.style.opacity = "0";
        root.removeAttribute("data-thumb-ready");
        return;
      }

      const left = activeButton.offsetLeft;
      const top = activeButton.offsetTop;
      const width = activeButton.offsetWidth;
      const height = activeButton.offsetHeight;
      const right = Math.max(0, root.clientWidth - left - width);
      const isInitial = prevLeftRef.current === null;
      const instant = !animate || isInitial;

      if (!instant && prevLeftRef.current !== null && left !== prevLeftRef.current) {
        thumb.dataset.slideDir = left > prevLeftRef.current ? "right" : "left";
      }
      if (instant) {
        thumb.style.transition = "none";
      }
      thumb.style.opacity = "1";
      thumb.style.left = `${left}px`;
      thumb.style.right = `${right}px`;
      thumb.style.top = `${top}px`;
      thumb.style.height = `${height}px`;
      prevLeftRef.current = left;
      root.setAttribute("data-thumb-ready", "true");

      if (instant) {
        void thumb.offsetWidth;
        thumb.style.transition = "";
      }
    }

    useIsomorphicLayoutEffect(() => {
      if (!hasThumb) {
        prevLeftRef.current = null;
        placedValueRef.current = undefined;
        return;
      }
      const root = rootRef.current;
      if (!root) {
        return;
      }
      const firstMount = placedValueRef.current === undefined;
      const changed = placedValueRef.current !== selectedValue;
      placedValueRef.current = selectedValue;
      placeThumb(!firstMount && changed);
    }, [hasThumb, selectedValue, options.length, distribution, size]);

    useIsomorphicLayoutEffect(() => {
      const root = rootRef.current;
      if (!hasThumb || !root || typeof ResizeObserver === "undefined") {
        return;
      }
      let frame = 0;
      const sync = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => placeThumb(false));
      };
      const observer = new ResizeObserver(sync);
      observer.observe(root);
      for (const node of segmentRefs.current) {
        if (node) observer.observe(node);
      }
      return () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
      };
    }, [hasThumb, options.length, distribution, size]);

    function optionAtX(clientX: number): SegmentedControlOption | undefined {
      let bestIndex = -1;
      let bestDistance = Infinity;
      segmentRefs.current.forEach((button, index) => {
        const option = options[index];
        if (!button || !option || option.disabled) {
          return;
        }
        const rect = button.getBoundingClientRect();
        const distance = clientX < rect.left
          ? rect.left - clientX
          : clientX > rect.right
            ? clientX - rect.right
            : 0;
        if (distance < bestDistance) {
          bestDistance = distance;
          bestIndex = index;
        }
      });
      return bestIndex >= 0 ? options[bestIndex] : undefined;
    }

    function endDrag() {
      dragStateRef.current = null;
      setPressed(false);
    }

    function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
      onPointerDown?.(event);
      if (event.defaultPrevented || disabled || !hasThumb || interaction !== "radio" || event.button !== 0) {
        return;
      }
      const option = optionAtX(event.clientX);
      if (!option || option.disabled) {
        return;
      }
      const touch = event.pointerType === "touch";
      const dragging = !touch || option.value === latestValueRef.current;
      dragStateRef.current = {
        id: event.pointerId,
        touch,
        dragging,
        startX: event.clientX,
        moved: false,
      };
      if (dragging) {
        setPressed(true);
      }
      if (!touch) {
        selectOption(option);
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Pointer capture is optional in non-interactive test environments.
        }
      }
    }

    function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
      onPointerMove?.(event);
      const drag = dragStateRef.current;
      if (!drag || drag.id !== event.pointerId) {
        return;
      }
      if (!drag.moved && Math.abs(event.clientX - drag.startX) < (drag.touch ? 8 : 3)) {
        return;
      }
      drag.moved = true;
      if (!drag.dragging) {
        return;
      }
      const option = optionAtX(event.clientX);
      if (option && !option.disabled) {
        selectOption(option);
      }
    }

    function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
      onPointerUp?.(event);
      const drag = dragStateRef.current;
      if (!drag || drag.id !== event.pointerId) {
        return;
      }
      if (drag.touch && !drag.moved) {
        const option = optionAtX(event.clientX);
        if (option) {
          selectOption(option);
        }
      }
      endDrag();
    }

    function handlePointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
      onPointerCancel?.(event);
      endDrag();
    }

    function handleLostPointerCapture(event: ReactPointerEvent<HTMLDivElement>) {
      onLostPointerCapture?.(event);
      endDrag();
    }

    function handleKeyDown(
      event: KeyboardEvent<HTMLButtonElement>,
      currentIndex: number,
    ) {
      const enabledOptions = options
        .map((option, index) => ({ index, option }))
        .filter(({ option }) => !option.disabled);
      if (enabledOptions.length === 0) {
        return;
      }

      const currentEnabledIndex = enabledOptions.findIndex(
        ({ index }) => index === currentIndex,
      );
      const isRtl = event.currentTarget.ownerDocument.defaultView
        ?.getComputedStyle(event.currentTarget).direction === "rtl";
      let target: (typeof enabledOptions)[number] | undefined;

      if (
        event.key === "ArrowRight"
        || event.key === "ArrowLeft"
        || event.key === "ArrowDown"
        || event.key === "ArrowUp"
      ) {
        const movesForward = event.key === "ArrowDown"
          || (event.key === "ArrowRight" ? !isRtl : event.key === "ArrowLeft" && isRtl);
        const offset = movesForward ? 1 : -1;
        const nextIndex = (currentEnabledIndex + offset + enabledOptions.length)
          % enabledOptions.length;
        target = enabledOptions[nextIndex];
      } else if (event.key === "Home") {
        target = enabledOptions[0];
      } else if (event.key === "End") {
        target = enabledOptions[enabledOptions.length - 1];
      } else {
        return;
      }

      if (!target) {
        return;
      }
      event.preventDefault();
      selectOption(target.option);
      segmentRefs.current[target.index]?.focus();
    }

    return (
      <div
        {...props}
        aria-disabled={disabled || undefined}
        className={classNames(styles.root, className)}
        data-openbitfun-component="segmented-control"
        data-openbitfun-part="root"
        data-disabled={disabled ? "true" : "false"}
        data-distribution={distribution}
        data-has-thumb={hasThumb ? "true" : undefined}
        data-pressed={pressed ? "true" : undefined}
        data-size={size}
        data-tone={tone}
        data-variant={variant}
        onLostPointerCapture={handleLostPointerCapture}
        onPointerCancel={handlePointerCancel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        ref={(node) => {
          rootRef.current = node;
          if (typeof ref === "function") {
            ref(node);
          } else if (ref) {
            ref.current = node;
          }
        }}
        role={interaction === "radio" ? "radiogroup" : "group"}
        data-interaction={interaction}
      >
        {hasThumb && (
          <span
            aria-hidden="true"
            className={styles.thumb}
            data-openbitfun-part="thumb"
            ref={thumbRef}
          />
        )}
        {options.map((option, index) => {
          const selected = option.value === selectedValue;
          return (
            <button data-overflow-trigger
              aria-checked={interaction === "radio" ? selected : undefined}
              aria-pressed={interaction === "buttons" ? selected : undefined}
              className={styles.segment}
              data-openbitfun-part="segment"
              data-openbitfun-value={option.value}
              disabled={disabled || option.disabled}
              key={option.value}
              onClick={() => selectOption(option)}
              onKeyDown={interaction === "radio" ? (event) => handleKeyDown(event, index) : undefined}
              ref={(node) => {
                segmentRefs.current[index] = node;
              }}
              role={interaction === "radio" ? "radio" : undefined}
              tabIndex={interaction === "buttons" || selected ? 0 : -1}
              type="button"
            >
              {option.icon && (
                <span aria-hidden="true" className={styles.icon} data-openbitfun-icon-slot="true" data-openbitfun-part="icon">
                  {option.icon}
                </span>
              )}
              {labelBehavior === "static"
                ? <span className={styles.label} data-openbitfun-part="label">{option.label}</span>
                : <OverflowText className={styles.label} data-openbitfun-part="label">{option.label}</OverflowText>}
            </button>
          );
        })}
      </div>
    );
  },
);
