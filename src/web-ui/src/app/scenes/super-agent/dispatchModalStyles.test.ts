import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Regression guard for the disconnected DispatchMissionModal styles: every
// sa2-* class (and the legacy sa-pill) used by the modal must have a selector
// in SuperAgentScene.scss, and none may reintroduce hardcoded colors.
describe('DispatchMissionModal styles', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const modal = readFileSync(resolve(here, 'DispatchMissionModal.tsx'), 'utf8');
  const scss = readFileSync(resolve(here, 'SuperAgentScene.scss'), 'utf8');

  it('defines every class used by the modal in the scene stylesheet', () => {
    const used = new Set<string>();
    for (const match of modal.matchAll(/\b(sa2-[a-z0-9_-]+|sa-pill)\b/g)) {
      used.add(match[1]);
    }
    expect(used.size).toBeGreaterThan(10);
    const missing = [...used].filter((cls) => !scss.includes(`.${cls}`));
    expect(missing).toEqual([]);
  });

  it('was written against semantic design tokens (no hardcoded colors)', () => {
    const modalBlock = scss.slice(scss.indexOf('.sa2-modal-form'));
    expect(modalBlock).not.toContain('#');
    expect(modalBlock).not.toMatch(/\brgb(a)?\(/);
    expect(modalBlock).not.toMatch(/\bhsl(a)?\(/);
  });
});
