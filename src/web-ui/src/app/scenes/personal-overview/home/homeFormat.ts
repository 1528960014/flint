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

export function formatFullDate(iso: string): string {
  const parts = iso.split('-');
  if (parts.length !== 3) return iso;
  return `${parts[0]}年${Number(parts[1])}月${Number(parts[2])}日`;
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
