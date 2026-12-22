import React from 'react';
import styles from './FlintBrandMark.module.scss';

export type FlintBrandMarkVariant = 'app' | 'glyph';

export interface FlintBrandMarkProps
  extends Omit<React.SVGProps<SVGSVGElement>, 'children'> {
  /** Rendered width and height. Omit to fill the parent box. */
  size?: number | string;
  /** Accessible name. The mark is decorative when omitted. */
  title?: string;
  /**
   * Visual treatment:
   * - `app` (default): full white-porcelain & dark-charcoal dial application icon.
   * - `glyph`: box-free transparent F + spark mark (light/dark adaptive) for compact badges/sidebars.
   */
  variant?: FlintBrandMarkVariant;
}

const STEM_PATH =
  'M 136 394 C 149 360, 162 308, 175 246 C 188 184, 204 148, 236 129 C 262 113, 296 111, 350 111 C 374 111, 390 109, 404 102 C 394 134, 372 162, 334 166 C 298 170, 266 168, 250 183 C 235 197, 228 224, 219 266 C 210 310, 199 352, 181 376 C 170 390, 150 398, 136 394 Z';

const STEM_BEVEL_PATH =
  'M 152 378 C 163 346, 174 298, 186 244 C 199 186, 214 155, 242 138 C 266 124, 298 122, 349 122 C 364 122, 376 120, 386 116 C 377 132, 360 146, 332 149 C 294 153, 258 151, 238 170 C 221 186, 214 216, 206 259 C 197 302, 186 342, 168 369 Z';

const SPARK_PATH =
  'M 232 292 C 242 254, 264 230, 302 226 C 328 223, 348 220, 364 212 C 354 244, 334 272, 298 279 C 272 284, 250 284, 232 292 Z';

const SPARK_BEVEL_PATH =
  'M 245 278 C 254 252, 272 238, 303 235 C 324 233, 340 230, 352 225 C 344 238, 330 250, 304 255 C 278 260, 260 264, 245 278 Z';

/**
 * Flint application icon and compact brand glyph (T1-A).
 *
 * The full app icon geometry and palette match products/flint/brand/flint-app-icon.svg.
 * Gradient and clipPath ids are scoped per instance so multiple marks can share a document.
 */
