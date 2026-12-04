export { openBitFunDarkPalette } from './dark';
export { openBitFunLightPalette } from './light';
export { openBitFunMonochromePalette } from './monochrome';
export { openBitFunMidnightPalette } from './midnight';
export { openBitFunChinaStylePalette } from './chinaStyle';
export { openBitFunChinaNightPalette } from './chinaNight';
export { openBitFunCyberPalette } from './cyber';
export { openBitFunSlatePalette } from './slate';
export { openBitFunTokyoNightPalette } from './tokyoNight';

export {
  FLINT_PRISM_ALABASTER_ID,
  FLINT_PRISM_CRYSTAL_ID,
  FLINT_PRISM_OBSIDIAN_ID,
  FLINT_PRISM_WARM_ID,
  PRISM_APPEARANCE_IDS,
  flintPrismAlabasterPalette,
  flintPrismCrystalPalette,
  flintPrismObsidianPalette,
  flintPrismWarmPalette,
  isPrismAppearanceId,
  prismAppearancePalettes,
} from './prismPalettes';

import { openBitFunDarkPalette } from './dark';
import { openBitFunLightPalette } from './light';
import { openBitFunMonochromePalette } from './monochrome';
import { openBitFunMidnightPalette } from './midnight';
import { openBitFunChinaStylePalette } from './chinaStyle';
import { openBitFunChinaNightPalette } from './chinaNight';
import { openBitFunCyberPalette } from './cyber';
import { openBitFunSlatePalette } from './slate';
import { openBitFunTokyoNightPalette } from './tokyoNight';
import { flintColors } from './flintColors';
import { createFlintPalette, FLINT_OBSIDIAN_ID, FLINT_PAPER_ID } from './flintPalette';
import { prismAppearancePalettes } from './prismPalettes';
import type { AppearancePalette, AppearancePaletteId } from './AppearancePalette';

export const DEFAULT_LIGHT_APPEARANCE_ID: AppearancePaletteId = FLINT_PAPER_ID;
export const DEFAULT_DARK_APPEARANCE_ID: AppearancePaletteId = FLINT_OBSIDIAN_ID;

export const builtinAppearancePalettes: readonly AppearancePalette[] = Object.freeze([
  createFlintPalette(FLINT_PAPER_ID, 'Flint Paper', 'light', flintColors.light),
  createFlintPalette(FLINT_OBSIDIAN_ID, 'Flint Obsidian', 'dark', flintColors.dark),
  ...prismAppearancePalettes,
  openBitFunLightPalette,
  openBitFunMonochromePalette,
  openBitFunSlatePalette,
  openBitFunDarkPalette,
  openBitFunMidnightPalette,
  openBitFunChinaStylePalette,
  openBitFunChinaNightPalette,
  openBitFunCyberPalette,
  openBitFunTokyoNightPalette,
]);
