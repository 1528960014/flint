export interface SplitTokenText {
  num: string;
  unit: string;
  text: string;
}

export function splitToken(n: number): SplitTokenText {
  const v = Number.isFinite(n) ? Math.max(0, n) : 0;
  if (v >= 1e9) {
    const b = v / 1e9;
    const num = b.toFixed(b >= 100 ? 0 : b >= 10 ? 1 : 2);
    return { num, unit: 'B', text: `${num}B` };
  }
  if (v >= 1e6) {
    const m = v / 1e6;
    const num = m.toFixed(m >= 100 ? 0 : m >= 10 ? 1 : 2);
    return { num, unit: 'M', text: `${num}M` };
  }
  if (v >= 1e3) {
    const k = v / 1e3;
    const num = k.toFixed(k >= 100 ? 0 : 1);
    return { num, unit: 'K', text: `${num}K` };
  }
  const rounded = String(Math.round(v));
  return { num: rounded, unit: '', text: rounded };
}

/** VibeBar-style localized compact token formatting (zh-CN: 万/亿, en: K/M/B). */
export function formatVibeTokens(n: number, locale = 'zh-CN'): string {
  const v = Number.isFinite(n) ? Math.max(0, n) : 0;
  if (!locale.toLowerCase().startsWith('zh')) {
    return splitToken(v).text;
  }
  if (v >= 1e12) {
    const t = v / 1e12;
    return `${t.toFixed(t >= 100 ? 0 : t >= 10 ? 1 : 2)}万亿`;
  }
  if (v >= 1e8) {
    const y = v / 1e8;
    return `${y.toFixed(y >= 100 ? 0 : y >= 10 ? 1 : 2)}亿`;
  }
  if (v >= 1e4) {
    const w = v / 1e4;
    return `${w.toFixed(w >= 100 ? 0 : w >= 10 ? 1 : 2)}万`;
  }
  return String(Math.round(v));
}

export function maskAccountEmail(email: string): string {
  const trimmed = email.trim();
  if (!trimmed) return '***';
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) {
    if (trimmed.length <= 2) return '***';
    return `${trimmed.slice(0, 2)}***${trimmed.length >= 6 ? trimmed.slice(-2) : ''}`;
  }
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx);
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${prefix}***${domain}`;
}

export function shortKeyHash(key: string): string {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 4).toUpperCase();
}

export function formatUsd(v: number): string {
  const n = Number.isFinite(v) ? Math.max(0, v) : 0;
  if (!n) return '$0';
  if (n < 0.01) return '< $0.01';
  if (n >= 100) return `$${Math.round(n).toLocaleString('en-US')}`;
  if (n >= 10) return `$${n.toFixed(1)}`;
  return `$${n.toFixed(2)}`;
}

export function formatPct(part: number, total: number): string {
  if (!total || total <= 0) return '0%';
  return `${Math.round((part / total) * 100)}%`;
}

export function formatFullDate(iso: string, locale = 'zh-CN'): string {
  const parts = iso.split('-');
  if (parts.length !== 3) return iso;
  const date = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
  if (!Number.isFinite(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return iso;
  }
}

/** Locale-aware short month label for heatmap axis ticks (zh: '12月', en: 'Dec'). */
export function formatMonthShort(iso: string, locale = 'zh-CN'): string {
  const parts = iso.split('-');
  if (parts.length !== 3) return iso;
  const date = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, 1));
  if (!Number.isFinite(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' }).format(date);
  } catch {
    return `${Number(parts[1])}月`;
  }
}

export function formatHourRange(peakHour: number): { start: string; end: string } {
  const h = ((Math.floor(peakHour) % 24) + 24) % 24;
  const start = `${String(h).padStart(2, '0')}:00`;
  const end = `${String((h + 1) % 24).padStart(2, '0')}:00`;
  return { start, end };
}

export function channelColorVar(series: 1 | 2 | 3 | 4 | 5): string {
  return `var(--flint-home-c${series})`;
}

const DARK_CHANNEL_RGB: Record<1 | 2 | 3 | 4 | 5, [number, number, number]> = {
  1: [99, 148, 255],
  2: [167, 139, 250],
  3: [45, 212, 191],
  4: [251, 191, 36],
  5: [120, 136, 160],
};

const LIGHT_CHANNEL_RGB: Record<1 | 2 | 3 | 4 | 5, [number, number, number]> = {
  1: [79, 126, 247],
  2: [139, 92, 246],
  3: [20, 184, 166],
  4: [245, 158, 11],
  5: [100, 116, 139],
};

export function channelRgb(
  series: 1 | 2 | 3 | 4 | 5,
  mode: 'dark' | 'light',
): { r: number; g: number; b: number } {
  const [r, g, b] = (mode === 'light' ? LIGHT_CHANNEL_RGB : DARK_CHANNEL_RGB)[series];
  return { r, g, b };
}

export function channelCssRgb(series: 1 | 2 | 3 | 4 | 5, mode: 'dark' | 'light'): string {
  const { r, g, b } = channelRgb(series, mode);
  return `rgb(${r}, ${g}, ${b})`;
}
