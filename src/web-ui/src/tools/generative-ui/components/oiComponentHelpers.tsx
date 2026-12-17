import type { ReactNode } from 'react';
import { iconNames, type IconName } from 'lucide-react/dynamic';
import type { GenUIComponentImplementation, GenUIComponentProps } from '../genUILibrary';

export const str = (value: unknown) => value == null ? '' : String(value);
export const node = (value: unknown) => Boolean(value && typeof value === 'object' && (value as { type?: unknown }).type === 'element');
export const safeUrl = (value: unknown) => { try { const url = new URL(str(value)); return ['http:', 'https:'].includes(url.protocol) ? url.toString() : ''; } catch { return ''; } };
export const inlineText = (value: string): ReactNode => {
  const pieces: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*]+\*|_[^_]+_|\[[^\]]+\]\([^\s)]+\))/g;
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > cursor) pieces.push(value.slice(cursor, start));
    const token = match[0];
    if (token.startsWith('**') || token.startsWith('__')) pieces.push(<strong key={`${start}-bold`}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith('`')) pieces.push(<code key={`${start}-code`}>{token.slice(1, -1)}</code>);
    else if (token.startsWith('*') || token.startsWith('_')) pieces.push(<em key={`${start}-italic`}>{token.slice(1, -1)}</em>);
    else {
      const parts = /^\[([^\]]+)\]\(([^\s)]+)\)$/.exec(token);
      const href = parts ? safeUrl(parts[2]) : '';
      pieces.push(href ? <a key={`${start}-link`} href={href} target="_blank" rel="noopener noreferrer">{parts?.[1]}</a> : token);
    }
    cursor = start + token.length;
  }
  if (cursor < value.length) pieces.push(value.slice(cursor));
  return pieces.length ? pieces : value;
};
export const render = (value: unknown, renderNode: GenUIComponentProps['renderNode']): ReactNode => {
  if (node(value)) return renderNode(value);
  if (Array.isArray(value)) return value.flat().map((part, index) => <span key={index}>{render(part, renderNode)}</span>);
  return inlineText(str(value));
};
export const define = (render: GenUIComponentImplementation['render']): GenUIComponentImplementation => ({ render });
export const options = (value: unknown): Array<{ value: string; label: string; description?: string }> => Array.isArray(value) ? value.flat().filter(Boolean).map(item => typeof item === 'string' ? { value: item, label: item } : item as { value: string; label: string; description?: string }) : [];
export const controlOptions = (value: unknown, name: string) => {
  const parsed = options(value);
  if (parsed.some(option => !option.value) || new Set(parsed.map(option => option.value)).size !== parsed.length) throw new Error(`${name} requires unique options`);
  return parsed;
};
const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_RGB_COLOR_RE = /^rgba?\(\s*(?:\d{1,3}(?:\.\d+)?%?)(?:\s*,\s*|\s+)(?:\d{1,3}(?:\.\d+)?%?)(?:\s*,\s*|\s+)(?:\d{1,3}(?:\.\d+)?%?)(?:\s*(?:,|\/)\s*(?:0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%))?\s*\)$/i;
const SAFE_HSL_COLOR_RE = /^hsla?\(\s*(?:[-+]?\d+(?:\.\d+)?(?:deg|rad|grad|turn)?)(?:\s*,\s*|\s+)(?:\d{1,3}(?:\.\d+)?%)(?:\s*,\s*|\s+)(?:\d{1,3}(?:\.\d+)?%)(?:\s*(?:,|\/)\s*(?:0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%))?\s*\)$/i;
const SAFE_OKLCH_COLOR_RE = /^oklch\(\s*(?:\d+(?:\.\d+)?%?)\s+(?:\d+(?:\.\d+)?%?)\s+(?:[-+]?\d+(?:\.\d+)?(?:deg|rad|grad|turn)?)(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%))?\s*\)$/i;
const SAFE_NAMED_COLORS = new Set<string>([
  'transparent', 'currentcolor', 'inherit',
  'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure', 'beige', 'bisque', 'black',
  'blanchedalmond', 'blue', 'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse',
  'chocolate', 'coral', 'cornflowerblue', 'cornsilk', 'crimson', 'cyan', 'darkblue',
  'darkcyan', 'darkgoldenrod', 'darkgray', 'darkgreen', 'darkgrey', 'darkkhaki',
  'darkmagenta', 'darkolivegreen', 'darkorange', 'darkorchid', 'darkred', 'darksalmon',
  'darkseagreen', 'darkslateblue', 'darkslategray', 'darkslategrey', 'darkturquoise',
  'darkviolet', 'deeppink', 'deepskyblue', 'dimgray', 'dimgrey', 'dodgerblue', 'firebrick',
  'floralwhite', 'forestgreen', 'fuchsia', 'gainsboro', 'ghostwhite', 'gold', 'goldenrod',
  'gray', 'green', 'greenyellow', 'grey', 'honeydew', 'hotpink', 'indianred', 'indigo',
  'ivory', 'khaki', 'lavender', 'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue',
  'lightcoral', 'lightcyan', 'lightgoldenrodyellow', 'lightgray', 'lightgreen', 'lightgrey',
  'lightpink', 'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray',
  'lightslategrey', 'lightsteelblue', 'lightyellow', 'lime', 'limegreen', 'linen',
  'magenta', 'maroon', 'mediumaquamarine', 'mediumblue', 'mediumorchid', 'mediumpurple',
  'mediumseagreen', 'mediumslateblue', 'mediumspringgreen', 'mediumturquoise',
  'mediumvioletred', 'midnightblue', 'mintcream', 'mistyrose', 'moccasin', 'navajowhite',
  'navy', 'oldlace', 'olive', 'olivedrab', 'orange', 'orangered', 'orchid',
  'palegoldenrod', 'palegreen', 'paleturquoise', 'palevioletred', 'papayawhip', 'peachpuff',
  'peru', 'pink', 'plum', 'powderblue', 'purple', 'rebeccapurple', 'red', 'rosybrown',
  'royalblue', 'saddlebrown', 'salmon', 'sandybrown', 'seagreen', 'seashell', 'sienna',
  'silver', 'skyblue', 'slateblue', 'slategray', 'slategrey', 'snow', 'springgreen',
  'steelblue', 'tan', 'teal', 'thistle', 'tomato', 'turquoise', 'violet', 'wheat',
  'white', 'whitesmoke', 'yellow', 'yellowgreen',
]);

