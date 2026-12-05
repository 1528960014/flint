import React from 'react';

export interface FlintBrandMarkProps
  extends Omit<React.SVGProps<SVGSVGElement>, 'children'> {
  /** Rendered width and height. Omit to fill the parent box. */
  size?: number | string;
  /** Accessible name. The mark is decorative when omitted. */
  title?: string;
}

/**
 * Flint Ignite Ribbon application mark (Scheme C).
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
  const heatId = `flint-heat-${instanceId}`;
  const rimId = `flint-rim-${instanceId}`;
  const ribbonId = `flint-ribbon-${instanceId}`;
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
        <linearGradient id={backgroundId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#2B2624" />
          <stop offset="55%" stopColor="#181615" />
          <stop offset="100%" stopColor="#0E0C0B" />
        </linearGradient>
        <radialGradient id={heatId} cx="72%" cy="62%" r="55%">
          <stop offset="0%" stopColor="#F59E0B" stopOpacity="0.28" />
          <stop offset="55%" stopColor="#EA580C" stopOpacity="0.09" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={rimId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="rgba(255,247,237,0.28)" />
          <stop offset="50%" stopColor="rgba(255,247,237,0.06)" />
          <stop offset="100%" stopColor="rgba(251,146,60,0.20)" />
        </linearGradient>
        <linearGradient id={ribbonId} x1="30" y1="26" x2="90" y2="102" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFDF9" />
          <stop offset="100%" stopColor="#E7E2DA" />
        </linearGradient>
        <linearGradient id={sparkId} x1="60" y1="54" x2="97" y2="80" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FEF08A" />
          <stop offset="38%" stopColor="#FB923C" />
          <stop offset="100%" stopColor="#EA580C" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="120" height="120" rx="29" fill={`url(#${backgroundId})`} />
      <rect x="4" y="4" width="120" height="120" rx="29" fill={`url(#${heatId})`} />
      <rect
        x="5"
        y="5"
        width="118"
        height="118"
        rx="28"
        fill="none"
        stroke={`url(#${rimId})`}
        strokeWidth="2"
      />
      <path
        d="M 45.5 27 H 92.5 C 96.9 27 98.9 32.5 95.5 35.3 L 86.7 42.6 C 85 44 82.8 44.8 80.6 44.8 H 57.2 L 48.9 96.2 C 48.3 99.6 45.4 102 42 102 H 35.6 C 32 102 29.3 98.7 29.9 95.1 L 38.8 33.9 C 39.4 30 42.1 27 45.5 27 Z"
        fill={`url(#${ribbonId})`}
      />
      <path
        d="M 62.5 56 H 90.5 C 94.8 56 97.3 61 94.7 64.4 L 88.2 72.7 C 86.7 74.6 84.4 75.7 82 75.7 H 59.3 Z"
        fill={`url(#${sparkId})`}
      />
    </svg>
  );
};

export default FlintBrandMark;
