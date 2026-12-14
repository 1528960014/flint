import Color from 'colorjs.io';
import { flintColors } from '../builtins/flintColors';
import type { AppearanceMode } from '../types';
import { sanitizeSkinCss } from './skinCss';
import { MAX_SKIN_BYTES, skinRoles, SkinValidationError, type FlintSkin, type ParsedSkin, type SkinColors, type SkinOverrides, type SkinRole } from './skinTypes';

export { MAX_SKIN_BYTES };
const knownRoles = new Set<string>(skinRoles);
type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inspectColor(input: unknown, path: string): { source: string; hex: string } {
  if (typeof input !== 'string' || input.length > 512 || /[;{}<>\\]|\b(?:var|env|attr)\s*\(/i.test(input)) {
    throw new SkinValidationError('color', path);
  }
  const source = input.trim();
  try {
    const hex = new Color(source).to('srgb').toString({ format: 'hex', collapse: false });
    if (/^#[a-f\d]{6}(?:[a-f\d]{2})?$/i.test(hex)) return { source, hex };
  } catch {
    // CSS expressions supported by the local browser may exceed Color.js's literal grammar.
  }
  if (typeof document !== 'undefined' && typeof CSS !== 'undefined' && CSS.supports('color', source)
      && !/\b(?:inherit|initial|unset|revert(?:-layer)?|currentcolor|light-dark)\b/i.test(source)) {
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
        return { source, hex: `#${rgba.map(channel => channel.toString(16).padStart(2, '0')).join('')}` };
      }
    }
  }
  throw new SkinValidationError('color', path);
}

function overrides(value: unknown, path: string): SkinOverrides {
  if (!isObject(value)) throw new SkinValidationError('field', path);
  const result: SkinOverrides = {};
  for (const [key, color] of Object.entries(value)) {
    if (!knownRoles.has(key)) throw new SkinValidationError('field', `${path}.${key}`);
    result[key as SkinRole] = inspectColor(color, `${path}.${key}`).source;
  }
  return result;
}

function validate(value: Json): FlintSkin {
  if (value.schema !== 'flint.skin' || value.version !== 1) throw new SkinValidationError('field', 'schema / version');
  // Control characters are not valid in a label.
  // eslint-disable-next-line no-control-regex
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 80 || /[\x00-\x1f]/.test(value.name)) throw new SkinValidationError('field', 'name');
  if (value.appearance !== 'light' && value.appearance !== 'dark') throw new SkinValidationError('field', 'appearance');
  const result: FlintSkin = {
    schema: 'flint.skin', version: 1, name: value.name.trim(), appearance: value.appearance,
    colors: overrides(value.colors, 'colors'),
  };
  if (value.variants !== undefined) {
    if (!isObject(value.variants)) throw new SkinValidationError('field', 'variants');
    result.variants = {};
    for (const [mode, colors] of Object.entries(value.variants)) {
      if (mode !== 'dark' && mode !== 'light') throw new SkinValidationError('field', `variants.${mode}`);
      result.variants[mode] = overrides(colors, `variants.${mode}`);
    }
  }
  if (value.css !== undefined) {
    if (typeof value.css !== 'string') throw new SkinValidationError('field', 'css');
    sanitizeSkinCss(value.css);
    result.css = value.css;
  }
  return result;
}

const t3: Partial<Record<SkinRole, readonly string[]>> = {
  sidebar: ['sidebar', 'chrome'], surfaceElevated: ['surfaceRaised', 'surfaceOverlay'],
  borderStrong: ['toolbarBorder', 'sidebarBorder', 'focus'], userMessageSurface: ['messageSurface'],
  messageSurface: ['canvas'], codeBorder: ['border'], selection: ['terminalSelection', 'sidebarRowSelected'],
  danger: ['errorForeground', 'error'], warning: ['warningForeground', 'warning'], info: ['updateForeground', 'update'],
};
const vscode: Record<SkinRole, readonly string[]> = {
  canvas: ['editor.background', 'workbench.background'], sidebar: ['sideBar.background', 'activityBar.background'],
  surface: ['panel.background', 'editorWidget.background'], surfaceElevated: ['editorHoverWidget.background', 'quickInput.background'],
  text: ['editor.foreground', 'foreground'], textMuted: ['descriptionForeground', 'sideBar.foreground'],
  border: ['sideBar.border', 'panel.border', 'widget.border'], borderStrong: ['contrastBorder', 'focusBorder'],
  accent: ['button.background', 'focusBorder', 'textLink.foreground'], accentForeground: ['button.foreground'],
  messageSurface: ['editor.background'], userMessageSurface: ['chat.requestBackground', 'input.background'],
  codeBackground: ['textCodeBlock.background', 'editor.background'], codeBorder: ['editorWidget.border', 'widget.border'],
  terminalBackground: ['terminal.background', 'editor.background'], terminalForeground: ['terminal.foreground', 'editor.foreground'],
  selection: ['editor.selectionBackground', 'selection.background'], success: ['editorGutter.addedBackground', 'terminal.ansiGreen'],
  warning: ['editorWarning.foreground', 'list.warningForeground'], danger: ['errorForeground', 'editorError.foreground'],
  info: ['editorInfo.foreground', 'textLink.foreground'],
};

