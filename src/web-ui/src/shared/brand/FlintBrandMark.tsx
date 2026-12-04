import React from 'react';

export interface FlintBrandMarkProps
  extends Omit<React.SVGProps<SVGSVGElement>, 'children'> {
  /** Rendered width and height. Omit to fill the parent box. */
  size?: number | string;
  /** Accessible name. The mark is decorative when omitted. */
  title?: string;
}

/**
 * Locked Flint C4 application mark.
 *
 * The same geometry and palette live in products/flint/brand/flint-app-icon.svg.
 * Gradient ids are scoped per instance so multiple marks can share a document.
 */
const FlintBrandMark: React.FC<FlintBrandMarkProps> = ({
  size,
  title,
  className,
  ...rest
}) => {
  const instanceId = React.useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const backgroundId = `flint-bg-${instanceId}`;
  const sparkId = `flint-spark-${instanceId}`;

  return (
    <svg
      viewBox="0 0 128 128"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      width={size ?? '100%'}
      height={size ?? '100%'}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      focusable="false"
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      <defs>
        <linearGradient id={backgroundId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#262930" />
          <stop offset="55%" stopColor="#17191E" />
          <stop offset="100%" stopColor="#0E1014" />
        </linearGradient>
        <linearGradient id={sparkId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#FDE047" />
          <stop offset="45%" stopColor="#FB923C" />
          <stop offset="100%" stopColor="#EA580C" />
        </linearGradient>
      </defs>
      <rect
        x="4"
        y="4"
        width="120"
        height="120"
        rx="28"
        fill={`url(#${backgroundId})`}
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="2"
      />
      <rect x="33" y="28" width="62" height="17" rx="3.5" fill="#FAFAFA" />
      <path
        d="M 36.5 55 H 66 L 60 72 H 36.5 A 3.5 3.5 0 0 1 33 68.5 V 58.5 A 3.5 3.5 0 0 1 36.5 55 Z"
        fill="#FAFAFA"
      />
      <rect x="33" y="28" width="18" height="72" rx="3.5" fill="#FAFAFA" />
      <path
        d="M 75 55 H 92.5 C 94.3 55 95.6 56.8 94.9 58.5 L 90.6 69.7 C 90.1 71.1 88.8 72 87.3 72 H 69 Z"
        fill={`url(#${sparkId})`}
      />
    </svg>
  );
};

export default FlintBrandMark;
