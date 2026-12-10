// @vitest-environment node
import { readFileSync } from 'node:fs';
import postcss, { type AtRule, type Node, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const sheet = postcss.parse(readFileSync(new URL('./desktop-motion.css', import.meta.url), 'utf8'));

describe('CSS motion contract', () => {
  it('opts into movement only when both system and app allow it', () => {
    const animated = new Set<string>();
    sheet.walkDecls(/^(animation|transition|transition-property)$/, decl => {
      const rules: string[] = [], media: string[] = [];
      for (let node: Node | undefined = decl.parent; node; node = node.parent) {
        if (node.type === 'atrule' && (node as AtRule).name === 'media') media.push((node as AtRule).params);
        if (node.type === 'rule') rules.push((node as Rule).selector);
      }
      expect(media).toContain('(prefers-reduced-motion: no-preference)');
      expect(rules).toContain(':root:not([data-flint-reduced-motion="reduce"])');
      animated.add(rules[0]!);
    });
    expect([...animated]).toEqual(expect.arrayContaining([
      '.flint-disclosure-panel', '.flint-sliding-pill', '.flint-card-highlight::after',
      '[data-slot="text-shimmer-light"][data-running]',
      '[data-slot="text-shimmer-light"][data-running] > [data-slot="text-shimmer-ink"]',
      '[data-slot="border-beam"]:focus-within > [data-slot="border-beam-track"]::after',
      '.flint-enter[data-variant="surface"]',
    ]));
  });

  it('allows only bounded sweeps, no permanent compositor promotion or all-property transitions', () => {
    sheet.walkDecls(decl => {
      expect(decl.prop).not.toBe('will-change');
      if (decl.prop === 'animation') expect(decl.value).not.toContain('infinite');
      if (decl.prop.startsWith('transition')) expect(decl.value).not.toMatch(/\ball\b/);
    });
    const animations: string[] = [];
    sheet.walkDecls('animation', decl => { animations.push(decl.value); });
    expect(animations).toContain('flint-edge-sweep 360ms ease-out 1');
    expect(animations).toContain('flint-label-sweep 1200ms ease-in-out 2');
  });
});