function projectColors(colors: Json, mapping: Partial<Record<SkinRole, readonly string[]>>, sameNames = false): SkinOverrides {
  const result: SkinOverrides = {};
  for (const role of skinRoles) {
    const keys = mapping[role] ?? (sameNames ? [role] : []);
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(colors, key) || colors[key] === undefined || colors[key] === null) continue;
      result[role] = inspectColor(colors[key], `colors.${key}`).source;
      break;
    }
  }
  return result;
}

function convertT3(value: Json, fallbackName: string): FlintSkin {
  const colors = projectColors({ canvas: value.canvas, accent: value.accent,
    ...(isObject(value.colors) ? value.colors : {}) }, t3, true);
  const variants: Record<string, SkinOverrides> = {};
  if (isObject(value.variants)) {
    for (const [mode, palette] of Object.entries(value.variants)) {
      if (!isObject(palette)) throw new SkinValidationError('field', `variants.${mode}`);
      variants[mode] = projectColors(palette, t3, true);
    }
  }
  // T3's selectors target another product. Port colors, not foreign application CSS.
  return validate({ schema: 'flint.skin', version: 1, name: value.name ?? fallbackName,
    appearance: value.appearance, colors, ...(Object.keys(variants).length ? { variants } : {}) });
}

function convertVSCode(value: Json, colors: Json, fallbackName: string): FlintSkin {
  const projected = projectColors(colors, vscode);
  if (!Object.keys(projected).length) throw new SkinValidationError('field', 'colors');
  const lightTypes = ['light', 'vs', 'hcLight', 'hc-light'];
  const darkTypes = ['dark', 'vs-dark', 'hc', 'hc-black'];
  const canvas = projected.canvas;
  const inferred = canvas && new Color(inspectColor(canvas, 'colors.editor.background').hex).luminance >= 0.4 ? 'light' : 'dark';
  const appearance = lightTypes.includes(String(value.type)) ? 'light'
    : darkTypes.includes(String(value.type)) ? 'dark' : inferred;
  return validate({ schema: 'flint.skin', version: 1, name: value.name ?? fallbackName, appearance, colors: projected });
}

export function parseSkin(source: string, fallbackName = 'VS Code'): ParsedSkin {
  if (new TextEncoder().encode(source).byteLength > MAX_SKIN_BYTES) throw new SkinValidationError('size');
  let value: unknown;
  try {
    value = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    throw new SkinValidationError('json');
  }
  if (!isObject(value)) throw new SkinValidationError('format');
  if (value.schema === 'flint.skin') return { skin: validate(value), format: 'flint' };
  if (value.version === 1 && (value.appearance === 'dark' || value.appearance === 'light')) {
    return { skin: convertT3(value, fallbackName), format: 't3' };
  }
  if (isObject(value.colors)) return { skin: convertVSCode(value, value.colors, fallbackName), format: 'vscode' };
  throw new SkinValidationError('format');
}

export function resolveSkinColors(skin: FlintSkin, mode: AppearanceMode): SkinColors {
  const colors = { ...flintColors[mode] };
  const layers = { ...(skin.appearance === mode ? skin.colors : {}), ...skin.variants?.[mode] };
  for (const role of skinRoles) {
    if (layers[role] !== undefined) colors[role] = inspectColor(layers[role], role).hex;
  }
  return colors;
}
