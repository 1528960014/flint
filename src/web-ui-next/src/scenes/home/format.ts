import type { RangeDays } from './ledger';

// Shared formatting for the scene, chart tooltips, accessibility text and poster.
const integer = new Intl.NumberFormat('zh-CN');
const abbreviated = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const pct = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });

export const metricFormats = { compact: abbreviated, days: new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 }), percent: pct, usd };

export const exact = (n: number | null | undefined) => n == null ? '—' : integer.format(n);
export const compact = (n: number | null | undefined) => n == null ? '—' : abbreviated.format(n);
export const money = (n: number | null) => n == null ? '—' : n > 0 && n < .0001 ? '<$0.0001' : usd.format(n);
export const percent = (n: number | null) => n == null ? '—' : pct.format(n);
export const localStamp = (iso: string, timeZone: string) => new Intl.DateTimeFormat('sv-SE', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(iso));
export const hourLabel = (h: number) => String(h).padStart(2, '0') + ':00';
export const rangeLabel = (d: RangeDays) => d === 365 ? '全年' : d + '天';
