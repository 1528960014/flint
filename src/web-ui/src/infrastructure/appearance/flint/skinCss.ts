import { parse } from 'postcss';
import { SkinValidationError } from './skinTypes';

// No layout, interaction, generated content, custom properties or asset-bearing declarations.
const properties = /^(?:background(?:-color|-image)?|color|box-shadow|font-family|font-size|font-weight|letter-spacing|line-height|border(?:-(?:top|left|right|bottom|block(?:-start|-end)?|inline(?:-start|-end)?))?(?:-color|-style|-width|-radius)?|border-(?:top|bottom)-(?:left|right)-radius)$/i;
const functions = /^(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix|linear-gradient|radial-gradient|conic-gradient|repeating-linear-gradient|repeating-radial-gradient|repeating-conic-gradient|calc|min|max|clamp)$/i;
const selectorCharacters = /^[\w.#:\s>+~-]+$/;
const allowedPseudo = /^(?:hover|focus-visible|focus-within|active|disabled)$/i;
// Reject CSS escapes and controls before PostCSS or the browser can normalize them.
// eslint-disable-next-line no-control-regex
const unsafe = /[\\<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function sanitizeSkinCss(css: string, scope = ':root'): string {
  if (new TextEncoder().encode(css).byteLength > 20_000) throw new SkinValidationError('cssSize', 'css');
  if (unsafe.test(css)) throw new SkinValidationError('cssUnsafe', 'css');
  let sheet;
  try {
    sheet = parse(css, { from: undefined });
  } catch {
    throw new SkinValidationError('cssSyntax', 'css');
  }
  const rules: string[] = [];
  for (const node of sheet.nodes) {
    if (node.type === 'comment') continue;
    if (node.type !== 'rule') throw new SkinValidationError('cssUnsafe', node.type === 'atrule' ? `@${node.name}` : 'css');
    const selectors = node.selectors.map(selector => {
      const trimmed = selector.trim();
      if (trimmed.toLowerCase() === ':root') return scope;
      if (!selectorCharacters.test(trimmed) || /^[>+~]/.test(trimmed)
        || [...trimmed.matchAll(/:([\w-]*)/g)].some(match => !allowedPseudo.test(match[1]))) {
        throw new SkinValidationError('cssUnsafe', 'selector');
      }
      return `${scope} ${trimmed}`;
    });
    const declarations: string[] = [];
    for (const declaration of node.nodes) {
      if (declaration.type === 'comment') continue;
      if (declaration.type !== 'decl') throw new SkinValidationError('cssUnsafe', 'css');
      const { prop, value, important } = declaration;
      if (!properties.test(prop) || important || /[;{}@]|\/\*|\*\//.test(value)) {
        throw new SkinValidationError('cssUnsafe', prop);
      }
      // Every function must match the allowlist, including nested calls. No substitution.
      for (const match of value.matchAll(/([\w-]+)\s*\(/g)) {
        if (!functions.test(match[1])) throw new SkinValidationError('cssUnsafe', match[1]);
      }
      declarations.push(`${prop}:${value}`);
    }
    if (declarations.length) rules.push(`${selectors.join(',')}{${declarations.join(';')}}`);
  }
  return rules.join('\n');
}
