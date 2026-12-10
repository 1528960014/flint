import type { Ledger, RangeDays, RangeRequest } from './ledger';

const DAY = 86_400_000;
const civilMs = (key: string) => Date.parse(key + 'T00:00:00Z');
const utcKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const shift = (key: string, days: number) => utcKey(civilMs(key) + days * DAY);

/** These UTC integers are civil-date ordinals, not timestamps in the user's zone. */
function dateKeys(timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  // CLDR locale patterns can change between engines. Compare ISO keys, not a
  // locale's formatted string (which could be month/day/year).
  return (instant: number) => {
    let year = '', month = '', day = '';
    for (const part of formatter.formatToParts(instant)) {
      if (part.type === 'year') year = part.value;
      if (part.type === 'month') month = part.value;
      if (part.type === 'day') day = part.value;
    }
    return year + '-' + month + '-' + day;
  };
}

export function rangeRequest(days: RangeDays, end: Date, timeZone: string): RangeRequest {
  const dateKey = dateKeys(timeZone);
  const target = shift(dateKey(end.getTime()), 1 - days);
  // First instant of the local date, also for 23/25-hour days and midnight gaps.
  const wall = civilMs(target);
  let lo = wall - DAY, hi = wall + DAY;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (dateKey(mid) < target) lo = mid + 1;
    else hi = mid;
  }
  return { timeRange: 'custom', granularity: 'day', includeSubagent: true, timeZone,
    start: new Date(lo).toISOString(), end: end.toISOString() };
}

export interface HeatDay { date: string; tokens: number | null }
export interface CalendarSummary {
  today: string;
  days: HeatDay[];
  activeDays: number;
  streak: number;
  longest: number;
  maxTokens: number;
}

export function dailyActivity(stats: Ledger, request: RangeRequest) {
  if (!stats.trend) return null;
  const dateKey = dateKeys(request.timeZone);
  const today = dateKey(Date.parse(request.end));
  const first = dateKey(Date.parse(request.start));
  const totals = new Map<string, number>();
  let accounted = 0;
  for (const p of stats.trend) {
    const tokens = p.totalTokens ?? (p.inputTokens != null && p.outputTokens != null ? p.inputTokens + p.outputTokens : null);
    const at = Date.parse(p.bucket);
    const key = dateKey(at);
    // Older hosts bucket at UTC midnight even when given a timeZone. Those
    // records cannot be re-bucketed from daily aggregates without inventing data.
    if (tokens === null || key < first || key > today || dateKey(at - 1) === key) return null;
    totals.set(key, (totals.get(key) ?? 0) + tokens);
    accounted += tokens;
  }
  // A truncated/legacy trend cannot prove that the missing dates were idle.
  if (accounted !== stats.totalTokens) return null;
  const todayMs = civilMs(today);
  let activeDays = 0, longest = 0, run = 0, streak = 0;
  for (let ms = civilMs(first); ms <= todayMs; ms += DAY) {
    if ((totals.get(utcKey(ms)) ?? 0) > 0) { activeDays++; run++; } else run = 0;
    longest = Math.max(longest, run);
    if (ms === todayMs - DAY || (ms === todayMs && run > 0)) streak = run;
  }
  return { totals, first, today, activeDays, longest, streak };
}

/** A fixed 52 Monday–Sunday column grid; later days this week are not zeros. */
export function calendarSummary(stats: Ledger, request: RangeRequest): CalendarSummary | null {
  const series = dailyActivity(stats, request);
  if (!series) return null;
  const { first, today, totals, activeDays, longest, streak } = series;
  const todayMs = civilMs(today);
  const weekday = (new Date(todayMs).getUTCDay() + 6) % 7;
  const monday = todayMs - (51 * 7 + weekday) * DAY;
  const days = Array.from({ length: 52 * 7 }, (_, i) => {
    const date = utcKey(monday + i * DAY);
    return { date, tokens: date > today || date < first ? null : (totals.get(date) ?? 0) };
  });
  return { today, days, activeDays, longest, streak, maxTokens: Math.max(0, ...days.map(d => d.tokens ?? 0)) };
}

export const rangeStartDate = (days: RangeDays, today: string) => shift(today, 1 - days);
export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
