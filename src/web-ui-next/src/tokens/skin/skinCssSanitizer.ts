import { parse } from 'postcss';
import { SkinValidationError } from './skinRoles';

const MAX_SKIN_CSS_BYTES = 20_000;

// Allowlisted presentational properties only — no layout, interaction, or asset-bearing rules.
const ALLOWED_PROPERTIES =
  /^(?:background(?:-color|-image)?|color|box-shadow|font-family|font-size|font-weight|letter-spacing|line-height|border(?:-(?:top|left|right|bottom|block(?:-start|-end)?|inline(?:-start|-end)?))?(?:-color|-style|-width|-radius)?|border-(?:top|bottom)-(?:left|right)-radius)$/i;

const ALLOWED_FUNCTIONS =
  /^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix|linear-gradient|radial-gradient|conic-gradient|repeating-linear-gradient|repeating-radial-gradient|repeating-conic-gradient|calc|min|max|clamp)$/i;

const ALLOWED_SELECTOR_CHARS = /^[\w.#:\s>+~-]+$/;
const ALLOWED_PSEUDO = /^(?:hover|focus-visible|focus-within|active|disabled)$/i;

// Reject CSS escapes and control chars before PostCSS parses them.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\\<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function sanitizeSkinCss(css: string, scope = ':root'): string {
  if (new TextEncoder().encode(css).byteLength > MAX_SKIN_CSS_BYTES) {
    throw new SkinValidationError('cssSize', 'css');
  }
  if (UNSAFE_CHARS.test(css)) {
    throw new SkinValidationError('cssUnsafe', 'css');
  }

  let sheet;
  try {
    sheet = parse(css, { from: undefined });
  } catch {
    throw new SkinValidationError('cssSyntax', 'css');
  }

  const rules: string[] = [];
  for (const node of sheet.nodes) {
    if (node.type === 'comment') continue;
    if (node.type !== 'rule') {
      throw new SkinValidationError('cssUnsafe', node.type === 'atrule' ? `@${node.name}` : 'css');
    }

    const selectors = node.selectors.map(selector => {
      const trimmed = selector.trim();
      if (trimmed.toLowerCase() === ':root') return scope;
      if (
        !ALLOWED_SELECTOR_CHARS.test(trimmed) ||
        /^[>+~]/.test(trimmed) ||
        [...trimmed.matchAll(/:([\w-]*)/g)].some(match => !ALLOWED_PSEUDO.test(match[1] ?? ''))
      ) {
        throw new SkinValidationError('cssUnsafe', 'selector');
      }
      return `${scope} ${trimmed}`;
    });

    const declarations: string[] = [];
    for (const declaration of node.nodes) {
      if (declaration.type === 'comment') continue;
      if (declaration.type !== 'decl') {
        throw new SkinValidationError('cssUnsafe', 'css');
      }
      const { prop, value, important } = declaration;
      if (!ALLOWED_PROPERTIES.test(prop) || important || /[;{}@]|\/\*|\*\//.test(value)) {
        throw new SkinValidationError('cssUnsafe', prop);
      }
      for (const match of value.matchAll(/([\w-]+)\s*\(/g)) {
        const fnName = match[1] ?? '';
        if (!ALLOWED_FUNCTIONS.test(fnName)) {
          throw new SkinValidationError('cssUnsafe', fnName);
        }
      }
      declarations.push(`${prop}:${value}`);
    }

    if (declarations.length > 0) {
      rules.push(`${selectors.join(',')}{${declarations.join(';')}}`);
    }
  }

  return rules.join('\n');
}
