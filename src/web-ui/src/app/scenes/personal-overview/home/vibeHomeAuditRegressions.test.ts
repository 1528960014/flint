// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageStatistics, UsageStatisticsEntry } from '@/infrastructure/api/tokenUsageStatisticsApi';
import type { AntigravityAuthSnapshot } from '@/features/antigravity/types';
import {
  activateSurface,
  resetDeviceSurfaceForTest,
  SurfaceChangedError,
} from '@/infrastructure/peer-device/deviceSurface';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import * as runtime from '@/infrastructure/runtime';
import {
  formatUsageAge,
  getCachedAntigravityUsage,
  invalidateAntigravityUsageCache,
  normalizeAntigravityUsageSnapshot,
  seedCachedAntigravityUsages,
} from '@/features/antigravity/antigravityUsageApi';
import {
  resetAntigravityAuthStoreForTests,
  useAntigravityAuthStore,
} from '@/features/antigravity/useAntigravityAuthStore';
import { buildHomeTelemetrySnapshot, resolveCacheHitTelemetry, type BuildHomeTelemetryInput } from './homeTelemetryProjection';
import { homeRangeRequest } from './useHomeTelemetry';
import { buildAntigravityProviderQuota, isAntigravityChannel, QUOTA_LIVE_TTL_MS } from './useVibeQuotaProviders';

const entry = (key: string, tokens: number, extra: Partial<UsageStatisticsEntry> = {}): UsageStatisticsEntry => ({
  key,
  name: key,
  requests: 1,
  tokens,
  attributionStatus: 'resolved',
  providerName: null,
  cacheHitRate: null,
  ...extra,
});

const baseStats: UsageStatistics = {
  totalRequests: 2,
  totalTokens: 200,
  mainTokens: 200,
  totalSessions: 1,
  totalInputTokens: 200,
  totalOutputTokens: 0,
  totalCachedTokens: 100,
  totalCacheWriteTokens: 0,
  totalCacheReportedInputTokens: 200,
  totalCacheComparableReadTokens: 100,
  totalCacheComparableInputTokens: 200,
  freshInputTokens: 100,
  byModel: [entry('m1', 200, { inputTokens: 200, cachedTokens: 100, cacheReportedInputTokens: 200, cacheComparableReadTokens: 100, cacheComparableInputTokens: 200, cacheHitRate: 0.5 })],
  byGroup: [],
  byEndpoint: [],
  byChannel: [
    {
      ...entry('ch-a', 100, { inputTokens: 100, cachedTokens: 100, cacheReportedInputTokens: 100, cacheComparableReadTokens: 100, cacheComparableInputTokens: 100, cacheHitRate: 1 }),
      name: 'ChannelA',
      models: [entry('m1', 100, { inputTokens: 100, cachedTokens: 100, cacheReportedInputTokens: 100, cacheComparableReadTokens: 100, cacheComparableInputTokens: 100, cacheHitRate: 1 })],
    },
    {
      ...entry('ch-b', 100, { inputTokens: 100, cachedTokens: 0, cacheReportedInputTokens: 100, cacheComparableReadTokens: 0, cacheComparableInputTokens: 100, cacheHitRate: 0 }),
      name: 'ChannelB',
      models: [entry('m2', 100, { inputTokens: 100, cachedTokens: 0, cacheReportedInputTokens: 100, cacheComparableReadTokens: 0, cacheComparableInputTokens: 100, cacheHitRate: 0 })],
    },
  ],
  byAssistant: [],
  byAssistantChannel: [],
  granularity: 'day',
  trend: [],
  hourOfDay: new Array(24).fill(0),
};

const baseInput: BuildHomeTelemetryInput = {
  range: '7d',
  selection: null,
  timeZone: 'Asia/Shanghai',
  now: new Date('2026-12-16T12:00:00+08:00'),
  loading: false,
  errorStatus: null,
  rangeStats: baseStats,
  focusedStats: null,
  assistantWorkspaces: [],
  runningWorkspaces: new Set(),
  overview: null,
  assistantPackId: 'tufts',
};

