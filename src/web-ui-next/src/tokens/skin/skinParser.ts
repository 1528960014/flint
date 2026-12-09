import Color from 'colorjs.io';
import { BUILTIN_SKIN_COLORS } from './builtinSkins';
import { sanitizeSkinCss } from './skinCssSanitizer';
import {
  SKIN_ROLES,
  SkinValidationError,
  type AppearanceMode,
  type FlintSkin,
  type ParsedSkin,
  type SkinColors,
  type SkinOverrides,
  type SkinRole,
} from './skinRoles';

export const MAX_SKIN_BYTES = 512 * 1024;
const KNOWN_ROLES = new Set<string>(SKIN_ROLES);

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inspectColor(input: unknown, path: string): { source: string; hex: string } {
  if (
    typeof input !== 'string' ||
    input.length > 512 ||
    /[;{}<>\\]|\b(?:var|env|attr)\s*\(/i.test(input)
  ) {
    throw new SkinValidationError('color', path);
  }
  const source = input.trim();
  try {
    const hex = new Color(source).to('srgb').toString({ format: 'hex', collapse: false });
    if (/^#[a-f\d]{6}(?:[a-f\d]{2})?$/i.test(hex)) {
      return { source, hex };
    }
  } catch {
    // Fall through to CSS.supports check in browser environments if available.
  }

  if (
    typeof document !== 'undefined' &&
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('color', source) &&
    !/\b(?:inherit|initial|unset|revert(?:-layer)?|currentcolor|light-dark)\b/i.test(source)
  ) {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.fillStyle = 'black';
      ctx.fillStyle = source;
      const first = ctx.fillStyle;
      ctx.fillStyle = 'white';
      ctx.fillStyle = source;
      if (ctx.fillStyle === first) {
        ctx.fillRect(0, 0, 1, 1);
        const rgba = [...ctx.getImageData(0, 0, 1, 1).data];
        if (rgba[3] === 255) rgba.pop();
        const hex = `#${rgba.map(channel => channel.toString(16).padStart(2, '0')).join('')}`;
        return { source, hex };
      }
    }
  }

  throw new SkinValidationError('color', path);
}

function parseOverrides(value: unknown, path: string): SkinOverrides {
  if (!isPlainObject(value)) {
    throw new SkinValidationError('field', path);
  }
  const result: SkinOverrides = {};
  for (const [key, color] of Object.entries(value)) {
    if (!KNOWN_ROLES.has(key)) {
      throw new SkinValidationError('field', `${path}.${key}`);
    }
    result[key as SkinRole] = inspectColor(color, `${path}.${key}`).source;
  }
  return result;
}

function validateFlintSkin(value: JsonObject): FlintSkin {
  if (value.schema !== 'flint.skin' || value.version !== 1) {
    throw new SkinValidationError('field', 'schema / version');
  }
  if (
    typeof value.name !== 'string' ||
    !value.name.trim() ||
    value.name.length > 80 ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f]/.test(value.name)
  ) {
    throw new SkinValidationError('field', 'name');
  }
  if (value.appearance !== 'light' && value.appearance !== 'dark') {
    throw new SkinValidationError('field', 'appearance');
  }

  const result: FlintSkin = {
    schema: 'flint.skin',
    version: 1,
    name: value.name.trim(),
    appearance: value.appearance,
    colors: parseOverrides(value.colors, 'colors'),
  };

  if (value.variants !== undefined) {
    if (!isPlainObject(value.variants)) {
      throw new SkinValidationError('field', 'variants');
    }
    result.variants = {};
    for (const [mode, palette] of Object.entries(value.variants)) {
      if (mode !== 'dark' && mode !== 'light') {
        throw new SkinValidationError('field', `variants.${mode}`);
      }
      result.variants[mode] = parseOverrides(palette, `variants.${mode}`);
    }
  }

  if (value.css !== undefined) {
    if (typeof value.css !== 'string') {
      throw new SkinValidationError('field', 'css');
    }
    sanitizeSkinCss(value.css);
    result.css = value.css;
  }

  return result;
}

const T3_MAPPING: Partial<Record<SkinRole, readonly string[]>> = {
  sidebar: ['sidebar', 'chrome'],
  surfaceElevated: ['surfaceRaised', 'surfaceOverlay'],
  borderStrong: ['toolbarBorder', 'sidebarBorder', 'focus'],
  userMessageSurface: ['messageSurface'],
  messageSurface: ['canvas'],
  codeBorder: ['border'],
  selection: ['terminalSelection', 'sidebarRowSelected'],
  danger: ['errorForeground', 'error'],
  warning: ['warningForeground', 'warning'],
  info: ['updateForeground', 'update'],
};

