export {
  FLINT_PRISM_ALABASTER_ID,
  FLINT_PRISM_CRYSTAL_ID,
  FLINT_PRISM_OBSIDIAN_ID,
  FLINT_PRISM_WARM_ID,
  PRISM_APPEARANCE_IDS,
  PRISM_TEMPERATURE_PAIRS,
  flintPrismAlabasterPalette,
  flintPrismCrystalPalette,
  flintPrismObsidianPalette,
  flintPrismWarmPalette,
  getPairedPrismAppearanceId,
  getPrismTemperature,
  isPrismAppearanceId,
  prismAppearancePalettes,
  type PrismAppearanceId,
  type PrismTemperature,
} from './prismPalettes';

export {
  LEGACY_BUILTIN_THEME_MIGRATION,
  inferLegacyTemperature,
  isLegacyBuiltinAppearanceId,
  migrateLegacyAppearanceId,
} from './legacyThemeMigration';

import {
  FLINT_PRISM_ALABASTER_ID,
  FLINT_PRISM_WARM_ID,
  prismAppearancePalettes,
} from './prismPalettes';
import type { AppearancePalette, AppearancePaletteId } from './AppearancePalette';

// 官方默认明/暗主题统一收束到 Prism 暖色组（合并原 flint-paper / flint-obsidian）
export const DEFAULT_LIGHT_APPEARANCE_ID: AppearancePaletteId = FLINT_PRISM_ALABASTER_ID;
export const DEFAULT_DARK_APPEARANCE_ID: AppearancePaletteId = FLINT_PRISM_WARM_ID;

// 官方内置目录仅保留 4 套 Prism 主题家族（2×2：冷/暖 × 暗/浅）
export const builtinAppearancePalettes: readonly AppearancePalette[] = Object.freeze([
  ...prismAppearancePalettes,
]);
