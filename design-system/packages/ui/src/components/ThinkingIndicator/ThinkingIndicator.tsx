import { forwardRef, type HTMLAttributes } from "react";
import { Lightbulb } from "lucide-react";
import { classNames } from "../../internal/classNames";
import type { IconSize } from "../Icon";
import styles from "./ThinkingIndicator.module.css";

export interface ThinkingIndicatorProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children" | "aria-label"> {
  /** Active streaming shows rhythm-bar motion; settled reasoning displays a subtle lightbulb. */
  active?: boolean;
  label?: string;
  size?: IconSize;
}

/** Dual-layer indicator that transitions from rhythm bars to a settled lightbulb on completion. */
export const ThinkingIndicator = forwardRef<HTMLSpanElement, ThinkingIndicatorProps>(function ThinkingIndicator({
  active = true, className, label, size = "sm", ...props
}, ref) {
  return (
    <span
      {...props}
      ref={ref}
      className={classNames(styles.root, className)}
      data-openbitfun-component="thinking-indicator"
      data-active={active}
      data-size={size}
      aria-hidden={label ? undefined : "true"}
      aria-label={label}
      role={label ? "img" : undefined}
    >
      <span className={styles.bars} aria-hidden="true">
        <span className={styles.bar} />
        <span className={styles.bar} />
        <span className={styles.bar} />
      </span>
      <span className={styles.settled} aria-hidden="true">
        <Lightbulb
          aria-hidden="true"
          focusable="false"
          strokeWidth="var(--openbitfun-control-icon-stroke-width)"
        />
      </span>
    </span>
  );
});
