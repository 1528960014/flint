import { describe, expect, it } from 'vitest';
import { calendarSummary, dailyActivity, rangeRequest } from '../calendar';
import { parseLedger, type RangeDays } from '../ledger';
import { NOW, wire, ZONE } from './wireFixtures';

describe('local ledger windows', () => {
  it.each<[RangeDays, string]>([
    [7, '2026-10-28T04:00:00.000Z'], [30, '2026-10-05T04:00:00.000Z'],
    [90, '2026-08-06T04:00:00.000Z'], [365, '2025-11-04T05:00:00.000Z'],
  ])('queries exactly %i local dates including today across fall-back', (days, start) => {
    expect(rangeRequest(days, NOW, ZONE)).toEqual({ start, end: NOW.toISOString(), timeZone: ZONE,
      granularity: 'day', timeRange: 'custom', includeSubagent: true });
  });
  it.each([
    ['America/New_York', '2026-03-09T04:10:00Z', '2026-03-03T05:00:00.000Z'],
    ['Asia/Kathmandu', '2026-12-31T19:00:00Z', '2026-12-25T18:15:00.000Z'],
    // Sao Paulo's 2018-11-04 began at 01:00: there was no local midnight.
    ['America/Sao_Paulo', '2018-11-10T18:00:00Z', '2018-11-04T03:00:00.000Z'],
  ])('uses a civil boundary in %s rather than subtracting 24h', (zone, end, start) => {
    expect(rangeRequest(7, new Date(end), zone).start).toBe(start);
  });

  it('draws 52 Monday-first weeks, merges repeated local hour and leaves future days blank', () => {
    const req = rangeRequest(365, NOW, ZONE);
    const stats = parseLedger(wire(req));
    const cal = calendarSummary(stats, req)!;
    expect(cal.days).toHaveLength(52 * 7);
    expect(new Date(cal.days[0]!.date).getUTCDay()).toBe(1);
    expect(cal.days.at(-1)).toEqual({ date: '2026-11-08', tokens: null });
    expect(cal.days.filter(d => d.tokens === null)).toHaveLength(5);
    expect(cal.days.find(d => d.date === '2026-11-01')?.tokens).toBe(110);
    expect(cal.days.find(d => d.date === '2026-08-10')?.tokens).toBe(20);
    expect(cal.days.find(d => d.date === '2026-11-02')?.tokens).toBe(0);
    expect(stats.hourOfDay?.[1]).toBe(110);
    expect(cal).toMatchObject({ activeDays: 4, longest: 2, streak: 0 });
  });

  it('keeps yesterday’s streak on an unfinished today and counts total-only receipts', () => {
    const req = rangeRequest(7, new Date('2026-11-02T15:00:00Z'), ZONE);
    const raw = wire(req);
    raw.trend.forEach(p => { p.inputTokens = 0; p.outputTokens = 0; });
    expect(dailyActivity(parseLedger(raw), req)).toMatchObject({ activeDays: 2, longest: 2, streak: 2 });
  });

  it('aligns midnight buckets east of UTC, including leap day', () => {
    const req = rangeRequest(365, new Date('2024-02-29T16:05:00Z'), 'Asia/Shanghai');
    const stats = parseLedger({ totalTokens: 35, totalRequests: 2, granularity: 'day', trend: [
      { bucket: '2024-02-28T16:00:00Z', totalTokens: 15 }, { bucket: '2024-02-29T16:00:00Z', totalTokens: 20 },
    ] });
    const cal = calendarSummary(stats, req)!;
    expect(cal.today).toBe('2024-03-01');
    expect(cal.days.find(d => d.date === '2024-02-29')?.tokens).toBe(15);
    expect(cal.streak).toBe(2);
  });

  it('does not turn missing, truncated or malformed distributions into idle dates/hours', () => {
    const req = rangeRequest(365, NOW, ZONE);
    for (const trend of [undefined, [], [{ bucket: 'invalid', totalTokens: 215 }], [{ bucket: NOW.toISOString() }]]) {
      const stats = parseLedger({ ...wire(), trend, hourOfDay: new Array(24).fill(0) });
      expect(calendarSummary(stats, req)).toBeNull();
      expect(stats.hourOfDay).toBeUndefined();
    }
    const utcBuckets = parseLedger({ ...wire(), trend: [{ bucket: '2026-10-30T00:00:00Z', totalTokens: 215 }] });
    expect(calendarSummary(utcBuckets, req)).toBeNull();
    const older = parseLedger({ ...wire(), trend: [{ bucket: '2026-11-03T05:00:00Z', inputTokens: 210, outputTokens: 5 }] });
    expect(calendarSummary(older, req)?.streak).toBe(1);
  });
});