const FlintBrandMark: React.FC<FlintBrandMarkProps> = ({
  size,
  title,
  variant = 'app',
  className,
  ...rest
}) => {
  const instanceId = React.useId().replace(/[^a-zA-Z0-9_-]/g, '');

  if (variant === 'glyph') {
    const stemLightId = `flint-glyph-stem-light-${instanceId}`;
    const stemDarkId = `flint-glyph-stem-dark-${instanceId}`;
    const sparkId = `flint-glyph-spark-${instanceId}`;

    return (
      <svg
        viewBox="0 0 128 128"
        xmlns="http://www.w3.org/2000/svg"
        className={className}
        data-flint-brand-variant="glyph"
        width={size ?? '100%'}
        height={size ?? '100%'}
        role={title ? 'img' : undefined}
        aria-hidden={title ? undefined : true}
        focusable="false"
        {...rest}
      >
        {title ? <title>{title}</title> : null}
        <defs>
          <linearGradient id={stemLightId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#3F444D" />
            <stop offset="100%" stopColor="#1A1D22" />
          </linearGradient>
          <linearGradient id={stemDarkId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="100%" stopColor="#E2E5EA" />
          </linearGradient>
          <linearGradient id={sparkId} x1="0.05" y1="0.15" x2="0.95" y2="0.88">
            <stop offset="0%" stopColor="#FFE47A" />
            <stop offset="42%" stopColor="#FF8A1F" />
            <stop offset="100%" stopColor="#E02E1C" />
          </linearGradient>
        </defs>
        <g transform="scale(0.25) translate(256 256) scale(1.42) translate(-270 -249)">
          <path d={STEM_PATH} fill={`url(#${stemLightId})`} className={styles.lightOnly} />
          <path d={STEM_PATH} fill={`url(#${stemDarkId})`} className={styles.darkOnly} />
          <path d={SPARK_PATH} fill={`url(#${sparkId})`} />
        </g>
      </svg>
    );
  }

  const shellId = `flint-shell-${instanceId}`;
  const dialId = `flint-dial-${instanceId}`;
  const topShadeId = `flint-top-shade-${instanceId}`;
  const warmthId = `flint-warmth-${instanceId}`;
  const stemId = `flint-stem-${instanceId}`;
  const sparkId = `flint-spark-${instanceId}`;
  const dialClipId = `flint-dial-clip-${instanceId}`;

  return (
    <svg
      viewBox="0 0 128 128"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      data-flint-brand-variant="app"
      width={size ?? '100%'}
      height={size ?? '100%'}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      focusable="false"
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      <defs>
        <linearGradient id={shellId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="56%" stopColor="#F3F4F6" />
          <stop offset="100%" stopColor="#DBDDE3" />
        </linearGradient>
        <linearGradient id={dialId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#272A30" />
          <stop offset="52%" stopColor="#30343C" />
          <stop offset="100%" stopColor="#1E2127" />
        </linearGradient>
        <linearGradient id={topShadeId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#000000" stopOpacity="0.54" />
          <stop offset="10%" stopColor="#000000" stopOpacity="0.16" />
          <stop offset="22%" stopColor="#000000" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={warmthId} cx="60%" cy="54%" r="38%">
          <stop offset="0%" stopColor="#F97316" stopOpacity="0.28" />
          <stop offset="55%" stopColor="#F97316" stopOpacity="0.05" />
          <stop offset="100%" stopColor="#F97316" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={stemId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="72%" stopColor="#F3F5F7" />
          <stop offset="100%" stopColor="#E0E3E8" />
        </linearGradient>
        <linearGradient id={sparkId} x1="0.05" y1="0.15" x2="0.95" y2="0.88">
          <stop offset="0%" stopColor="#FFE47A" />
          <stop offset="42%" stopColor="#FF8A1F" />
          <stop offset="100%" stopColor="#E02E1C" />
        </linearGradient>
        <clipPath id={dialClipId}>
          <rect x="66" y="62" width="380" height="380" rx="84" />
        </clipPath>
      </defs>
      <g transform="scale(0.25) translate(256 256) scale(1.09) translate(-256 -252)">
        <rect x="36" y="32" width="440" height="440" rx="108" fill={`url(#${shellId})`} />
        <rect x="38" y="34" width="436" height="436" rx="106" fill="none" stroke="#FFFFFF" strokeWidth="3" />
        <rect x="36" y="32" width="440" height="440" rx="108" fill="none" stroke="#B7BDC6" strokeOpacity="0.55" strokeWidth="3" />
        <rect x="66" y="62" width="380" height="380" rx="84" fill={`url(#${dialId})`} />
        <g clipPath={`url(#${dialClipId})`}>
          <rect x="66" y="62" width="380" height="380" fill={`url(#${topShadeId})`} />
          <rect x="66" y="62" width="380" height="380" fill={`url(#${warmthId})`} />
          <rect x="66" y="64" width="380" height="380" rx="84" fill="none" stroke="#000000" strokeOpacity="0.45" strokeWidth="10" />
        </g>
        <rect x="66" y="62" width="380" height="380" rx="84" fill="none" stroke="#FFFFFF" strokeOpacity="0.14" strokeWidth="2" />
        <g opacity="0.26" transform="translate(0 9)">
          <path d={STEM_PATH} fill="#000000" />
        </g>
        <g opacity="0.28" transform="translate(0 4)">
          <path d={STEM_PATH} fill="#000000" />
        </g>
        <path d={STEM_PATH} fill={`url(#${stemId})`} />
        <path d={STEM_BEVEL_PATH} fill="#FFFFFF" fillOpacity="0.55" />
        <g opacity="0.28" transform="translate(0 8)">
          <path d={SPARK_PATH} fill="#000000" />
        </g>
        <g opacity="0.22" transform="translate(0 4)">
          <path d={SPARK_PATH} fill="#EA580C" />
        </g>
        <path d={SPARK_PATH} fill={`url(#${sparkId})`} />
        <path d={SPARK_BEVEL_PATH} fill="#FFFBEB" fillOpacity="0.52" />
      </g>
    </svg>
  );
};

export default FlintBrandMark;
