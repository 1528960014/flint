/**
 * Parametric HSL Theme Generator with Semantic Layer Separation, Theme Hash
 * Deduplication, Failure Guard, and Undo Integration (Arc Round 7 Section 3).
 *
 * Instead of maintaining N x 765 static CSS variable tables, a theme is stored
 * as a compact seed (`primaryHueDegrees`, `primarySaturation`, `secondaryHueOffset`,
 * `mode`) and deterministically compiled into:
 * - `basePalette`: derived primary/secondary ramps + tinted surface tokens
 * - `semanticPalette`: stable API colors (success/warning/danger/info) that
 *   never drift with the accent hue
 */

import { recordDiagnosticAction } from '@/infrastructure/diagnostics';
import { globalUndoManager, type UndoManager } from '@/infrastructure/interaction';

export type ThemeBrightnessMode = 'light' | 'dark';

export interface ThemeSeedParams {
  id: string;
  primaryHueDegrees: number;
  primarySaturation: number;
  secondaryHueOffset?: number;
  secondarySaturation?: number;
  mode: ThemeBrightnessMode;
  /** Subtle tint applied to surface neutrals (0..1, default 0.14). */
  surfaceTintStrength?: number;
  /** Optional explicit CSS variable overrides layered on top. */
  overrides?: Record<string, string>;
}

export interface GeneratedThemePalette {
  themeHash: string;
  mode: ThemeBrightnessMode;
  basePalette: Record<string, string>;
  semanticPalette: Record<string, string>;
  cssVariables: Record<string, string>;
}

export type ThemeGenerationResult =
  | { ok: true; palette: GeneratedThemePalette }
  | { ok: false; reason: 'failedToGeneratePalette'; message: string };

const SEMANTIC_LIGHT: Record<string, string> = {
  '--flint-semantic-success': 'hsl(148, 62%, 34%)',
  '--flint-semantic-warning': 'hsl(36, 86%, 44%)',
  '--flint-semantic-danger': 'hsl(0, 72%, 50%)',
  '--flint-semantic-info': 'hsl(210, 82%, 48%)',
};

const SEMANTIC_DARK: Record<string, string> = {
  '--flint-semantic-success': 'hsl(148, 58%, 54%)',
  '--flint-semantic-warning': 'hsl(38, 92%, 60%)',
  '--flint-semantic-danger': 'hsl(0, 78%, 62%)',
  '--flint-semantic-info': 'hsl(210, 88%, 64%)',
};

const RAMP_LIGHTNESS: Record<string, number> = {
  '50': 97,
  '100': 93,
  '200': 85,
  '300': 74,
  '400': 62,
  '500': 52,
  '600': 43,
  '700': 35,
  '800': 27,
  '900': 19,
};

