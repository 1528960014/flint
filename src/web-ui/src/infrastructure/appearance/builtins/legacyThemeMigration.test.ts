import { describe, expect, it } from 'vitest';
import {
  FLINT_PRISM_ALABASTER_ID,
  FLINT_PRISM_CRYSTAL_ID,
  FLINT_PRISM_OBSIDIAN_ID,
  FLINT_PRISM_WARM_ID,
  PRISM_APPEARANCE_IDS,
  getPairedPrismAppearanceId,
  getPrismTemperature,
} from './prismPalettes';
import {
  LEGACY_BUILTIN_THEME_MIGRATION,
  inferLegacyTemperature,
  isLegacyBuiltinAppearanceId,
  migrateLegacyAppearanceId,
} from './legacyThemeMigration';
import { builtinAppearanceCatalog, getBuiltinAppearance } from './catalog';

describe('legacy builtin theme migration & 4-theme consolidation', () => {
  it('exposes strictly the 4 official Prism themes in the builtin catalog', () => {
    expect(builtinAppearanceCatalog.map(entry => entry.id)).toEqual([...PRISM_APPEARANCE_IDS]);
    expect(builtinAppearanceCatalog).toHaveLength(4);
    for (const retiredId of Object.keys(LEGACY_BUILTIN_THEME_MIGRATION)) {
      expect(getBuiltinAppearance(retiredId), `${retiredId} should be retired`).toBeNull();
    }
  });

  it('maps every retired builtin theme to its corresponding Prism official theme', () => {
    expect(migrateLegacyAppearanceId('flint-paper')).toBe(FLINT_PRISM_ALABASTER_ID);
    expect(migrateLegacyAppearanceId('flint-obsidian')).toBe(FLINT_PRISM_WARM_ID);

    expect(migrateLegacyAppearanceId('openbitfun-light')).toBe(FLINT_PRISM_CRYSTAL_ID);
    expect(migrateLegacyAppearanceId('openbitfun-monochrome')).toBe(FLINT_PRISM_CRYSTAL_ID);
    expect(migrateLegacyAppearanceId('openbitfun-china-style')).toBe(FLINT_PRISM_ALABASTER_ID);

    expect(migrateLegacyAppearanceId('openbitfun-dark')).toBe(FLINT_PRISM_OBSIDIAN_ID);
    expect(migrateLegacyAppearanceId('openbitfun-slate')).toBe(FLINT_PRISM_OBSIDIAN_ID);
    expect(migrateLegacyAppearanceId('openbitfun-midnight')).toBe(FLINT_PRISM_OBSIDIAN_ID);
    expect(migrateLegacyAppearanceId('openbitfun-cyber')).toBe(FLINT_PRISM_OBSIDIAN_ID);
    expect(migrateLegacyAppearanceId('openbitfun-tokyo-night')).toBe(FLINT_PRISM_OBSIDIAN_ID);
    expect(migrateLegacyAppearanceId('openbitfun-china-night')).toBe(FLINT_PRISM_WARM_ID);

    for (const [legacyId, targetId] of Object.entries(LEGACY_BUILTIN_THEME_MIGRATION)) {
      expect(isLegacyBuiltinAppearanceId(legacyId)).toBe(true);
      expect(getBuiltinAppearance(targetId), `${legacyId} -> ${targetId} must exist`).not.toBeNull();
      expect(migrateLegacyAppearanceId(targetId)).toBe(targetId);
    }
  });

  it('leaves system, current Prism IDs, and custom/external skin IDs untouched', () => {
    for (const id of [
      'system',
      ...PRISM_APPEARANCE_IDS,
      'flint-skin.custom-123',
      'sample.local',
      'community.nord',
    ]) {
      expect(isLegacyBuiltinAppearanceId(id)).toBe(false);
      expect(migrateLegacyAppearanceId(id)).toBe(id);
    }
  });

  it('infers color temperature for legacy themes and pairs dark/light within the same temperature', () => {
    expect(inferLegacyTemperature('flint-paper')).toBe('warm');
    expect(inferLegacyTemperature('flint-obsidian')).toBe('warm');
    expect(inferLegacyTemperature('openbitfun-china-style')).toBe('warm');
    expect(inferLegacyTemperature('openbitfun-china-night')).toBe('warm');
    expect(inferLegacyTemperature('openbitfun-light')).toBe('cool');
    expect(inferLegacyTemperature('openbitfun-dark')).toBe('cool');
    expect(inferLegacyTemperature('custom.skin')).toBeNull();

    expect(getPrismTemperature(FLINT_PRISM_OBSIDIAN_ID)).toBe('cool');
    expect(getPrismTemperature(FLINT_PRISM_CRYSTAL_ID)).toBe('cool');
    expect(getPrismTemperature(FLINT_PRISM_WARM_ID)).toBe('warm');
    expect(getPrismTemperature(FLINT_PRISM_ALABASTER_ID)).toBe('warm');

    expect(getPairedPrismAppearanceId('cool', 'light')).toBe(FLINT_PRISM_CRYSTAL_ID);
    expect(getPairedPrismAppearanceId('cool', 'dark')).toBe(FLINT_PRISM_OBSIDIAN_ID);
    expect(getPairedPrismAppearanceId('warm', 'light')).toBe(FLINT_PRISM_ALABASTER_ID);
    expect(getPairedPrismAppearanceId('warm', 'dark')).toBe(FLINT_PRISM_WARM_ID);
  });

  it('guards against Object prototype property lookups', () => {
    for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty']) {
      expect(isLegacyBuiltinAppearanceId(protoKey)).toBe(false);
      expect(migrateLegacyAppearanceId(protoKey)).toBe(protoKey);
      expect(inferLegacyTemperature(protoKey)).toBeNull();
    }
  });
});
