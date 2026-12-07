export type HarnessBadgeTone =
  | 'builtin'
  | 'freehand'
  | 'antigravity'
  | 'omp'
  | 'claude-code'
  | 'codex'
  | 'opencode'
  | 'cursor'
  | 'dsh'
  | 'custom';

export interface HarnessBadgeMeta {
  /** Normalized canonical harness key (e.g. 'freehand', 'omp', 'antigravity'). */
  key: string;
  /** Compact, visually consistent label for narrow badges (sidebar / cards). */
  label: string;
  /** Full descriptive label for tooltips and accessible titles. */
  fullLabel: string;
  /** Semantic accent tone key used by `data-harness`. */
  tone: HarnessBadgeTone;
}

interface ResolveHarnessBadgeOptions {
  /** When false (default), returns null for the built-in default harness. */
  includeBuiltin?: boolean;
  /** Optional localized label for the built-in harness when `includeBuiltin` is true. */
  builtinLabel?: string;
}

const KNOWN_HARNESS_BADGES: Readonly<Record<string, HarnessBadgeMeta>> = {
  freehand: {
    key: 'freehand',
    label: 'Freehand',
    fullLabel: 'Flint Freehand',
    tone: 'freehand',
  },
  antigravity: {
    key: 'antigravity',
    label: 'Antigravity',
    fullLabel: 'Antigravity',
    tone: 'antigravity',
  },
  agy: {
    key: 'antigravity',
    label: 'Antigravity',
    fullLabel: 'Antigravity',
    tone: 'antigravity',
  },
  omp: {
    key: 'omp',
    label: 'OMP',
    fullLabel: 'OMP (Oh My Pi)',
    tone: 'omp',
  },
  'oh-my-pi': {
    key: 'omp',
    label: 'OMP',
    fullLabel: 'OMP (Oh My Pi)',
    tone: 'omp',
  },
  'claude-code': {
    key: 'claude-code',
    label: 'Claude',
    fullLabel: 'Claude Code',
    tone: 'claude-code',
  },
  claude: {
    key: 'claude-code',
    label: 'Claude',
    fullLabel: 'Claude Code',
    tone: 'claude-code',
  },
  codex: {
    key: 'codex',
    label: 'Codex',
    fullLabel: 'Codex',
    tone: 'codex',
  },
  opencode: {
    key: 'opencode',
    label: 'OpenCode',
    fullLabel: 'OpenCode',
    tone: 'opencode',
  },
  cursor: {
    key: 'cursor',
    label: 'Cursor',
    fullLabel: 'Cursor',
    tone: 'cursor',
  },
  'cursor-agent': {
    key: 'cursor',
    label: 'Cursor',
    fullLabel: 'Cursor',
    tone: 'cursor',
  },
  dsh: {
    key: 'dsh',
    label: 'DeepSeek',
    fullLabel: 'DeepSeek Harness',
    tone: 'dsh',
  },
  deepseek: {
    key: 'dsh',
    label: 'DeepSeek',
    fullLabel: 'DeepSeek Harness',
    tone: 'dsh',
  },
  'deepseek-harness': {
    key: 'dsh',
    label: 'DeepSeek',
    fullLabel: 'DeepSeek Harness',
    tone: 'dsh',
  },
  pi: {
    key: 'pi',
    label: 'Pi',
    fullLabel: 'Pi',
    tone: 'omp',
  },
  grok: {
    key: 'grok',
    label: 'Grok',
    fullLabel: 'Grok',
    tone: 'custom',
  },
  hermes: {
    key: 'hermes',
    label: 'Hermes',
    fullLabel: 'Hermes',
    tone: 'custom',
  },
  zcode: {
    key: 'zcode',
    label: 'ZCode',
    fullLabel: 'ZCode',
    tone: 'custom',
  },
  zcode_cn: {
    key: 'zcode',
    label: 'ZCode',
    fullLabel: 'ZCode',
    tone: 'custom',
  },
};

function formatFallbackHarnessLabel(id: string): string {
  const cleaned = id
    .replace(/\s*\(acp\)\s*$/i, '')
    .replace(/[\s_-]+acp\s*$/i, '')
    .trim();
  if (!cleaned) return id;
  return cleaned
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

const KERNEL_PRESET_BADGES: Readonly<Record<string, HarnessBadgeMeta>> = {
  freehand: KNOWN_HARNESS_BADGES.freehand,
  code: {
    key: 'kernel:code',
    label: 'Code (PTC)',
    fullLabel: 'Flint · Code (PTC)',
    tone: 'builtin',
  },
  verify: {
    key: 'kernel:verify',
    label: 'Verify',
    fullLabel: 'Flint · Verify',
    tone: 'builtin',
  },
  research: {
    key: 'kernel:research',
    label: 'Research',
    fullLabel: 'Flint · Research',
    tone: 'builtin',
  },
  creator: {
    key: 'kernel:creator',
    label: 'Creator',
    fullLabel: 'Flint · Creator',
    tone: 'builtin',
  },
};

export function resolveHarnessBadge(
  harnessType?: string | null,
  options: ResolveHarnessBadgeOptions = {},
): HarnessBadgeMeta | null {
  const raw = harnessType?.trim();
  if (!raw) return null;

  const kernelMatch = raw.match(/^(?:kernel|flint):(.+)$/i);
  if (kernelMatch) {
    const presetSlug = kernelMatch[1].trim().toLowerCase();
    if (!presetSlug || presetSlug === 'standard' || presetSlug === 'builtin') {
      if (!options.includeBuiltin) return null;
      const builtinLabel = options.builtinLabel?.trim() || 'Flint';
      return {
        key: 'builtin',
        label: builtinLabel,
        fullLabel: builtinLabel,
        tone: 'builtin',
      };
    }
    const presetBadge = KERNEL_PRESET_BADGES[presetSlug];
    if (presetBadge) return presetBadge;
    const formattedPreset = formatFallbackHarnessLabel(presetSlug);
    return {
      key: `kernel:${presetSlug}`,
      label: formattedPreset,
      fullLabel: `Flint · ${formattedPreset}`,
      tone: 'builtin',
    };
  }

  const normalized = raw.replace(/^acp:/i, '').trim();
  if (!normalized) return null;
  const lookup = normalized.toLowerCase();

  if (lookup === 'builtin' || lookup === 'standard' || lookup === 'flint' || lookup === 'kernel') {
    if (!options.includeBuiltin) return null;
    const builtinLabel = options.builtinLabel?.trim() || 'Flint';
    return {
      key: 'builtin',
      label: builtinLabel,
      fullLabel: builtinLabel,
      tone: 'builtin',
    };
  }

  const known = KNOWN_HARNESS_BADGES[lookup];
  if (known) return known;

  const formatted = formatFallbackHarnessLabel(normalized);
  return {
    key: lookup,
    label: formatted,
    fullLabel: formatted,
    tone: 'custom',
  };
}
