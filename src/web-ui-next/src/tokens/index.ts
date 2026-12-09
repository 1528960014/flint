export {
  LEGACY_BOOTSTRAP_CSS_MIRROR,
  SKIN_ROLES,
  SKIN_ROLE_CSS_VARS,
  SkinValidationError,
  type AppearanceMode,
  type FlintSkin,
  type ParsedSkin,
  type SkinColors,
  type SkinFormat,
  type SkinOverrides,
  type SkinRole,
  type SkinValidationCode,
} from './skin/skinRoles';

export {
  BUILTIN_SKINS,
  BUILTIN_SKIN_COLORS,
  FLINT_OBSIDIAN_COLORS,
  FLINT_OBSIDIAN_ID,
  FLINT_OBSIDIAN_SKIN,
  FLINT_PAPER_COLORS,
  FLINT_PAPER_ID,
  FLINT_PAPER_SKIN,
} from './skin/builtinSkins';

export { sanitizeSkinCss } from './skin/skinCssSanitizer';
export { MAX_SKIN_BYTES, parseSkin, resolveSkinColors, resolveSkinMode } from './skin/skinParser';
export {
  projectSkinToDocument,
  readBootstrapAppearanceSnapshot,
  type BootstrapAppearanceSnapshot,
  type ProjectSkinResult,
} from './skin/skinProjector';
