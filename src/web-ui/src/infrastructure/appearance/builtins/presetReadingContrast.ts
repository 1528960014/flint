import type { AppearanceThemeTokenName } from '../types';
import { compositeOver, formatHex, parseColor, relativeLuminance, type RgbaColor } from '../srgb';

type Tokens = Record<AppearanceThemeTokenName, string>;

function readable(value: string, surfaces: readonly RgbaColor[], dark: boolean, threshold: number): string {
  const ink = parseColor(value, false)!;
  const bases = surfaces.map(surface => ({ surface, y: relativeLuminance(surface) + 0.05 }));
  const minimumContrast = (candidate: RgbaColor) => {
    const opaque = candidate.alpha === 1 ? relativeLuminance(candidate) + 0.05 : null;
    let minimum = Infinity;
    for (const { surface, y } of bases) {
      const l = opaque ?? (relativeLuminance(compositeOver(candidate, surface)) + 0.05);
      minimum = Math.min(minimum, Math.max(l, y) / Math.min(l, y));
    }
    return minimum;
  };
  let bestRatio = minimumContrast(ink);
  if (bestRatio >= threshold) return value;
  let best = ink;
  // Choose the first readable shade of the authored ink. On solid brand
  // buttons the readable pole can be the opposite of the document polarity.
  for (const pole of dark ? [255, 0] : [0, 255]) {
    const tint = (n: number, step: number) => Math.round(n + (pole - n) * step / 20);
    for (let i = 1; i <= 20; i++) {
      const next = { red: tint(ink.red, i), green: tint(ink.green, i), blue: tint(ink.blue, i),
        alpha: ink.alpha + (1 - ink.alpha) * i / 20 };
      // Measure the same rounded sRGB+alpha that we publish.
      next.alpha = Math.round(next.alpha * 255) / 255;
      const ratio = minimumContrast(next);
      if (ratio >= threshold) return formatHex(next, true);
      if (ratio > bestRatio) { best = next; bestRatio = ratio; }
    }
  }
  // Opposing surfaces need not admit a single AA ink. Keep the best minimum;
  // the independent catalog-wide test flags any preset needing a surface change.
  return best === ink ? value : formatHex(best, true);
}

/**
 * Compile reading colors once for stock packages, before the widget projection.
 * No DOM reads, imported skin rewriting, first-paint changes or work at input time.
 */
export function tunePresetReadingTokens(tokens: Tokens, dark: boolean, separateChrome = false): void {
  const color = (name: AppearanceThemeTokenName) => parseColor(tokens[name], false)!;
  const scene = color('--openbitfun-color-surface-scene');
  const raised = color('--openbitfun-color-surface-raised');
  const chrome = separateChrome ? scene : color('--openbitfun-color-surface-chrome');
  const above = (name: AppearanceThemeTokenName, bg: RgbaColor) => compositeOver(color(name), bg);
  // Floating material is 96% raised surface. Allow for its optical sheen as
  // well, over the least favourable backdrop (e.g. a bright editor behind Obsidian).
  const pole = dark ? 255 : 0;
  const behind = { red: pole, green: pole, blue: pole, alpha: 1 };
  const glass = compositeOver({ ...raised, alpha: 0.92 }, behind);
  // The sidebar/topbar let more of the native window through than a popover.
  const chromeGlass = compositeOver({ ...chrome, alpha: dark ? 0.84 : 0.88 }, behind);
  const topbarGlass = compositeOver({ ...scene, alpha: dark ? 0.84 : 0.92 }, behind);
  const surfaces = [scene, raised, glass, chrome, chromeGlass, topbarGlass, above('--openbitfun-color-surface-canvas', scene),
    above('--openbitfun-color-surface-panel', scene), above('--openbitfun-color-surface-tertiary', scene)];
  // Menu, list and card feedback paints a tint over its host, not over black.
  const rowHosts = [scene, raised, glass, chrome, chromeGlass, topbarGlass];
  const rowsOn = (hosts: RgbaColor[]) => hosts.flatMap(base => ([
    '--openbitfun-color-action-card-background',
    '--openbitfun-color-selection-surface', '--openbitfun-color-action-neutral-surface',
    '--openbitfun-color-action-neutral-surface-hover', '--openbitfun-color-action-neutral-surface-pressed',
  ] as const).map(name => above(name, base)));
  const rows = rowsOn(rowHosts);
  const reading = [...surfaces, ...rows, ...rowHosts.flatMap(base => ([
    '--openbitfun-color-field-background',
    '--openbitfun-color-field-background-hover', '--openbitfun-color-field-group-background',
  ] as const).map(name => above(name, base)))];
  const fit = (name: AppearanceThemeTokenName, backgrounds = reading, floor = 4.5) => {
    tokens[name] = readable(tokens[name], backgrounds, dark, floor);
  };
  // Search badges add one tint inside a result row. The results grid lives
  // in the dialog or embedded content, never in the native titlebar glass.
  const copy = [...reading, ...rowsOn([scene, raised, glass, chrome])
    .map(row => above('--openbitfun-color-action-neutral-surface-hover', row))];
  fit('--openbitfun-color-content-primary', copy, 5.5);
  fit('--openbitfun-color-content-secondary', copy, 5);
  fit('--openbitfun-color-content-muted', copy);
  // Use the tested prose hierarchy for captions and hints; never compound alpha.
  tokens['--openbitfun-color-content-caption'] = tokens['--openbitfun-color-content-muted'];
  tokens['--openbitfun-color-field-placeholder'] = tokens['--openbitfun-color-content-muted'];
  // Stabilize the authored keycap tint on its local raised surface. On a
  // translucent sidebar plus a pressed row, even white ink can otherwise fail.
  const keycap = '--openbitfun-color-key-hint-background';
  tokens[keycap] = formatHex(above(keycap, raised), false);
  fit('--openbitfun-color-key-hint-content', [color(keycap)]);
  fit('--openbitfun-color-action-neutral-content');
  fit('--openbitfun-color-action-quiet-content');
  fit('--openbitfun-component-button-content', [...reading, ...rowHosts.flatMap(base => ([
    '--openbitfun-component-button-fill-background', '--openbitfun-component-button-fill-background-hover',
    '--openbitfun-component-button-fill-background-pressed',
  ] as const).map(name => above(name, base)))]);
  fit('--openbitfun-color-link-default');
  fit('--openbitfun-color-link-hover');
  fit('--openbitfun-component-button-text-content');
  fit('--openbitfun-component-button-text-content-hover');
  fit('--openbitfun-color-focus-ring', reading, 3);
  fit('--openbitfun-color-border-strong', surfaces, 3);
  fit('--openbitfun-color-action-secondary-content', ([
    '--openbitfun-color-action-secondary-background', '--openbitfun-color-action-secondary-hover',
    '--openbitfun-color-action-secondary-pressed',
  ] as const).map(name => above(name, raised)));
  fit('--openbitfun-color-action-primary-content', ([
    '--openbitfun-component-button-primary-background', '--openbitfun-component-button-primary-background-hover',
    '--openbitfun-component-button-primary-background-pressed', '--openbitfun-color-action-primary-background',
    '--openbitfun-color-action-primary-hover', '--openbitfun-color-action-primary-pressed',
  ] as const).map(name => above(name, raised)));
}