const VSCODE_MAPPING: Record<SkinRole, readonly string[]> = {
  canvas: ['editor.background', 'workbench.background'],
  sidebar: ['sideBar.background', 'activityBar.background'],
  surface: ['panel.background', 'editorWidget.background'],
  surfaceElevated: ['editorHoverWidget.background', 'quickInput.background'],
  text: ['editor.foreground', 'foreground'],
  textMuted: ['descriptionForeground', 'sideBar.foreground'],
  border: ['sideBar.border', 'panel.border', 'widget.border'],
  borderStrong: ['contrastBorder', 'focusBorder'],
  accent: ['button.background', 'focusBorder', 'textLink.foreground'],
  accentForeground: ['button.foreground'],
  messageSurface: ['editor.background'],
  userMessageSurface: ['chat.requestBackground', 'input.background'],
  codeBackground: ['textCodeBlock.background', 'editor.background'],
  codeBorder: ['editorWidget.border', 'widget.border'],
  terminalBackground: ['terminal.background', 'editor.background'],
  terminalForeground: ['terminal.foreground', 'editor.foreground'],
  selection: ['editor.selectionBackground', 'selection.background'],
  success: ['editorGutter.addedBackground', 'terminal.ansiGreen'],
  warning: ['editorWarning.foreground', 'list.warningForeground'],
  danger: ['errorForeground', 'editorError.foreground'],
  info: ['editorInfo.foreground', 'textLink.foreground'],
};

function projectForeignColors(
  colors: JsonObject,
  mapping: Partial<Record<SkinRole, readonly string[]>>,
  fallbackToRoleName = false,
): SkinOverrides {
  const result: SkinOverrides = {};
  for (const role of SKIN_ROLES) {
    const keys = mapping[role] ?? (fallbackToRoleName ? [role] : []);
    for (const key of keys) {
      if (
        !Object.prototype.hasOwnProperty.call(colors, key) ||
        colors[key] === undefined ||
        colors[key] === null
      ) {
        continue;
      }
      result[role] = inspectColor(colors[key], `colors.${key}`).source;
      break;
    }
  }
  return result;
}

function convertT3Skin(value: JsonObject, fallbackName: string): FlintSkin {
  const baseColors = projectForeignColors(
    {
      canvas: value.canvas,
      accent: value.accent,
      ...(isPlainObject(value.colors) ? value.colors : {}),
    },
    T3_MAPPING,
    true,
  );
  const variants: Record<string, SkinOverrides> = {};
  if (isPlainObject(value.variants)) {
    for (const [mode, palette] of Object.entries(value.variants)) {
      if (!isPlainObject(palette)) {
        throw new SkinValidationError('field', `variants.${mode}`);
      }
      variants[mode] = projectForeignColors(palette, T3_MAPPING, true);
    }
  }
  return validateFlintSkin({
    schema: 'flint.skin',
    version: 1,
    name: value.name ?? fallbackName,
    appearance: value.appearance,
    colors: baseColors,
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
  });
}

function convertVsCodeTheme(value: JsonObject, colors: JsonObject, fallbackName: string): FlintSkin {
  const projected = projectForeignColors(colors, VSCODE_MAPPING, false);
  if (Object.keys(projected).length === 0) {
    throw new SkinValidationError('field', 'colors');
  }
  const lightTypes = ['light', 'vs', 'hcLight', 'hc-light'];
  const darkTypes = ['dark', 'vs-dark', 'hc', 'hc-black'];
  const canvas = projected.canvas;
  const inferred: AppearanceMode =
    canvas && new Color(inspectColor(canvas, 'colors.editor.background').hex).luminance >= 0.4
      ? 'light'
      : 'dark';
  const rawType = String(value.type ?? '');
  const appearance: AppearanceMode = lightTypes.includes(rawType)
    ? 'light'
    : darkTypes.includes(rawType)
      ? 'dark'
      : inferred;

  return validateFlintSkin({
    schema: 'flint.skin',
    version: 1,
    name: value.name ?? fallbackName,
    appearance,
    colors: projected,
  });
}

export function parseSkin(source: string, fallbackName = 'VS Code'): ParsedSkin {
  if (new TextEncoder().encode(source).byteLength > MAX_SKIN_BYTES) {
    throw new SkinValidationError('size');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    throw new SkinValidationError('json');
  }
  if (!isPlainObject(parsed)) {
    throw new SkinValidationError('format');
  }
  if (parsed.schema === 'flint.skin') {
    return { skin: validateFlintSkin(parsed), format: 'flint' };
  }
  if (parsed.version === 1 && (parsed.appearance === 'dark' || parsed.appearance === 'light')) {
    return { skin: convertT3Skin(parsed, fallbackName), format: 't3' };
  }
  if (isPlainObject(parsed.colors)) {
    return { skin: convertVsCodeTheme(parsed, parsed.colors, fallbackName), format: 'vscode' };
  }
  throw new SkinValidationError('format');
}

export function resolveSkinMode(skin: FlintSkin, systemMode: AppearanceMode): AppearanceMode {
  return skin.variants?.[systemMode] ? systemMode : skin.appearance;
}

export function resolveSkinColors(skin: FlintSkin, mode: AppearanceMode): SkinColors {
  const resolved: SkinColors = { ...BUILTIN_SKIN_COLORS[mode] };
  const overrides: SkinOverrides = {
    ...(skin.appearance === mode ? skin.colors : {}),
    ...skin.variants?.[mode],
  };
  for (const role of SKIN_ROLES) {
    const candidate = overrides[role];
    if (candidate !== undefined) {
      resolved[role] = inspectColor(candidate, role).hex;
    }
  }
  return resolved;
}
