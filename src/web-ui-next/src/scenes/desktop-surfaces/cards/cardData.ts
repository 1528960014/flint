import type { DesktopCardRecord } from '@/domains/desktop-surfaces/cards';

export type Fields = Record<string, unknown>;
export function fields(value: unknown): Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function number(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

export function cardData(card: DesktopCardRecord): unknown {
  // A configured source owns the value. A failed fetch is not a reason to
  // silently render stale inline data (or to fetch the URL in the renderer).
  return card.dataSource?.kind ? card.lastData?.value : card.data;
}

/** RFC 6901. No expression evaluation or inherited properties. */
export function pointer(root: unknown, path: unknown): unknown {
  if (path === '') return root;
  if (typeof path !== 'string' || !path.startsWith('/')) return undefined;
  let node = root;
  for (const part of path.slice(1).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined;
    if (Array.isArray(node) && !/^(0|[1-9]\d*)$/.test(key)) return undefined;
    node = (node as Fields)[key];
  }
  return node;
}

export function bound(item: Fields, key: string, pathKey: string, data: unknown): unknown {
  return item[pathKey] === undefined ? item[key] : pointer(data, item[pathKey]);
}

export function display(value: unknown): string {
  if (value == null || value === '') return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export interface ChecklistItem { id: string; text: string; done: boolean }
export function checklist(template: Fields): ChecklistItem[] {
  const ids = new Set<string>();
  if (!Array.isArray(template.items)) return [];
  return template.items.slice(0, 50).flatMap(raw => {
    const row = fields(raw);
    const id = text(row.id);
    if (!id || ids.has(id) || !text(row.text)) return [];
    ids.add(id);
    return [{ id, text: text(row.text), done: row.done === true }];
  });
}

const locale = () => document.documentElement.lang || undefined;
export const formatNumber = (n: number, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale(), options).format(n);

export function formatDate(ms: unknown, options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }): string {
  if (typeof ms !== 'number' || !Number.isFinite(new Date(ms).getTime())) return '—';
  return new Intl.DateTimeFormat(locale(), options).format(ms);
}

function timestamp(raw: unknown): number | null {
  const n = number(raw);
  const ms = n !== null ? (Math.abs(n) < 1e11 ? n * 1000 : n) : Date.parse(text(raw));
  return Number.isFinite(new Date(ms).getTime()) ? ms : null;
}

export function metricValue(item: Fields, raw: unknown, defaultFormat = 'text'): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  const n = number(raw);
  const digits = number(item.digits);
  const precision = digits === null ? undefined : Math.min(8, Math.max(0, Math.trunc(digits)));
  const options = { minimumFractionDigits: precision, maximumFractionDigits: precision };
  let result = display(raw);
  switch (item.format ?? defaultFormat) {
    case 'number': if (n !== null) result = formatNumber(n, options); break;
    case 'percent': if (n !== null) result = formatNumber(n / 100, { ...options, style: 'percent' }); break;
    case 'currency': {
      const currency = text(item.currency) || 'USD';
      if (n !== null && /^[a-z]{3}$/i.test(currency)) result = formatNumber(n, { ...options, style: 'currency', currency });
      break;
    }
    case 'datetime': {
      const ms = timestamp(raw);
      if (ms !== null) result = formatDate(ms);
      break;
    }
    case 'relativeTime': {
      const ms = timestamp(raw);
      if (ms !== null) {
        const minutes = (ms - Date.now()) / 60_000;
        const [unit, count] = Math.abs(minutes) < 60 ? ['minute', minutes] as const :
          Math.abs(minutes) < 1440 ? ['hour', minutes / 60] as const : ['day', minutes / 1440] as const;
        result = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' }).format(Math.round(count), unit);
      }
      break;
    }
  }
  return text(item.prefix) + result + text(item.suffix);
}

export function chartLabel(raw: string, format: unknown): string {
  const options: Record<string, Intl.DateTimeFormatOptions> = {
    date: { month: 'short', day: 'numeric' }, time: { hour: '2-digit', minute: '2-digit' },
    weekday: { weekday: 'short' }, datetime: { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  };
  if (typeof format !== 'string' || !Object.hasOwn(options, format)) return raw;
  // ISO calendar days have no timezone. Don't shift one into the previous day.
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(raw + 'T00:00:00') : timestamp(raw);
  return ms === null || !Number.isFinite(ms) ? raw : formatDate(ms, options[format]);
}

export function toneClass(tone: unknown, fallback = 'text-text'): string {
  switch (tone) {
    case 'accent': return 'text-accent';
    case 'success': return 'text-success';
    case 'warning': return 'text-warning';
    case 'danger': return 'text-danger';
    case 'info': return 'text-info';
    case 'neutral': return 'text-text-muted';
    default: return fallback;
  }
}

export function metricTone(item: Fields, value: unknown): unknown {
  const map = fields(item.toneMap);
  const key = display(value);
  if (Object.hasOwn(map, key)) return map[key];
  const n = number(value);
  if (item.signTone === true && n !== null) return n > 0 ? 'success' : n < 0 ? 'danger' : 'neutral';
  return item.tone;
}

export function snapshotNotice(card: DesktopCardRecord): string | null {
  const snap = card.lastData;
  if (snap?.error) return '数据刷新失败：' + snap.error;
  if (snap?.warning) return '数据源提示：' + snap.warning;
  if (!card.dataSource?.kind) return null;
  if (snap?.value == null) return '尚未收到数据源快照';
  return '快照时间：' + formatDate(snap.fetchedAtMs);
}

export function templateLabel(kind: unknown): string {
  switch (kind) {
    case 'note': return '便签';
    case 'countdown': return '倒计时';
    case 'checklist': return '清单';
    case 'progress': return '进度';
    case 'metrics': return '指标';
    case 'chart': return '图表';
    case 'cronJob': return '定时任务';
    case 'custom': return '自定义';
    default: return '未知模板';
  }
}
