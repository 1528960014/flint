import Color from 'colorjs.io';
import { describe, expect, it } from 'vitest';
import { builtinAppearancePackages } from './catalog';
import type { AppearanceThemeTokenName } from '../types';

type Tokens = Partial<Record<AppearanceThemeTokenName, string>>;

// The contrast library takes opaque colors; compose both translucent text and
// the actual surface layer in sRGB before asking for WCAG relative luminance.
function over(fg: Color, bg: Color): Color {
  return new Color('srgb', bg.coords.map((channel, i) =>
    fg.coords[i] * fg.alpha + channel * (1 - fg.alpha)) as [number, number, number]);
}

const scopes = builtinAppearancePackages.flatMap(pkg => {
  const { tokens, scopes } = pkg.renderers!['theme-tokens']!.settings;
  return [
    { name: pkg.id, tokens, hasOwnChrome: !scopes?.chrome },
    ...(scopes?.chrome ? [{ name: pkg.id + '/chrome', tokens: { ...tokens, ...scopes.chrome }, hasOwnChrome: true }] : []),
  ];
});

describe('reading contrast of every published builtin scope', () => {
  it.each(scopes)('$name: readable copy, focus and elevation on the surfaces that paint them', ({ tokens, hasOwnChrome }) => {
    const read = (name: keyof Tokens) => new Color(tokens[name]!).to('srgb');
    const scene = read('--openbitfun-color-surface-scene');
    const raised = read('--openbitfun-color-surface-raised');
    const chrome = hasOwnChrome ? read('--openbitfun-color-surface-chrome') : scene;
    const bases = [scene, chrome, raised, ...([
      '--openbitfun-color-surface-canvas', '--openbitfun-color-surface-panel', '--openbitfun-color-surface-tertiary',
    ] as const).map(k => over(read(k), scene))];
    const glass = raised.clone();
    glass.alpha = 0.96;
    const materials = [raised, ...['black', 'white'].map(backdrop => over(glass, new Color(backdrop).to('srgb')))];
    // The 84% dark / 88% light chrome glass is the least opaque stock shell.
    const backdrop = scene.luminance > 0.5 ? 'black' : 'white';
    const shell = [chrome, scene].map(base => {
      const layer = base.clone();
      layer.alpha = backdrop === 'black' ? 0.88 : 0.84;
      return over(layer, new Color(backdrop).to('srgb'));
    });
    const rowHosts = [...materials, chrome, scene, ...shell];
    const rowsOn = (hosts: Color[]) => hosts.flatMap(base => ([
      '--openbitfun-color-action-card-background', '--openbitfun-color-action-neutral-surface', '--openbitfun-color-action-neutral-surface-hover',
      '--openbitfun-color-action-neutral-surface-pressed', '--openbitfun-color-selection-surface',
    ] as const).map(k => over(read(k), base)));

    function check(ink: keyof Tokens, backgrounds: Color[], floor = 4.5) {
      const fg = read(ink);
      for (const bg of backgrounds) {
        const ratio = over(fg, bg).contrast(bg, 'WCAG21');
        expect(ratio, `${ink} on ${bg.toString({ format: 'hex' })}`).toBeGreaterThanOrEqual(floor);
      }
    }
    const rows = rowsOn(rowHosts);
    const reading = [...bases, ...materials, ...shell, ...rows];
    for (const ink of [
      '--openbitfun-color-content-primary', '--openbitfun-color-content-secondary', '--openbitfun-color-content-muted',
      '--openbitfun-color-content-caption', '--openbitfun-color-link-default', '--openbitfun-color-link-hover',
      '--openbitfun-color-action-neutral-content', '--openbitfun-color-action-quiet-content', '--openbitfun-component-button-content',
      '--openbitfun-component-button-text-content', '--openbitfun-component-button-text-content-hover',
    ] as const) check(ink, reading);
    check('--openbitfun-color-focus-ring', reading, 3);
    check('--openbitfun-color-border-strong', [...bases, ...materials], 3);
    check('--openbitfun-color-content-muted', rowsOn([...materials, chrome, scene])
      .map(row => over(read('--openbitfun-color-action-neutral-surface-hover'), row)));
    check('--openbitfun-color-key-hint-content', [...rowHosts, ...rows].map(base => over(read('--openbitfun-color-key-hint-background'), base)));
    for (const base of rowHosts) {
      check('--openbitfun-color-field-placeholder', ([
        '--openbitfun-color-field-background', '--openbitfun-color-field-background-hover', '--openbitfun-color-field-group-background',
      ] as const).map(k => over(read(k), base)));
      check('--openbitfun-component-button-content', ([
        '--openbitfun-component-button-fill-background', '--openbitfun-component-button-fill-background-hover',
        '--openbitfun-component-button-fill-background-pressed',
      ] as const).map(k => over(read(k), base)));
    }
    check('--openbitfun-color-action-primary-content', ([
      '--openbitfun-component-button-primary-background', '--openbitfun-component-button-primary-background-hover',
      '--openbitfun-component-button-primary-background-pressed', '--openbitfun-color-action-primary-background',
      '--openbitfun-color-action-primary-hover', '--openbitfun-color-action-primary-pressed',
    ] as const).map(k => over(read(k), raised)));
    check('--openbitfun-color-action-secondary-content', ([
      '--openbitfun-color-action-secondary-background', '--openbitfun-color-action-secondary-hover', '--openbitfun-color-action-secondary-pressed',
    ] as const).map(k => over(read(k), raised)));
  });
});
