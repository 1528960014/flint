// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ParametricThemeApplier,
  computeThemeHash,
  generateParametricTheme,
  type ThemeSeedParams,
} from './parametricThemeEngine';
import { UndoManager } from '@/infrastructure/interaction';

describe('Wave 6: Parametric HSL theme generator, themeHash deduplication & undoable apply', () => {
  let applier: ParametricThemeApplier;

  beforeEach(() => {
    applier = new ParametricThemeApplier();
    document.documentElement.removeAttribute('style');
  });

  afterEach(() => {
    applier.resetForTests();
    document.documentElement.removeAttribute('style');
  });

  it('derives basePalette from HSL seed while keeping semanticPalette hue-invariant', () => {
    const amber = generateParametricTheme({
      id: 'amber-dark',
      primaryHueDegrees: 34,
      primarySaturation: 78,
      mode: 'dark',
    });
    const violet = generateParametricTheme({
      id: 'violet-dark',
      primaryHueDegrees: 268,
      primarySaturation: 72,
      mode: 'dark',
    });

    expect(amber.ok).toBe(true);
    expect(violet.ok).toBe(true);
    if (amber.ok && violet.ok) {
      expect(amber.palette.basePalette['--flint-palette-accent']).not.toBe(
        violet.palette.basePalette['--flint-palette-accent'],
      );
      // Semantic danger/success colors stay stable across skins
      expect(amber.palette.semanticPalette['--flint-semantic-danger']).toBe(
        violet.palette.semanticPalette['--flint-semantic-danger'],
      );
      expect(amber.palette.semanticPalette['--flint-semantic-success']).toBe(
        violet.palette.semanticPalette['--flint-semantic-success'],
      );
    }
  });

  it('returns failedToGeneratePalette cleanly on invalid seeds', () => {
    const bad = generateParametricTheme({
      id: 'broken',
      primaryHueDegrees: Number.NaN,
      primarySaturation: 50,
      mode: 'dark',
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.reason).toBe('failedToGeneratePalette');
    }
  });

  it('skips redundant DOM updates via windowThemeHash and supports undo/redo theme switch', async () => {
    const undoManager = new UndoManager();
    const seedA: ThemeSeedParams = {
      id: 'crystal-light',
      primaryHueDegrees: 215,
      primarySaturation: 76,
      mode: 'light',
    };
    const seedB: ThemeSeedParams = {
      id: 'ember-dark',
      primaryHueDegrees: 24,
      primarySaturation: 84,
      mode: 'dark',
    };

    const r1 = applier.apply(seedA, { undoManager, recordUndo: true });
    expect(r1.applied).toBe(true);
    expect(r1.themeHash).toBe(computeThemeHash(seedA));

    // Re-applying identical parameters is skipped via hash check
    const rDup = applier.apply({ ...seedA }, { undoManager, recordUndo: true });
    expect(rDup.applied).toBe(false);
    expect(rDup.skipped).toBe(true);

    const r2 = applier.apply(seedB, { undoManager, recordUndo: true });
    expect(r2.applied).toBe(true);
    expect(document.documentElement.style.getPropertyValue('--flint-surface-canvas')).toContain('10%');

    // Undo restores seedA cleanly
    expect(await undoManager.undo()).toBe(true);
    expect(applier.getActiveThemeHash()).toBe(computeThemeHash(seedA));
    expect(document.documentElement.style.getPropertyValue('--flint-surface-canvas')).toContain('98%');

    // Redo reapplies seedB cleanly
    expect(await undoManager.redo()).toBe(true);
    expect(applier.getActiveThemeHash()).toBe(computeThemeHash(seedB));
  });
});
