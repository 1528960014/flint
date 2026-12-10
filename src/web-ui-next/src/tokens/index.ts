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

export { PRISM_SKINS } from './skin/prismSkins';
export { sanitizeSkinCss } from './skin/skinCssSanitizer';
export { MAX_SKIN_BYTES, parseSkin, resolveSkinColors, resolveSkinMode } from './skin/skinParser';
export {
  projectSkinToDocument,
  readBootstrapAppearanceSnapshot,
  type BootstrapAppearanceSnapshot,
  type ProjectSkinResult,
} from './skin/skinProjector';

/** Only for built-in navigation copy imported from a shared catalog. Do not
 * normalize user titles, paths, code, or transcript snippets. */
export const compactUiLabel = (label: string) => label.replace(
  /(?<=\p{Script=Han}) +(?=[A-Za-z0-9])|(?<=[A-Za-z0-9]) +(?=\p{Script=Han})/gu, '',
);

/** Static space colour is separate from skin/command/status inks. The caller
 * can pass its stored colour, or just a stable workspace ID. Never turn an
 * imported name/path/CSS expression into an executable CSS value. */
const spaceRoles = ['accent', 'info', 'success', 'warning'] as const;
export type SpaceThemeStyle = import('react').CSSProperties & { '--flint-space-accent': string };

export function spaceThemeStyle(id?: string | null, color?: unknown): SpaceThemeStyle {
  if (typeof color === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color)) {
    return { '--flint-space-accent': color };
  }
  let hash = 0;
  for (const letter of id ?? '') hash = (Math.imul(hash, 31) + letter.codePointAt(0)!) >>> 0;
  return { '--flint-space-accent': `var(--flint-${spaceRoles[hash % spaceRoles.length]})` };
}
