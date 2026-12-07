import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { classNames } from "../../internal/classNames";
import { OverflowText } from "../../primitives/OverflowText";
import glassStyles from "../../internal/GlassAction.module.css";
import styles from "./Button.module.css";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode;
  /** Static labels inherit whitespace and line height without clipping, marquee, or overflow tooltips. */
  labelBehavior?: "overflow" | "static";
  leadingIcon?: ReactNode;
  loading?: boolean;
  size?: "xs" | "sm" | "md" | "lg";
  tone?: "danger" | "neutral";
  trailingIcon?: ReactNode;
  variant?: "fill" | "glass" | "outline" | "primary" | "quiet" | "secondary" | "text";
}

function getContentSignature(
  children: ReactNode,
  leadingIcon: ReactNode,
  trailingIcon: ReactNode,
  loading: boolean,
): string {
  const label = typeof children === "string" || typeof children === "number" ? String(children) : "";
  return `${label}|${leadingIcon ? 1 : 0}|${trailingIcon ? 1 : 0}|${loading ? 1 : 0}`;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  children,
  className,
  disabled,
  labelBehavior = "overflow",
  leadingIcon,
  loading = false,
  size = "md",
  tone = "neutral",
  trailingIcon,
  type = "button",
  variant = "outline",
  ...props
}, ref) {
  const innerRef = useRef<HTMLButtonElement | null>(null);
  const lastWidthRef = useRef<number>(0);
  const contentSignature = getContentSignature(children, leadingIcon, trailingIcon, loading);
  const lastSignatureRef = useRef<string>(contentSignature);

  // Smoothly morph button width when label/icon/loading state transitions (e.g. Copy -> Copied).
  useIsomorphicLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const nextWidth = el.getBoundingClientRect().width;
    const prevWidth = lastWidthRef.current;
    const signatureChanged = lastSignatureRef.current !== contentSignature;
    lastWidthRef.current = nextWidth;
    lastSignatureRef.current = contentSignature;
    if (!signatureChanged || prevWidth <= 0 || nextWidth <= 0 || Math.abs(prevWidth - nextWidth) < 1) {
      return;
    }
    if (
      typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }
    el.animate?.(
      [{ inlineSize: `${prevWidth}px` }, { inlineSize: `${nextWidth}px` }],
      { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  });

  return (
    <button data-overflow-trigger
      {...props}
      aria-busy={loading || undefined}
      className={classNames(styles.button, variant === "glass" && glassStyles.surface, className)}
      data-openbitfun-component="button"
      data-openbitfun-part="root"
      data-openbitfun-paint-layer={variant === 'glass' ? "self" : "before"}
      data-openbitfun-tone={tone}
      data-openbitfun-variant={variant}
      data-loading={loading ? "true" : "false"}
      data-label-behavior={labelBehavior}
      data-size={size}
      disabled={disabled || loading}
      ref={(node) => {
        innerRef.current = node;
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      }}
      type={type}
    >
      <span aria-hidden="true" className={styles.progress} data-openbitfun-part="progress" />
      <span className={styles.content} data-openbitfun-part="content">
        {leadingIcon && (
          <span aria-hidden="true" className={classNames(styles.icon, styles.leadingIcon)} data-openbitfun-icon-slot="true" data-openbitfun-part="leading-icon">
            {leadingIcon}
          </span>
        )}
        {labelBehavior === "static" ? (
          <span className={classNames(styles.label, styles.staticLabel)} data-openbitfun-part="label">{children}</span>
        ) : (
          <OverflowText className={styles.label} data-openbitfun-part="label">{children}</OverflowText>
        )}
        {trailingIcon && (
          <span aria-hidden="true" className={classNames(styles.icon, styles.trailingIcon)} data-openbitfun-icon-slot="true" data-openbitfun-part="trailing-icon">
            {trailingIcon}
          </span>
        )}
      </span>
    </button>
  );
});
