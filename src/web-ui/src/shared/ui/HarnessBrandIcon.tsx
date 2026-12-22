import React from 'react';
import FlintBrandMark from '@/shared/brand/FlintBrandMark';
import { ProductBrandIcon } from './ProductBrandIcon';
import { getProductBrandIcon } from './productBrandIcons';

export interface HarnessBrandIconProps {
  /** Harness key or raw harnessType (e.g. 'builtin', 'antigravity', 'acp:omp', 'kernel:code'). */
  harnessKey?: string | null;
  /** Optional display label used to derive the fallback initial for unknown custom harnesses. */
  label?: string;
  /** Rendered icon width/height in pixels. Defaults to 15. */
  size?: number;
  className?: string;
}

const HARNESS_TO_PRODUCT_ICON_ID: Readonly<Record<string, string>> = {
  antigravity: 'antigravity',
  agy: 'antigravity',
  omp: 'omp',
  'oh-my-pi': 'omp',
  pi: 'pi',
  'claude-code': 'claude-code',
  claude: 'claude-code',
  codex: 'codex',
  opencode: 'opencode',
  cursor: 'cursor',
  'cursor-agent': 'cursor',
  dsh: 'dsh',
  deepseek: 'dsh',
  'deepseek-harness': 'dsh',
  grok: 'grok',
  hermes: 'hermes',
  zcode: 'zcode',
  zcode_cn: 'zcode_cn',
};

function normalizeHarnessIconTarget(rawKey?: string | null): 'flint' | string | null {
  const raw = rawKey?.trim().toLowerCase();
  if (!raw) return 'flint';

  if (
    raw === 'builtin' ||
    raw === 'standard' ||
    raw === 'flint' ||
    raw === 'freehand' ||
    raw === 'kernel' ||
    raw.startsWith('kernel:') ||
    raw.startsWith('flint:')
  ) {
    return 'flint';
  }

  const stripped = raw.replace(/^acp:/i, '').trim();
  if (
    !stripped ||
    stripped === 'builtin' ||
    stripped === 'standard' ||
    stripped === 'flint' ||
    stripped === 'freehand' ||
    stripped === 'kernel'
  ) {
    return 'flint';
  }

  return HARNESS_TO_PRODUCT_ICON_ID[stripped] ?? stripped;
}

function fallbackInitial(label?: string, harnessKey?: string | null): string {
  const source = (label?.trim() || harnessKey?.replace(/^(?:acp|kernel|flint):/i, '').trim() || '?');
  const match = source.match(/[A-Za-z0-9\u4e00-\u9fff]/);
  return match ? match[0].toUpperCase() : '?';
}

/**
 * Real application/brand icon for assistant execution harnesses (Flint, Antigravity,
 * OMP, Claude Code, Codex, OpenCode, Cursor, DeepSeek Harness, etc.), modeled after
 * Orca's AgentIcon and T3Code's ProviderInstanceIcon.
 */
export const HarnessBrandIcon: React.FC<HarnessBrandIconProps> = ({
  harnessKey,
  label,
  size = 15,
  className,
}) => {
  const target = normalizeHarnessIconTarget(harnessKey);

  if (target === 'flint') {
    return (
      <span
        className={className}
        data-harness-icon="flint"
        aria-hidden="true"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: size,
          height: size,
          flexShrink: 0,
        }}
      >
        <FlintBrandMark size={size} variant="glyph" />
      </span>
    );
  }

  if (target && getProductBrandIcon(target)) {
    return (
      <span
        className={className}
        data-harness-icon={target}
        aria-hidden="true"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: size,
          height: size,
          flexShrink: 0,
        }}
      >
        <ProductBrandIcon productId={target} size={size} />
      </span>
    );
  }

  const letter = fallbackInitial(label, harnessKey);
  return (
    <svg
      className={className}
      data-harness-icon="fallback"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
      style={{ flexShrink: 0 }}
    >
      <rect width="16" height="16" rx="4" fill="currentColor" fillOpacity="0.16" />
      <text
        x="8"
        y="11.5"
        textAnchor="middle"
        fontSize="9.5"
        fontWeight="700"
        fill="currentColor"
        fontFamily="system-ui, -apple-system, sans-serif"
      >
        {letter}
      </text>
    </svg>
  );
};

export default HarnessBrandIcon;
