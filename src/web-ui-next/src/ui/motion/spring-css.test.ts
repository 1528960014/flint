// @vitest-environment node
import { readFileSync } from 'node:fs';
import postcss, { type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';
import { springPresets } from './presets';

const css = (file: string) => postcss.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const tokens = css('../../tokens/motion.css');

describe('Arc motion tokens', () => {
  it.each(Object.entries(springPresets))('%s: CSS samples the physical spring and respects both reduce switches', (name, preset) => {
    const key = '--flint-spring-' + name;
    const omega = Math.sqrt(preset.stiffness / preset.mass);
    const decay = preset.damping / (2 * preset.mass);
    const damped = Math.sqrt(omega * omega - decay * decay);
    const ms = Math.ceil(100 * Math.log(100 * omega / damped) / decay) * 10;
    expect(Math.exp(-Math.PI * decay / damped)).toBeLessThanOrEqual(0.06);

    const durations: string[] = [], curves: string[] = [];
    tokens.walkDecls(key + '-duration', decl => {
      const rule = decl.parent as Rule;
      durations.push(rule.selector + ':' + (rule.parent?.type === 'atrule' ? rule.parent.params : '') + ':' + decl.value);
    });
    expect(durations).toEqual(expect.arrayContaining([
      ':root::' + ms + 'ms', ':root[data-flint-reduced-motion="reduce"]::0ms',
      ':root:(prefers-reduced-motion: reduce):0ms',
    ]));
    tokens.walkDecls(key, decl => { curves.push(decl.value); });
    expect(curves[0]).toMatch(/^var\(--flint-ease-/); // Older CSS engines still get a usable curve.
    const values = curves[1]?.match(/^linear\((.*)\)$/)?.[1]?.split(',').map(Number) ?? [];
    expect(values).toHaveLength(17);
    for (const [i, sample] of values.entries()) {
      const t = i / 16 * ms / 1000;
      const position = 1 - Math.exp(-decay * t) * (Math.cos(damped * t) + decay / damped * Math.sin(damped * t));
      expect(sample).toBeCloseTo(i === 16 ? 1 : position, 3);
    }
  });

  it('animates only composited properties, including the compatible legacy recipes', () => {
    for (const sheet of [tokens, css('./desktop-motion.css')]) {
      sheet.walkAtRules('keyframes', animation => {
        animation.walkDecls(decl => { expect(['transform', 'opacity', 'filter']).toContain(decl.prop); });
      });
      sheet.walkDecls(/^(transition|transition-property)$/, decl => {
        for (const match of decl.value.matchAll(/(?:^|,)\s*([\w-]+)/g)) {
          expect(['transform', 'opacity', 'filter']).toContain(match[1]);
        }
      });
    }
  });
});