export const safeMarkdownUrl = (value: unknown): string => {
  const raw = str(value).trim();
  if (!raw) return '';
  if (raw.startsWith('#')) {
    return /^#[^\s<>"'`\\]+$/.test(raw) ? raw : '';
  }
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return url.toString();
    }
    if (url.protocol === 'mailto:') {
      return /^mailto:[^\s<>"'`\\]+$/i.test(raw) ? url.toString() : '';
    }
    return '';
  } catch {
    return '';
  }
};

const COLOR_TOKENS: Record<string, string> = {
  ink: 'var(--openbitfun-color-content-primary)',
  muted: 'var(--openbitfun-color-content-secondary)',
  faint: 'var(--openbitfun-color-content-secondary)',
  primary: 'var(--openbitfun-color-accent-default)',
  accent: 'var(--openbitfun-color-accent-default)',
  border: 'var(--openbitfun-color-border-default)',
  canvas: 'var(--openbitfun-color-surface-canvas)',
  surface: 'var(--openbitfun-color-surface-panel)',
  info: 'var(--openbitfun-color-status-info-content)',
  success: 'var(--openbitfun-color-status-success-content)',
  warning: 'var(--openbitfun-color-status-warning-content)',
  danger: 'var(--openbitfun-color-status-danger-content)',
  purple: 'var(--openbitfun-color-accent-default)',
  pink: 'var(--openbitfun-color-accent-default)',
};
const isSafeCssColorLiteral = (value: string): boolean => {
  if (value.length > 96 || /[;!\\*{}<>]/.test(value) || value.includes('/*')) return false;
  if (SAFE_HEX_COLOR_RE.test(value)) return true;
  if (SAFE_NAMED_COLORS.has(value.toLowerCase())) return true;
  if (SAFE_RGB_COLOR_RE.test(value)) return true;
  if (SAFE_HSL_COLOR_RE.test(value)) return true;
  if (SAFE_OKLCH_COLOR_RE.test(value)) return true;
  return false;
};
export const color = (value: unknown) => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (COLOR_TOKENS[trimmed]) return COLOR_TOKENS[trimmed];
  return isSafeCssColorLiteral(trimmed) ? trimmed : undefined;
};
export const length = (value: unknown) => {
  if (typeof value === 'number' && Number.isFinite(value)) return `${Math.max(0, value)}px`;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^\d+(?:\.\d+)?(?:px|%|em|rem|vh|vw|fr)$|^auto$/.test(trimmed) ? trimmed : undefined;
};
export const radius = (value: unknown) => typeof value === 'string'
  ? ({ sm: '6px', md: '10px', lg: '14px', xl: '18px', full: '999px' }[value] ?? length(value))
  : length(value);
export const space = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? `${Math.max(0, value) * 4}px` : undefined;
export const paint = (view: GenUIComponentProps['view']) => ({ fill: color(view.props.fill), stroke: color(view.props.stroke), strokeWidth: typeof view.props.strokeWidth === 'number' ? view.props.strokeWidth : undefined, opacity: typeof view.props.opacity === 'number' ? Math.max(0, Math.min(1, view.props.opacity)) : undefined });

const lucideNames = new Set<string>(iconNames);
export function normalizedIconName(value: unknown): IconName | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[\s_]+/g, '-').toLowerCase();
  return lucideNames.has(normalized) ? normalized as IconName : null;
}

const NUMERIC_TABLE_CELL = /^[-+−]?[$€£¥₹]?\s?\d[\d,]*(\.\d+)?\s?(%|[kKmMbB]|bn)?$/;
export const isNumericTableCell = (value: unknown) => typeof value === 'number' || (typeof value === 'string' && !/^(n\/a|—|–|-)$/i.test(value.trim()) && NUMERIC_TABLE_CELL.test(value.trim()));
const CHART_COLORS = [
  'var(--openbitfun-color-accent-default)',
  'var(--openbitfun-color-status-warning-content)',
  'var(--openbitfun-color-status-success-content)',
  'var(--openbitfun-color-status-info-content)',
  'var(--openbitfun-color-status-danger-content)',
  'var(--openbitfun-color-content-primary)',
] as const;
export const chartColor = (index: number) => CHART_COLORS[index % CHART_COLORS.length];