function wrapHue(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function hsl(h: number, s: number, l: number): string {
  return `hsl(${Math.round(wrapHue(h))}, ${Math.round(clamp(s, 0, 100))}%, ${Math.round(clamp(l, 0, 100))}%)`;
}

/**
 * Deterministic FNV-1a hash (`windowThemeHash`) used to skip redundant DOM writes.
 */
export function computeThemeHash(params: ThemeSeedParams): string {
  const canonical = JSON.stringify({
    id: params.id,
    h: Math.round(wrapHue(params.primaryHueDegrees) * 10) / 10,
    s: Math.round(clamp(params.primarySaturation, 0, 100) * 10) / 10,
    sh: Math.round((params.secondaryHueOffset ?? 32) * 10) / 10,
    ss: Math.round((params.secondarySaturation ?? params.primarySaturation) * 10) / 10,
    mode: params.mode,
    tint: Math.round((params.surfaceTintStrength ?? 0.14) * 100) / 100,
    overrides: params.overrides
      ? Object.entries(params.overrides).sort(([a], [b]) => a.localeCompare(b))
      : [],
  });

  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `th_${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function generateParametricTheme(params: ThemeSeedParams): ThemeGenerationResult {
  if (
    !params ||
    !Number.isFinite(params.primaryHueDegrees) ||
    !Number.isFinite(params.primarySaturation) ||
    (params.mode !== 'light' && params.mode !== 'dark')
  ) {
    return {
      ok: false,
      reason: 'failedToGeneratePalette',
      message: 'Theme seed contains non-finite hue/saturation or invalid brightness mode.',
    };
  }

  const primaryHue = wrapHue(params.primaryHueDegrees);
  const primarySat = clamp(params.primarySaturation, 0, 100);
  const secondaryHue = wrapHue(primaryHue + (params.secondaryHueOffset ?? 32));
  const secondarySat = clamp(params.secondarySaturation ?? primarySat * 0.9, 0, 100);
  const tintStrength = clamp(params.surfaceTintStrength ?? 0.14, 0, 1);
  const surfaceSat = Math.round(primarySat * tintStrength);

  const basePalette: Record<string, string> = {};
  for (const [step, lightness] of Object.entries(RAMP_LIGHTNESS)) {
    basePalette[`--flint-palette-primary-${step}`] = hsl(primaryHue, primarySat, lightness);
  }
  basePalette['--flint-palette-secondary'] = hsl(
    secondaryHue,
    secondarySat,
    params.mode === 'dark' ? 62 : 46,
  );
  basePalette['--flint-palette-accent'] = hsl(
    primaryHue,
    primarySat,
    params.mode === 'dark' ? 64 : 46,
  );
  basePalette['--flint-surface-canvas'] =
    params.mode === 'dark' ? hsl(primaryHue, surfaceSat, 10) : hsl(primaryHue, surfaceSat, 98);
  basePalette['--flint-surface-elevated'] =
    params.mode === 'dark' ? hsl(primaryHue, surfaceSat, 14) : hsl(primaryHue, surfaceSat, 95);
  basePalette['--flint-surface-border'] =
    params.mode === 'dark' ? hsl(primaryHue, surfaceSat, 23) : hsl(primaryHue, surfaceSat, 86);

  const semanticPalette =
    params.mode === 'dark' ? { ...SEMANTIC_DARK } : { ...SEMANTIC_LIGHT };

  const cssVariables: Record<string, string> = {
    ...basePalette,
    ...semanticPalette,
    ...(params.overrides ?? {}),
  };

  return {
    ok: true,
    palette: {
      themeHash: computeThemeHash(params),
      mode: params.mode,
      basePalette,
      semanticPalette,
      cssVariables,
    },
  };
}

export class ParametricThemeApplier {
  private activeSeed: ThemeSeedParams | null = null;
  private activeThemeHash: string | null = null;
  private appliedKeys = new Set<string>();

  getActiveSeed(): ThemeSeedParams | null {
    return this.activeSeed;
  }

  getActiveThemeHash(): string | null {
    return this.activeThemeHash;
  }

  apply(
    seed: ThemeSeedParams,
    options?: {
      target?: HTMLElement | null;
      recordUndo?: boolean;
      undoManager?: UndoManager;
    },
  ): { applied: boolean; skipped: boolean; themeHash?: string; reason?: string } {
    const generated = generateParametricTheme(seed);
    if (!generated.ok) {
      recordDiagnosticAction('theme', 'failed_to_generate_palette', generated.message, 0, {
        status: 'error',
      });
      return { applied: false, skipped: false, reason: generated.reason };
    }

    const { palette } = generated;
    if (this.activeThemeHash === palette.themeHash) {
      return { applied: false, skipped: true, themeHash: palette.themeHash };
    }

    const prevSeed = this.activeSeed;
    const el =
      options?.target !== undefined
        ? options.target
        : typeof document !== 'undefined'
          ? document.documentElement
          : null;

    this.writeToElement(el, palette.cssVariables);
    this.activeSeed = { ...seed };
    this.activeThemeHash = palette.themeHash;
    recordDiagnosticAction('theme', 'apply_parametric', `${seed.id} (${palette.themeHash})`);

    if (options?.recordUndo && prevSeed) {
      const manager = options.undoManager ?? globalUndoManager;
      const nextSeedSnapshot = { ...seed };
      const prevSeedSnapshot = { ...prevSeed };
      manager.registerUndo({
        label: `theme:${seed.id}`,
        invalidationId: `theme:${seed.id}`,
        undo: () => {
          this.apply(prevSeedSnapshot, { target: el, recordUndo: false });
        },
        redo: () => {
          this.apply(nextSeedSnapshot, { target: el, recordUndo: false });
        },
      });
    }

    return { applied: true, skipped: false, themeHash: palette.themeHash };
  }

  private writeToElement(el: HTMLElement | null, vars: Record<string, string>): void {
    if (!el) return;
    // Clear any stale override keys from a previous theme
    this.appliedKeys.forEach((key) => {
      if (!(key in vars)) {
        el.style.removeProperty(key);
      }
    });
    this.appliedKeys.clear();
    for (const [key, value] of Object.entries(vars)) {
      el.style.setProperty(key, value);
      this.appliedKeys.add(key);
    }
  }

  resetForTests(): void {
    this.activeSeed = null;
    this.activeThemeHash = null;
    this.appliedKeys.clear();
  }
}

export const parametricThemeApplier = new ParametricThemeApplier();