describe('VibeBar home audit regressions (Round 1 + Round 2 P0 & P1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetAntigravityAuthStoreForTests();
    invalidateAntigravityUsageCache(null, 'local');
    invalidateAntigravityUsageCache(null, 'surface-a');
    invalidateAntigravityUsageCache(null, 'surface-b');
    resetDeviceSurfaceForTest();
  });

  it('P0-01: eliminates read > reported cliff; untagged inconsistency becomes unavailable while protocol comparable counters stay smooth', () => {
    // 100/100 is exact 100%
    expect(resolveCacheHitTelemetry({ cacheRead: 100, cacheReportedInput: 100, totalInput: 100 })).toEqual({
      rate: 1,
      pct: 100,
      quality: 'exact',
      coveragePct: 100,
    });

    // 101/100 WITHOUT verified exclusive protocol counters NEVER jumps to 50.2%
    expect(resolveCacheHitTelemetry({ cacheRead: 101, cacheReportedInput: 100, totalInput: 100 })).toEqual({
      rate: null,
      pct: null,
      quality: 'unavailable',
      coveragePct: null,
    });

    // Protocol-verified exclusive counters from Rust transition smoothly (50.0% -> 50.2%)
    const excl100 = resolveCacheHitTelemetry({
      cacheRead: 100,
      cacheReportedInput: 100,
      cacheComparableRead: 100,
      cacheComparableInput: 200,
      totalInput: 100,
    });
    const excl101 = resolveCacheHitTelemetry({
      cacheRead: 101,
      cacheReportedInput: 100,
      cacheComparableRead: 101,
      cacheComparableInput: 201,
      totalInput: 100,
    });
    expect(excl100).toEqual({ rate: 0.5, pct: 50, quality: 'exact', coveragePct: 100 });
    expect(excl101.pct).toBeCloseTo(50.2, 1);
    expect(excl101.quality).toBe('exact');
  });

  it('P0-03: explicit zero denominator blocks backendRate fallback and separates partial coverage from exact', () => {
    // Explicit reported=0 with backendRate=1 MUST NOT bypass into 100%
    expect(
      resolveCacheHitTelemetry({ cacheRead: 1, cacheReportedInput: 0, totalInput: 200, backendRate: 1 }),
    ).toEqual({
      rate: null,
      pct: null,
      quality: 'unavailable',
      coveragePct: 0,
    });

    // Partial reporting (100 reported out of 1000 input) explicitly marked 'partial' with coveragePct=10
    expect(
      resolveCacheHitTelemetry({ cacheRead: 100, cacheReportedInput: 100, totalInput: 1000 }),
    ).toEqual({
      rate: 1,
      pct: 100,
      quality: 'partial',
      coveragePct: 10,
    });

    // Truly omitted denominator field on legacy host accepts in-bounds backendRate only as 'partial'
    expect(
      resolveCacheHitTelemetry({ cacheRead: 50, cacheReportedInput: undefined, backendRate: 0.5 }),
    ).toEqual({
      rate: 0.5,
      pct: 50,
      quality: 'partial',
      coveragePct: null,
    });
  });

  it('P0-02: weekly/monthly trend merge uses explicit trend cacheReportedInputTokens (100/100 + 0/100 out of 1000 = 50% partial, never 9.09% exact)', () => {
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      range: '90d',
      rangeStats: {
        ...baseStats,
        totalInputTokens: 1100,
        totalCachedTokens: 100,
        totalCacheReportedInputTokens: 200,
        totalCacheComparableReadTokens: 100,
        totalCacheComparableInputTokens: 200,
        trend: [
          {
            bucket: '2026-12-15T00:00:00+08:00',
            totalTokens: 100,
            inputTokens: 100,
            outputTokens: 0,
            cacheReadTokens: 100,
            cacheWriteTokens: 0,
            cacheReportedInputTokens: 100,
            cacheComparableReadTokens: 100,
            cacheComparableInputTokens: 100,
            cacheHitRate: 1.0,
          },
          {
            bucket: '2026-12-16T00:00:00+08:00',
            totalTokens: 1000,
            inputTokens: 1000,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheReportedInputTokens: 100,
            cacheComparableReadTokens: 0,
            cacheComparableInputTokens: 100,
            cacheHitRate: 0.0,
          },
        ],
      },
    });
    const lastBar = snap.trendBars[snap.trendBars.length - 1];
    expect(snap.cacheHitPct).toBe(50);
    expect(snap.cacheHitQuality).toBe('partial');
    expect(lastBar.total).toBe(1100);
    expect(lastBar.cacheHitRate).toBeCloseTo(0.5, 4);
    expect(lastBar.cacheHitQuality).toBe('partial');
    expect(lastBar.cacheCoveragePct).toBe(18);

    // Legacy host without cacheReportedInputTokens on a zero-hit day MUST NOT lie 9.09% exact
    const legacySnap = buildHomeTelemetrySnapshot({
      ...baseInput,
      range: '90d',
      rangeStats: {
        ...baseStats,
        trend: [
          { bucket: '2026-12-15T00:00:00+08:00', totalTokens: 100, inputTokens: 100, outputTokens: 0, cacheReadTokens: 100, cacheWriteTokens: 0, cacheHitRate: 1.0 },
          { bucket: '2026-12-16T00:00:00+08:00', totalTokens: 1000, inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0.0 },
        ],
      },
    });
    const legacyLast = legacySnap.trendBars[legacySnap.trendBars.length - 1];
    expect(legacyLast.cacheHitRate).toBeNull();
    expect(legacyLast.cacheHitQuality).toBe('unavailable');
  });

  it('P0-04 & P1-20: focused slice zeroes unselected channel focusTokens/requests while preserving globalPrimaryModel', () => {
    const focusedA: UsageStatistics = {
      ...baseStats,
      totalTokens: 100,
      totalRequests: 1,
      byChannel: [baseStats.byChannel![0]],
    };
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      selection: { type: 'channel', id: 'ch-a' },
      focusedStats: focusedA,
    });
    const chB = snap.channels.find((c) => c.id === 'ch-b')!;
    expect(chB.focusTokens).toBe(0);
    expect(chB.requests).toBe(0);
    expect(chB.globalPrimaryModel).toBe('m2');
  });

  it('P0-05: quota_only scope keeps global sidebar channels while isolating ALL focus KPIs, models, heatmap, hourly, and agents', () => {
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      selection: { type: 'quota_only', id: 'antigravity', label: 'Antigravity' },
      rangeStats: {
        ...baseStats,
        hourOfDay: Array.from({ length: 24 }, (_, h) => (h === 10 ? 200 : 0)),
        trend: [{ bucket: '2026-12-16T00:00:00+08:00', totalTokens: 200, inputTokens: 200, outputTokens: 0, cacheReadTokens: 100, cacheWriteTokens: 0, cacheHitRate: 0.5 }],
      },
    });
    expect(snap.isQuotaOnly).toBe(true);
    expect(snap.channels).toHaveLength(2);
    expect(snap.channels.every((c) => c.focusTokens === 0 && c.requests === 0)).toBe(true);
    expect(snap.focusTotal).toBe(0);
    expect(snap.focusMain).toBeNull();
    expect(snap.cacheHitPct).toBeNull();
    expect(snap.hasPricedUsage).toBe(false);
    expect(snap.currentStreak).toBe(0);
    expect(snap.longestStreak).toBe(0);
    expect(snap.hasHourlyData).toBe(false);
    expect(snap.hourly.every((h) => h.tokens === 0)).toBe(true);
    expect(snap.heatDays.every((d) => d.total === 0)).toBe(true);
    expect(snap.trendBars).toEqual([]);
    expect(snap.modelsLeaderboard).toEqual([]);
  });

  it('P1-01/02/03 & P1-04: annual loading/failure never fakes 365-day streak from short range; missing mainTokens stays null', () => {
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      range: 'today',
      annualStats: null,
      annualStatus: 'failed',
      rangeStats: {
        ...baseStats,
        mainTokens: undefined,
        trend: [{ bucket: '2026-12-16T00:00:00+08:00', totalTokens: 200, inputTokens: 200, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null }],
      },
    });
    expect(snap.annualActivityReady).toBe(false);
    expect(snap.annualStatus).toBe('failed');
    expect(snap.currentStreak).toBe(0);
    expect(snap.heatDays.every((d) => d.inRange === false && d.total === 0)).toBe(true);
    expect(snap.focusMain).toBeNull();
    expect(snap.focusSub).toBeNull();
  });

  it('P1-05: today mode never double-counts day trend with hourOfDay when host returns granularity=day', () => {
    const hourOfDay = new Array(24).fill(0);
    hourOfDay[5] = 200;
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      range: 'today',
      rangeStats: {
        ...baseStats,
        granularity: 'day',
        trend: [{ bucket: '2026-12-16T00:00:00+08:00', totalTokens: 200, inputTokens: 200, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null }],
        hourOfDay,
      },
    });
    const barSum = snap.trendBars.reduce((s, b) => s + b.total, 0);
    expect(barSum).toBe(200);
    expect(snap.trendBars[5].input).toBeNull();
  });

  it('P1-06: DST 25h day AND non-integer timezones (Asia/Kolkata +05:30, Asia/Kathmandu +05:45) preserve all hourly tokens', () => {
    const dstSnap = buildHomeTelemetrySnapshot({
      ...baseInput,
      range: 'today',
      timeZone: 'America/New_York',
      now: new Date('2026-11-01T15:00:00Z'),
      rangeStats: {
        ...baseStats,
        granularity: 'hour',
        trend: [
          { bucket: '2026-11-01T05:00:00Z', totalTokens: 100, inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
          { bucket: '2026-11-01T06:00:00Z', totalTokens: 150, inputTokens: 150, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
        ],
      },
    });
    expect(dstSnap.trendBars).toHaveLength(25);
    expect(dstSnap.trendBars.filter((b) => b.total > 0).map((b) => b.total)).toEqual([100, 150]);

    // Asia/Kathmandu (+05:45): local 2026-12-08 00:00 = 2026-12-07T18:15:00Z
    const ktmSnap = buildHomeTelemetrySnapshot({
      ...baseInput,
      range: 'today',
      timeZone: 'Asia/Kathmandu',
      now: new Date('2026-12-07T18:22:00Z'),
      rangeStats: {
        ...baseStats,
        granularity: 'hour',
        trend: [
          { bucket: '2026-12-07T18:15:00+00:00', totalTokens: 320, inputTokens: 300, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
        ],
      },
    });
    expect(ktmSnap.trendBars).toHaveLength(24);
    expect(ktmSnap.trendBars[0].total).toBe(320);
    expect(ktmSnap.trendBars[0].isToday).toBe(true);

    // Asia/Kolkata (+05:30): local 2026-12-16 09:00 = 2026-12-16T03:30:00Z
    const istSnap = buildHomeTelemetrySnapshot({
      ...baseInput,
      range: 'today',
      timeZone: 'Asia/Kolkata',
      now: new Date('2026-12-16T03:45:00Z'),
      rangeStats: {
        ...baseStats,
        granularity: 'hour',
        trend: [
          { bucket: '2026-12-16T03:30:00Z', totalTokens: 500, inputTokens: 450, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
        ],
      },
    });
    expect(istSnap.trendBars[9].total).toBe(500);
    expect(istSnap.trendBars[9].isToday).toBe(true);
  });

  it('P1-07: exact local midnight today request guarantees start < end', () => {
    const req = homeRangeRequest('today', new Date('2026-12-16T00:00:00.000+08:00'), 'Asia/Shanghai');
    expect(Date.parse(req.end!)).toBeGreaterThan(Date.parse(req.start!));
  });

  it('P1-08: annual trend covers every calendar month of the 365-day rolling window with zero dropped first-month data', () => {
    // On 2026-12-16, rolling 365 days starts 2025-12-17 -> spans 13 unique calendar months (2025-12..2026-12)
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      range: 'all',
      rangeStats: {
        ...baseStats,
        trend: [
          { bucket: '2025-12-17T00:00:00+08:00', totalTokens: 777, inputTokens: 700, outputTokens: 77, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
          { bucket: '2026-12-16T00:00:00+08:00', totalTokens: 223, inputTokens: 200, outputTokens: 23, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
        ],
      },
    });
    expect(snap.trendBars).toHaveLength(13);
    expect(new Set(snap.trendBars.map((b) => b.key)).size).toBe(13);
    expect(snap.trendBars[0].key).toBe('2025-12');
    expect(snap.trendBars[0].total).toBe(777);
    expect(snap.trendBars[12].key).toBe('2026-12');
    expect(snap.trendBars[12].total).toBe(223);
    expect(snap.trendBars.reduce((s, b) => s + b.total, 0)).toBe(1000);
  });

  it('P0-06 & P0-07: strict canDisplayLiveQuota gate blocks unavailable, checking, TTL-expired, and cached snapshots; minRemaining matches 12% pool', () => {
    const nowMs = Date.parse('2026-12-16T01:00:00Z');
    const freshCheckedAt = new Date(nowMs - 60_000).toISOString();
    const sevenDaysAgo = new Date(nowMs - 7 * 86_400_000).toISOString();
    const futureReset = new Date(nowMs + 3_600_000).toISOString();
    const pastReset = new Date(nowMs - 3_600_000).toISOString();

    const makeAuth = (
      status: AntigravityAuthSnapshot['status'],
      overrides: { cached?: boolean; checkedAt?: string; resetsAt?: string; activeAccountId?: string | null; authKind?: AntigravityAuthSnapshot['authKind'] } = {},
    ): AntigravityAuthSnapshot => ({
      status,
      backendAvailable: true,
      activeAccountId: overrides.activeAccountId !== undefined ? overrides.activeAccountId : 'oauth-a',
      authKind: overrides.authKind ?? 'google_oauth',
      checkedAt: freshCheckedAt,
      accounts: [
        {
          id: 'oauth-a',
          email: 'a@example.com',
          displayName: 'Account A',
          authKind: 'google_oauth',
          geminiDir: null,
          active: true,
          lastVerifiedAt: null,
          usage: {
            status: 'ok',
            checkedAt: overrides.checkedAt ?? freshCheckedAt,
            cached: overrides.cached ?? false,
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'wk', name: 'Weekly', window: 'weekly', remainingPercent: 12, usedPercent: 88, resetsAt: overrides.resetsAt ?? futureReset },
                ],
              },
            ],
          },
        },
      ],
    });

    // ADC never falls back to oauth-a
    const adc = buildAntigravityProviderQuota({
      snapshot: makeAuth('signed_in', { activeAccountId: 'adc', authKind: 'vertex' }),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(adc.status).toBe('unsupported');
    expect(adc.canDisplayLiveQuota).toBe(false);
    expect(adc.pools).toEqual([]);

    // unavailable + backendAvailable=true MUST block
    const unavail = buildAntigravityProviderQuota({
      snapshot: makeAuth('unavailable'),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(unavail.status).toBe('unavailable');
    expect(unavail.canDisplayLiveQuota).toBe(false);
    expect(unavail.pools).toEqual([]);

    // checking + existing account MUST block (loading, no live pools)
    const checking = buildAntigravityProviderQuota({
      snapshot: makeAuth('checking'),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(checking.status).toBe('loading');
    expect(checking.canDisplayLiveQuota).toBe(false);
    expect(checking.pools).toEqual([]);

    // signed_in + 7-day-old non-cached snapshot -> stale_ttl, NOT live!
    const oldNonCached = buildAntigravityProviderQuota({
      snapshot: makeAuth('signed_in', { cached: false, checkedAt: sevenDaysAgo }),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(oldNonCached.freshness).toBe('stale_ttl');
    expect(oldNonCached.canDisplayLiveQuota).toBe(false);
    expect(oldNonCached.hasHistoricalQuota).toBe(true);

    // signed_in + fresh cached snapshot -> cached, NOT live!
    const freshCached = buildAntigravityProviderQuota({
      snapshot: makeAuth('signed_in', { cached: true, checkedAt: freshCheckedAt }),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(freshCached.freshness).toBe('cached');
    expect(freshCached.canDisplayLiveQuota).toBe(false);
    expect(freshCached.hasHistoricalQuota).toBe(true);

    // signed_in + fresh non-cached + future reset -> strictly LIVE!
    const live = buildAntigravityProviderQuota({
      snapshot: makeAuth('signed_in', { cached: false, checkedAt: freshCheckedAt }),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(live.freshness).toBe('live');
    expect(live.canDisplayLiveQuota).toBe(true);
    expect(live.hasHistoricalQuota).toBe(false);
    expect(QUOTA_LIVE_TTL_MS).toBeGreaterThan(0);

    // Reset passed: both primaryPool AND accounts[0].minRemaining keep 12% (never inflated to 100%)
    const resetPassed = buildAntigravityProviderQuota({
      snapshot: makeAuth('signed_in', { resetsAt: pastReset }),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(resetPassed.freshness).toBe('stale_reset_passed');
    expect(resetPassed.canDisplayLiveQuota).toBe(false);
    expect(resetPassed.primaryPool?.weekly?.remainingPercent).toBe(12);
    expect(resetPassed.accounts[0].minRemaining).toBe(12);
  });

  it('P0-09: cross-surface secondary cache seeding never contaminates Surface B with Surface A snapshots', async () => {
    // 1. Seed Surface B with account "same" -> B@example.invalid
    activateSurface('surface-b');
    seedCachedAntigravityUsages(
      [
        {
          id: 'same',
          email: 'B@example.invalid',
          displayName: 'B',
          authKind: 'google_oauth',
          geminiDir: null,
          active: true,
          lastVerifiedAt: null,
          usage: {
            status: 'ok',
            accountId: 'same',
            accountEmail: 'B@example.invalid',
            groups: [],
            checkedAt: '2026-12-16T01:00:00Z',
            cached: false,
          },
        },
      ],
      'surface-b',
    );
    expect(getCachedAntigravityUsage('same', { allowStale: true, surfaceId: 'surface-b' })?.accountEmail).toBe('B@example.invalid');

    // 2. Switch to Surface A where "same" has a NEWER checkedAt and another account "other" lacks usage
    const scopeA = activateSurface('surface-a');
    useAntigravityAuthStore.setState({
      snapshot: {
        status: 'signed_in',
        backendAvailable: true,
        activeAccountId: 'same',
        authKind: 'google_oauth',
        checkedAt: '2026-12-16T02:00:00Z',
        accounts: [
          {
            id: 'same',
            email: 'A@example.invalid',
            displayName: 'A',
            authKind: 'google_oauth',
            geminiDir: null,
            active: true,
            lastVerifiedAt: null,
            usage: {
              status: 'ok',
              accountId: 'same',
              accountEmail: 'A@example.invalid',
              groups: [],
              checkedAt: '2026-12-16T02:00:00Z',
              cached: false,
            },
          },
          {
            id: 'other',
            email: 'other@example.invalid',
            displayName: 'Other',
            authKind: 'google_oauth',
            geminiDir: null,
            active: false,
            lastVerifiedAt: null,
          },
        ],
      },
    });

    // 3. Start refresh on Surface A for "other", reject with SurfaceChangedError after switching back to Surface B
    vi.spyOn(runtime, 'isDesktopRuntime').mockReturnValue(true);
    let rejectInvoke!: (err: unknown) => void;
    vi.spyOn(api, 'invoke').mockImplementation(
      () => new Promise((_, reject) => {
        rejectInvoke = reject;
      }),
    );

    const pending = useAntigravityAuthStore.getState().refreshAccountUsage('other', { force: true });

    // 4. Switch back to Surface B while A's request is in flight, then reject A's request
    activateSurface('surface-b');
    rejectInvoke(new SurfaceChangedError(scopeA.surfaceId, scopeA.epoch, 'flint_agy_auth_usage'));
    const lateResult = await pending;
    expect(lateResult).toBeNull();

    // 5. Surface B's cache for "same" MUST remain B@example.invalid (zero contamination from Surface A!)
    expect(getCachedAntigravityUsage('same', { allowStale: true, surfaceId: 'surface-b' })?.accountEmail).toBe('B@example.invalid');
  });

  it('P1-18 & Round 3: strict Antigravity channel matcher rejects not-antigravity and non-Agy protocols named Antigravity', () => {
    expect(isAntigravityChannel({ name: 'not-antigravity', key: 'custom:not-antigravity' })).toBe(false);
    expect(isAntigravityChannel({ name: 'Antigravity', key: 'custom-1', protocol: 'openai' })).toBe(false);
    expect(isAntigravityChannel({ name: 'Antigravity', key: 'custom-2', protocol: 'anthropic' })).toBe(false);
    expect(isAntigravityChannel({ name: 'Antigravity', key: 'g-antigravity' })).toBe(true);
    expect(isAntigravityChannel({ name: 'Proxy', protocol: 'acp:antigravity' })).toBe(true);
  });

  it('P0-03 Round 3: unrounded coverage never promotes 999/1000 to exact/100% and never claims 100% when anomalous records excluded', () => {
    // 999 / 1000 -> MUST stay 'partial' and 99% (never rounded to 100% exact!)
    expect(
      resolveCacheHitTelemetry({ cacheRead: 500, cacheReportedInput: 999, totalInput: 1000 }),
    ).toEqual({
      rate: 500 / 999,
      pct: 50.1,
      quality: 'partial',
      coveragePct: 99,
    });

    // Exclusive valid (raw input=100, comp input=200, read=100) + Anomalous excluded (raw input=100, read=101)
    // Total raw input=200, comparable raw input=100 -> coverage MUST be 50% partial (never 100%!)
    expect(
      resolveCacheHitTelemetry({
        cacheRead: 201,
        cacheReportedInput: 200,
        cacheComparableRead: 100,
        cacheComparableInput: 200,
        cacheComparableRawInput: 100,
        cacheUncomparableRequests: 1,
        totalInput: 200,
      }),
    ).toEqual({
      rate: 0.5,
      pct: 50,
      quality: 'partial',
      coveragePct: 50,
    });

    // Same mixed anomalous case WITHOUT raw coverage field -> coveragePct MUST be null (never 100%!)
    expect(
      resolveCacheHitTelemetry({
        cacheRead: 201,
        cacheReportedInput: 200,
        cacheComparableRead: 100,
        cacheComparableInput: 200,
        totalInput: 200,
      }),
    ).toEqual({
      rate: 0.5,
      pct: 50,
      quality: 'partial',
      coveragePct: null,
    });

    // P0-10: Exclusive full-cache record (totalInput=0, compRead=100, compInput=100, uncomparable=0) -> 100% exact!
    expect(
      resolveCacheHitTelemetry({
        cacheRead: 100,
        cacheReportedInput: 0,
        cacheComparableRead: 100,
        cacheComparableInput: 100,
        cacheComparableRawInput: 0,
        cacheUncomparableRequests: 0,
        totalInput: 0,
      }),
    ).toEqual({
      rate: 1,
      pct: 100,
      quality: 'exact',
      coveragePct: 100,
    });
  });

  it('P1-A Round 3: short ranges with dedicated annualStats still render all 365 days without dropping earliest day', () => {
    const now = new Date('2026-12-06T12:00:00+08:00');
    const annualStats: UsageStatistics = {
      ...baseStats,
      trend: [
        { bucket: '2025-12-07T00:00:00+08:00', totalTokens: 41, inputTokens: 40, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null },
      ],
    };
    for (const r of ['today', '7d', '30d', '90d', 'all'] as const) {
      const snap = buildHomeTelemetrySnapshot({
        ...baseInput,
        range: r,
        now,
        annualStats,
        annualStatus: 'ready',
      });
      expect(snap.heatDays).toHaveLength(365);
      expect(snap.heatDays[0].date).toBe('2025-12-07');
      expect(snap.heatDays[0].total).toBe(41);
      expect(snap.heatDays.reduce((s, d) => s + d.total, 0)).toBe(41);
    }
  });

  it('P1-D Round 3: missing or far-future checkedAt timestamps never pass the live quota gate', () => {
    const nowMs = Date.parse('2026-12-16T01:00:00Z');
    const normalizedMissing = normalizeAntigravityUsageSnapshot({
      status: 'ok',
      groups: [{ name: 'Gemini', buckets: [{ id: 'w', window: 'weekly', remainingPercent: 80 }] }],
      cached: false,
    });
    expect(normalizedMissing.checkedAt).toBe('');

    const makeWithCheckedAt = (checkedAt: string): AntigravityAuthSnapshot => ({
      status: 'signed_in',
      backendAvailable: true,
      activeAccountId: 'oauth-a',
      authKind: 'google_oauth',
      checkedAt: new Date(nowMs).toISOString(),
      accounts: [
        {
          id: 'oauth-a',
          email: 'a@example.com',
          displayName: 'A',
          authKind: 'google_oauth',
          geminiDir: null,
          active: true,
          lastVerifiedAt: null,
          usage: {
            status: 'ok',
            checkedAt,
            cached: false,
            groups: [
              {
                name: 'Gemini',
                buckets: [{ id: 'w', name: 'Weekly', window: 'weekly', remainingPercent: 80, usedPercent: 20 }],
              },
            ],
          },
        },
      ],
    });

    const missingQuota = buildAntigravityProviderQuota({
      snapshot: makeWithCheckedAt(''),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(missingQuota.canDisplayLiveQuota).toBe(false);
    expect(missingQuota.freshness).toBe('stale_ttl');

    const future24h = new Date(nowMs + 24 * 3_600_000).toISOString();
    expect(formatUsageAge(future24h, nowMs)).toBe('时间戳异常');
    const futureQuota = buildAntigravityProviderQuota({
      snapshot: makeWithCheckedAt(future24h),
      viewingAccountId: null,
      refreshingUsageAccountId: null,
      switchingAccountId: null,
      nowMs,
    });
    expect(futureQuota.canDisplayLiveQuota).toBe(false);
    expect(futureQuota.freshness).toBe('stale_ttl');
  });

  it('Round 3: duplicate-named channels keep distinct model leaderboard keys and surface partialPriced', () => {
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      rangeStats: {
        ...baseStats,
        byChannel: [
          {
            ...entry('ch-1', 100),
            name: 'SharedName',
            models: [entry('gpt-4o-mini', 100, { inputTokens: 80, outputTokens: 20, referenceCostUsd: 0.01 })],
          },
          {
            ...entry('ch-2', 200),
            name: 'SharedName',
            models: [entry('gpt-4o-mini', 200, { inputTokens: 160, outputTokens: 40, authentication: 'subscription' })],
          },
        ],
      },
    });
    expect(snap.modelsLeaderboard).toHaveLength(2);
    expect(new Set(snap.modelsLeaderboard.map((m) => m.key)).size).toBe(2);
  });

  it('Round 4 P1 regression: projected Antigravity channel without backend protocol stays matched while custom openai Antigravity stays rejected', () => {
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      rangeStats: {
        ...baseStats,
        totalTokens: 1000,
        byChannel: [
          {
            ...entry('g-antigravity', 999),
            name: 'Antigravity',
            // Legacy/Tauri ledger omits `protocol`; projection sets display `protocol` to model names
            protocol: undefined,
            models: [entry('gemini-4-neon', 999, { inputTokens: 800, outputTokens: 199, referenceCostUsd: 0.05 })],
          },
          {
            ...entry('custom-agy-proxy', 1),
            name: 'Antigravity',
            protocol: 'openai',
            models: [entry('custom-sub-model', 1, { inputTokens: 1, outputTokens: 0, authentication: 'subscription' })],
          },
        ],
      },
    });

    const officialProjected = snap.channels.find((c) => c.key === 'g-antigravity');
    const customProjected = snap.channels.find((c) => c.key === 'custom-agy-proxy');

    expect(officialProjected).toBeDefined();
    expect(officialProjected?.protocol).toBe('gemini-4-neon');
    expect(officialProjected?.rawProtocol).toBeNull();
    expect(isAntigravityChannel(officialProjected)).toBe(true);

    expect(customProjected).toBeDefined();
    expect(customProjected?.rawProtocol).toBe('openai');
    expect(isAntigravityChannel(customProjected)).toBe(false);
  });

  it('Round 4 P2: partial priced token coverage (999/1000) caps priceCoveragePct at 99% instead of rounding to 100%', () => {
    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      rangeStats: {
        ...baseStats,
        totalTokens: 1000,
        byChannel: [
          {
            ...entry('ch-paid', 999),
            name: 'OpenAI Direct',
            protocol: 'openai',
            models: [entry('gpt-4o-mini', 999, { inputTokens: 800, outputTokens: 199, referenceCostUsd: 0.05 })],
          },
          {
            ...entry('ch-sub', 1),
            name: 'Sub Channel',
            protocol: 'acp:antigravity',
            models: [entry('gemini-4-neon', 1, { inputTokens: 1, outputTokens: 0, authentication: 'subscription' })],
          },
        ],
      },
    });

    expect(snap.hasPricedUsage).toBe(true);
    expect(snap.unpricedTokens).toBe(1);
    expect(snap.priceCoveragePct).toBe(99);
  });

  it('deduplicates shadow assistant workspaces sharing the same canonical assistant id without double-counting', () => {
    const primaryWs = {
      id: 'local_4c10dbe68132ea6a9dd8a29cdfe96380',
      name: '小熊',
      workspaceKind: 'assistant',
      rootPath: '/assistants/workspace',
      identity: { name: '小熊', avatar: 'flint-char:v1:tufts:24' },
    } as unknown as BuildHomeTelemetryInput['assistantWorkspaces'][number];
    const shadowWs = {
      id: 'local_84c21a1ddb11aa45905591a4d3457a29',
      assistantId: 'local_4c10dbe68132ea6a9dd8a29cdfe96380',
      name: 'Assistant local_4c10dbe68132ea6a9dd8a29cdfe96380',
      workspaceKind: 'assistant',
      rootPath: '/assistants/workspace-local_4c10dbe68132ea6a9dd8a29cdfe96380',
    } as unknown as BuildHomeTelemetryInput['assistantWorkspaces'][number];

    const snap = buildHomeTelemetrySnapshot({
      ...baseInput,
      assistantWorkspaces: [shadowWs, primaryWs],
      rangeStats: {
        ...baseStats,
        totalTokens: 1_840_000,
        byAssistant: [entry('local_4c10dbe68132ea6a9dd8a29cdfe96380', 1_840_000)],
      },
      focusedStats: null,
    });

    expect(snap.agents).toHaveLength(1);
    expect(snap.agents[0].id).toBe('local_4c10dbe68132ea6a9dd8a29cdfe96380');
    expect(snap.agents[0].workspaceId).toBe('local_4c10dbe68132ea6a9dd8a29cdfe96380');
    expect(snap.agents[0].name).toBe('小熊');
    expect(snap.agents[0].tokens).toBe(1_840_000);
    expect(snap.agents[0].focusTokens).toBe(1_840_000);
  });
});
