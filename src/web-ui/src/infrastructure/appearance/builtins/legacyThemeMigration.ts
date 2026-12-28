import {
  FLINT_PRISM_ALABASTER_ID,
  FLINT_PRISM_CRYSTAL_ID,
  FLINT_PRISM_OBSIDIAN_ID,
  FLINT_PRISM_WARM_ID,
  type PrismAppearanceId,
  type PrismTemperature,
} from './prismPalettes';

/**
 * 已下线的旧版官方内置主题到 4 套 Prism 官方主题的平滑迁移映射表。
 * 仅覆盖已下线的内置主题 ID；`system`、现役 Prism ID 与用户自定义外部皮肤包保持原样。
 */
export const LEGACY_BUILTIN_THEME_MIGRATION: Readonly<Record<string, PrismAppearanceId>> = Object.freeze({
  // Flint 经典双主题合并
  'flint-paper': FLINT_PRISM_ALABASTER_ID,
  'flint-obsidian': FLINT_PRISM_WARM_ID,

  // BitFun 遗留浅色系（冷浅 / 暖浅）
  'openbitfun-light': FLINT_PRISM_CRYSTAL_ID,
  'openbitfun-monochrome': FLINT_PRISM_CRYSTAL_ID,
  'openbitfun-china-style': FLINT_PRISM_ALABASTER_ID,

  // BitFun 遗留暗色系（冷暗 / 暖暗）
  'openbitfun-dark': FLINT_PRISM_OBSIDIAN_ID,
  'openbitfun-slate': FLINT_PRISM_OBSIDIAN_ID,
  'openbitfun-midnight': FLINT_PRISM_OBSIDIAN_ID,
  'openbitfun-cyber': FLINT_PRISM_OBSIDIAN_ID,
  'openbitfun-tokyo-night': FLINT_PRISM_OBSIDIAN_ID,
  'openbitfun-china-night': FLINT_PRISM_WARM_ID,
});

export function isLegacyBuiltinAppearanceId(id: string | null | undefined): boolean {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(LEGACY_BUILTIN_THEME_MIGRATION, id);
}

/**
 * 将已下线的旧内置主题 ID 映射为对应的 Prism 官方主题 ID。
 * 非遗留 ID（`system`、4 套 Prism、自定义皮肤包等）原样返回。
 */
export function migrateLegacyAppearanceId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return trimmed;
  return isLegacyBuiltinAppearanceId(trimmed)
    ? LEGACY_BUILTIN_THEME_MIGRATION[trimmed]
    : trimmed;
}

/**
 * 从遗留内置主题 ID 推断用户偏好的色温（暖色 / 冷色）。
 * 若输入不是已知遗留 ID 则返回 null。
 */
export function inferLegacyTemperature(id: string | null | undefined): PrismTemperature | null {
  if (!isLegacyBuiltinAppearanceId(id)) return null;
  const migrated = LEGACY_BUILTIN_THEME_MIGRATION[id as string];
  if (migrated === FLINT_PRISM_WARM_ID || migrated === FLINT_PRISM_ALABASTER_ID) return 'warm';
  return 'cool';
}
