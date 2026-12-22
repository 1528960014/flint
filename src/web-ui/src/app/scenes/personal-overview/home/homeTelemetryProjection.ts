import type { UsageStatistics, UsageStatisticsEntry, UsageChannel } from '@/infrastructure/api/tokenUsageStatisticsApi';
import { createCalendarDateKeyFormatter } from '@/infrastructure/i18n/core/I18nService';
import { isChiefAssistantWorkspace, type SuperAgentOverview } from '@/core/super-agent';
import { colorForAssistant, isActiveDelegationStatus, isActiveWorkerStatus, shortEngineBadge } from '@/app/scenes/super-agent/superAgentViewModel';
import { parseAssistantAvatarValue } from '@/app/components/AssistantAvatar/assistantAvatarSelection';
import { getCachedCharacterAccent } from '@/shared/character-engine';
import { resolveAssistantName } from '@/shared/utils/assistantName';
import type { WorkspaceInfo } from '@/shared/types';
import { estimateModelCost } from './homePricing';
import type {
  HomeAgentNode,
  HomeAnnualActivityStatus,
  HomeCacheHitQuality,
  HomeChannelNode,
  HomeHeatDay,
  HomeModelRankItem,
  HomeSelection,
  HomeTelemetrySnapshot,
  HomeTimeRange,
  HomeTopologyEdge,
  HomeTrendBarPoint,
} from './homeTelemetryTypes';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const HEATMAP_DAYS = 364;
export const rangeDays = (range: HomeTimeRange) => ({ today: 1, '7d': 7, '30d': 30, '90d': 90, all: 365 })[range];

/** Localized display strings + locale for Intl formatting, injected by the hook layer (tests fall back to zh-CN). */
export interface HomeTelemetryLabels {
  /** BCP-47 locale for Intl weekday/month formatting. */
  locale: string;
  /** Localized 'today' prefix for hourly trend full labels (e.g. 今日 / Today). */
  todayPrefix: string;
  /** Localized month-to-date suffix for the current calendar month bucket. */
  monthToDate: string;
  /** Localized suffix for a partially covered first month bucket (e.g. （3日起）). */
  sinceDay: (day: number) => string;
}

const DEFAULT_HOME_TELEMETRY_LABELS: HomeTelemetryLabels = {
  locale: 'zh-CN',
  todayPrefix: '今日',
  monthToDate: '（本月至今）',
  sinceDay: (day) => `（${day}日起）`,
};

function monthShortFormatter(locale: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'short' });
  } catch {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', month: 'short' });
  }
}

function weekdayShortFormatter(locale: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: 'short' });
  } catch {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', weekday: 'short' });
  }
}

export interface CacheHitResolution {
  rate: number | null;
  pct: number | null;
  quality: HomeCacheHitQuality;
  coveragePct: number | null;
}

/**
 * Computes honest integer coverage % and exact completeness from UNROUNDED raw counts (P0-03).
 * Never promotes an incomplete fraction (e.g. 999 / 1000) to 100% or 'exact'.
 */
function computeHonestCoverage(
  coveredRaw: number,
  totalRaw: number | null,
  hasExcludedRequests: boolean,
): { coveragePct: number | null; isComplete: boolean } {
  if (totalRaw === null) {
    return { coveragePct: null, isComplete: !hasExcludedRequests };
  }
  if (totalRaw <= 0) {
    // E.g. Exclusive full-cache request where raw uncached input is legitimately 0
    return { coveragePct: hasExcludedRequests ? null : 100, isComplete: !hasExcludedRequests };
  }
  const safeCovered = Math.max(0, coveredRaw);
  const isComplete = safeCovered >= totalRaw && !hasExcludedRequests;
  if (isComplete) {
    return { coveragePct: 100, isComplete: true };
  }
  if (safeCovered <= 0) {
    return { coveragePct: 0, isComplete: false };
  }
  // Strictly incomplete coverage: never display misleading 100% (999/1000 -> 99%, 1/1000 -> 1%)
  const pct = Math.max(1, Math.min(99, Math.round((Math.min(safeCovered, totalRaw) / totalRaw) * 100)));
  return { coveragePct: pct, isComplete: false };
}

/**
 * Single authoritative cache-hit resolver shared across KPIs, gauge, channels,
 * models, trend bars, and poster.
 *
 * Rules (P0-01 / P0-03 / P0-10):
 * - NEVER switches formula at a `read > reported` threshold cliff.
 * - Prefers protocol-verified `cacheComparableRead` / `cacheComparableInput`
 *   emitted by Rust (`token_stats.rs`), including Exclusive 0-fresh-input full-cache records.
 * - Distinguishes explicit zero denominator (`cacheReportedInput === 0`) from
 *   omitted field (`cacheReportedInput === undefined`): explicit 0 NEVER falls
 *   back to `backendRate`.
 * - Determines `exact` vs `partial` strictly from UNROUNDED raw counts and
 *   `cacheUncomparableRequests` — never upgrades 999/1000 to `exact` or 100%,
 *   and never claims 100% coverage when anomalous records were excluded.
 */
export function resolveCacheHitTelemetry(params: {
  cacheRead?: number;
  cacheReportedInput?: number;
  cacheComparableRead?: number;
  cacheComparableInput?: number;
  cacheComparableRawInput?: number;
  cacheUncomparableRequests?: number;
  totalInput?: number;
  backendRate?: number | null;
}): CacheHitResolution {
  const totalInput =
    params.totalInput != null && Number.isFinite(params.totalInput)
      ? Math.max(0, params.totalInput)
      : null;

  // Path A: Protocol-verified comparable numerator & denominator from Rust daemon
  if (params.cacheComparableInput !== undefined) {
    const compInput = Number.isFinite(params.cacheComparableInput)
      ? Math.max(0, params.cacheComparableInput)
      : 0;
    const compRead =
      params.cacheComparableRead != null && Number.isFinite(params.cacheComparableRead)
        ? Math.max(0, params.cacheComparableRead)
        : 0;
    if (compInput <= 0 || compRead > compInput) {
      return {
        rate: null,
        pct: null,
        quality: 'unavailable',
        coveragePct: totalInput != null && totalInput > 0 ? 0 : null,
      };
    }
    const rate = Math.max(0, Math.min(1, compRead / compInput));
    const pct = Math.round(rate * 1000) / 10;
    const rawRead =
      params.cacheRead != null && Number.isFinite(params.cacheRead)
        ? Math.max(0, params.cacheRead)
        : compRead;
    const excludedAnomalous = rawRead > compRead;
    const hasExcluded = excludedAnomalous || (params.cacheUncomparableRequests ?? 0) > 0;

    if (params.cacheComparableRawInput !== undefined) {
      const cov = computeHonestCoverage(params.cacheComparableRawInput, totalInput, hasExcluded);
      return {
        rate,
        pct,
        quality: cov.isComplete ? 'exact' : 'partial',
        coveragePct: cov.coveragePct,
      };
    }

    // Without explicit raw input coverage when anomalous records were excluded,
    // we cannot recover exact raw coverage -> report 'partial' with null coverage (never misleading 100%!)
    if (hasExcluded) {
      return {
        rate,
        pct,
        quality: 'partial',
        coveragePct: null,
      };
    }

    const reported =
      params.cacheReportedInput !== undefined && Number.isFinite(params.cacheReportedInput)
        ? Math.max(0, params.cacheReportedInput)
        : compInput;
    const cov = computeHonestCoverage(reported, totalInput, false);
    return {
      rate,
      pct,
      quality: cov.isComplete ? 'exact' : 'partial',
      coveragePct: cov.coveragePct,
    };
  }

  // Path B: Explicit cacheReportedInput provided (older daemon or direct caller)
  if (params.cacheReportedInput !== undefined) {
    const reported = Number.isFinite(params.cacheReportedInput)
      ? Math.max(0, params.cacheReportedInput)
      : 0;
    const read =
      params.cacheRead != null && Number.isFinite(params.cacheRead)
        ? Math.max(0, params.cacheRead)
        : 0;

    // Explicit 0 denominator HARD-BLOCKS backendRate fallback (P0-03)
    if (reported <= 0) {
      return {
        rate: null,
        pct: null,
        quality: 'unavailable',
        coveragePct: totalInput != null && totalInput > 0 ? 0 : null,
      };
    }

    // Inconsistent `read > reported` without verified exclusive semantics -> unavailable (no 50.2% cliff, P0-01)
    if (read > reported) {
      return { rate: null, pct: null, quality: 'unavailable', coveragePct: null };
    }

    const rate = Math.max(0, Math.min(1, read / reported));
    const pct = Math.round(rate * 1000) / 10;
    const cov = computeHonestCoverage(reported, totalInput, false);
    return {
      rate,
      pct,
      quality: cov.isComplete ? 'exact' : 'partial',
      coveragePct: cov.coveragePct,
    };
  }

  // Path C: Legacy host genuinely omitted denominator fields — accept in-bounds backendRate as 'partial'
  const read =
    params.cacheRead != null && Number.isFinite(params.cacheRead)
      ? Math.max(0, params.cacheRead)
      : 0;
  const bRate = params.backendRate;
  if (bRate != null && Number.isFinite(bRate) && bRate >= 0 && bRate <= 1) {
    if (read > 0 && bRate === 0) {
      return { rate: null, pct: null, quality: 'unavailable', coveragePct: null };
    }
    const pct = Math.round(bRate * 1000) / 10;
    return { rate: bRate, pct, quality: 'partial', coveragePct: null };
  }

  return { rate: null, pct: null, quality: 'unavailable', coveragePct: null };
}

interface RawBucketAgg {
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  comparableRead: number;
  comparableInput: number;
  comparableRawInput: number;
  allHaveComparableRaw: boolean;
  uncomparableRequests: number;
  reportedInput: number;
  hasUncomparable: boolean;
  hasInferredDenominator: boolean;
  hasMissingZeroDenominator: boolean;
  legacyZeroRateCount: number;
  pointCount: number;
}

function emptyAgg(): RawBucketAgg {
  return {
    total: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    comparableRead: 0,
    comparableInput: 0,
    comparableRawInput: 0,
    allHaveComparableRaw: true,
    uncomparableRequests: 0,
    reportedInput: 0,
    hasUncomparable: false,
    hasInferredDenominator: false,
    hasMissingZeroDenominator: false,
    legacyZeroRateCount: 0,
    pointCount: 0,
  };
}

function addTrendToAgg(agg: RawBucketAgg, point: UsageStatistics['trend'][number]): void {
  const total = point.totalTokens ?? (point.inputTokens + point.outputTokens);
  agg.total += total;
  agg.input += point.inputTokens;
  agg.output += point.outputTokens;
  agg.cacheRead += point.cacheReadTokens;
  agg.cacheWrite += point.cacheWriteTokens;
  agg.pointCount += 1;

  // Path A: Authoritative Rust comparable counters on UsageTrendPoint (P0-02 & P0-03)
  if (point.cacheComparableInputTokens !== undefined) {
    const compInput = Math.max(0, point.cacheComparableInputTokens);
    const compRead = Math.max(0, point.cacheComparableReadTokens ?? 0);
    const reported = Math.max(0, point.cacheReportedInputTokens ?? compInput);
    if (point.cacheComparableRawInputTokens !== undefined) {
      agg.comparableRawInput += Math.max(0, point.cacheComparableRawInputTokens);
    } else {
      agg.allHaveComparableRaw = false;
    }
    agg.uncomparableRequests += Math.max(0, point.cacheUncomparableRequests ?? 0);
    if (compInput > 0 && compRead <= compInput) {
      agg.comparableRead += compRead;
      agg.comparableInput += compInput;
      agg.reportedInput += reported;
    } else if (compRead > compInput) {
      agg.hasUncomparable = true;
    }
    if (point.cacheReadTokens > compRead) {
      agg.hasUncomparable = true;
    }
    return;
  }

  agg.allHaveComparableRaw = false;

  // Path B: Explicit cacheReportedInputTokens on UsageTrendPoint
  if (point.cacheReportedInputTokens !== undefined) {
    const reported = Math.max(0, point.cacheReportedInputTokens);
    const read = Math.max(0, point.cacheReadTokens);
    if (reported > 0) {
      if (read <= reported) {
        agg.comparableRead += read;
        agg.comparableInput += reported;
        agg.reportedInput += reported;
      } else {
        agg.hasUncomparable = true;
      }
    }
    return;
  }

  // Path C: Legacy host without trend denominator fields — NEVER assume inputTokens for rate === 0 (P0-02)
  const rate = point.cacheHitRate;
  if (rate != null && Number.isFinite(rate) && rate >= 0) {
    if (rate > 1) {
      agg.hasUncomparable = true;
    } else if (rate === 0) {
      if (point.cacheReadTokens > 0) {
        agg.hasUncomparable = true;
      } else {
        agg.legacyZeroRateCount += 1;
        agg.hasMissingZeroDenominator = true;
      }
    } else if (point.cacheReadTokens > 0) {
      const inferredReported = point.cacheReadTokens / rate;
      agg.comparableRead += point.cacheReadTokens;
      agg.comparableInput += inferredReported;
      agg.reportedInput += inferredReported;
      agg.hasInferredDenominator = true;
    }
  }
}

function mergeAgg(target: RawBucketAgg, src: RawBucketAgg): void {
  target.total += src.total;
  target.input += src.input;
  target.output += src.output;
  target.cacheRead += src.cacheRead;
  target.cacheWrite += src.cacheWrite;
  target.comparableRead += src.comparableRead;
  target.comparableInput += src.comparableInput;
  target.comparableRawInput += src.comparableRawInput;
  target.allHaveComparableRaw = target.allHaveComparableRaw && src.allHaveComparableRaw;
  target.uncomparableRequests += src.uncomparableRequests;
  target.reportedInput += src.reportedInput;
  target.hasUncomparable = target.hasUncomparable || src.hasUncomparable;
  target.hasInferredDenominator = target.hasInferredDenominator || src.hasInferredDenominator;
  target.hasMissingZeroDenominator = target.hasMissingZeroDenominator || src.hasMissingZeroDenominator;
  target.legacyZeroRateCount += src.legacyZeroRateCount;
  target.pointCount += src.pointCount;
}

function resolveAggCacheHit(agg: RawBucketAgg): {
  rate: number | null;
  quality: HomeCacheHitQuality;
  coveragePct: number | null;
} {
  if (agg.hasMissingZeroDenominator) {
    // Only a single unmerged legacy point with explicit 0% rate can display 0% (as 'partial').
    // Multi-point merges with missing zero-hit denominator MUST NOT fabricate a weighted rate (P0-02).
    if (agg.pointCount === 1 && agg.legacyZeroRateCount === 1 && agg.comparableInput === 0 && !agg.hasUncomparable) {
      return { rate: 0, quality: 'partial', coveragePct: null };
    }
    return { rate: null, quality: 'unavailable', coveragePct: null };
  }

  if (agg.comparableInput > 0 && agg.comparableRead <= agg.comparableInput) {
    const rate = Math.max(0, Math.min(1, agg.comparableRead / agg.comparableInput));
    const hasExcluded = agg.hasUncomparable || agg.uncomparableRequests > 0;
    if (agg.allHaveComparableRaw && agg.pointCount > 0) {
      const cov = computeHonestCoverage(agg.comparableRawInput, agg.input, hasExcluded);
      const quality: HomeCacheHitQuality =
        cov.isComplete && !agg.hasInferredDenominator ? 'exact' : 'partial';
      return { rate, quality, coveragePct: cov.coveragePct };
    }
    if (hasExcluded) {
      return { rate, quality: 'partial', coveragePct: null };
    }
    const cov = computeHonestCoverage(agg.reportedInput, agg.input, false);
    const quality: HomeCacheHitQuality =
      cov.isComplete && !agg.hasInferredDenominator ? 'exact' : 'partial';
    return { rate, quality, coveragePct: cov.coveragePct };
  }

  return {
    rate: null,
    quality: 'unavailable',
    coveragePct: agg.input > 0 ? 0 : null,
  };
}

function findLocalMidnightMs(targetIsoDate: string, timeZone: string): number {
  const dateKey = createCalendarDateKeyFormatter(timeZone);
  const wall = Date.parse(`${targetIsoDate}T00:00:00Z`);
  let lo = wall - DAY_MS;
  let hi = wall + DAY_MS;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (dateKey(new Date(mid)) < targetIsoDate) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function buildTodayHourlyBars(
  stats: UsageStatistics | null,
  timeZone: string,
  now: Date,
  labels: HomeTelemetryLabels,
): HomeTrendBarPoint[] {
  const dateKey = createCalendarDateKeyFormatter(timeZone);
  const todayKey = dateKey(now);
  const nextDayKey = new Date(Date.parse(`${todayKey}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  const dayStartMs = findLocalMidnightMs(todayKey, timeZone);
  const dayEndMs = findLocalMidnightMs(nextDayKey, timeZone);
  const hourFormatter = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });
  const nowMs = now.getTime();

  // Authoritative source selection (P1-05): never mix day trend with hourOfDay!
  const hasAuthoritativeHourlyTrend = stats?.granularity === 'hour';
  const hasFallbackHourOfDay =
    !hasAuthoritativeHourlyTrend
    && Array.isArray(stats?.hourOfDay)
    && stats.hourOfDay.length === 24
    && stats.hourOfDay.some((v) => v > 0);

  // Enumerate real local hours spanning today: handles 23h/25h DST AND non-integer offsets (+05:30, +05:45, etc. - P1-06)
  const slots: Array<{ startMs: number; endMs: number; wallHour: number; dupIndex: number }> = [];
  const wallCounts = new Map<number, number>();
  for (let t = dayStartMs; t < dayEndMs; t += HOUR_MS) {
    const wallHour = Number(hourFormatter.format(new Date(t)));
    const seen = wallCounts.get(wallHour) ?? 0;
    wallCounts.set(wallHour, seen + 1);
    slots.push({ startMs: t, endMs: Math.min(t + HOUR_MS, dayEndMs), wallHour, dupIndex: seen });
  }
  if (slots.length === 0) {
    for (let h = 0; h < 24; h += 1) {
      const startMs = dayStartMs + h * HOUR_MS;
      slots.push({ startMs, endMs: startMs + HOUR_MS, wallHour: h, dupIndex: 0 });
    }
  }

  if (hasAuthoritativeHourlyTrend) {
    const slotAggs = slots.map(() => emptyAgg());
    for (const point of stats?.trend ?? []) {
      const ms = new Date(point.bucket).getTime();
      if (!Number.isFinite(ms) || ms < dayStartMs || ms >= dayEndMs) continue;
      // Match by offset from local midnight (NEVER floor to UTC hour!) so +05:30 / +05:45 timezones work cleanly
      let idx = Math.floor((ms - dayStartMs) / HOUR_MS);
      if (idx < 0) idx = 0;
      if (idx >= slots.length) idx = slots.length - 1;
      while (idx > 0 && ms < slots[idx].startMs) idx -= 1;
      while (idx + 1 < slots.length && ms >= slots[idx].endMs) idx += 1;
      addTrendToAgg(slotAggs[idx], point);
    }

    return slots.map((slot, idx) => {
      const agg = slotAggs[idx];
      const hh = String(slot.wallHour).padStart(2, '0');
      const nextWall = Number(hourFormatter.format(new Date(slot.endMs)));
      const nextHh = String(nextWall).padStart(2, '0');
      const dstSuffix = (wallCounts.get(slot.wallHour) ?? 0) > 1
        ? (slot.dupIndex === 0 ? ' (DST)' : ' (STD)')
        : '';
      const cache = resolveAggCacheHit(agg);
      return {
        key: `${todayKey}T${slot.startMs}`,
        label: `${hh}:00${dstSuffix ? (slot.dupIndex === 0 ? 'a' : 'b') : ''}`,
        fullLabel: `${labels.todayPrefix} ${hh}:00–${nextHh}:00${dstSuffix}`,
        total: agg.total,
        input: agg.input,
        output: agg.output,
        cacheRead: agg.cacheRead,
        cacheWrite: agg.cacheWrite,
        cacheHitRate: cache.rate,
        cacheHitQuality: cache.quality,
        cacheCoveragePct: cache.coveragePct,
        isToday: slot.startMs <= nowMs && nowMs < slot.endMs,
        isFuture: slot.startMs > nowMs,
      };
    });
  }

  // Fallback to 24-bin hourOfDay only when host couldn't serve granularity='hour'
  return Array.from({ length: 24 }, (_, hour) => {
    const hh = String(hour).padStart(2, '0');
    const nextHh = String((hour + 1) % 24).padStart(2, '0');
    const nowWallHour = Number(hourFormatter.format(now));
    const total = hasFallbackHourOfDay ? (stats?.hourOfDay?.[hour] ?? 0) : 0;
    return {
      key: `${todayKey}Th${hh}`,
      label: `${hh}:00`,
      fullLabel: `${labels.todayPrefix} ${hh}:00–${nextHh}:00`,
      total,
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      cacheHitRate: null,
      cacheHitQuality: 'unavailable',
      cacheCoveragePct: null,
      isToday: hour === nowWallHour,
      isFuture: hour > nowWallHour,
    };
  });
}

function buildTrendBars(
  stats: UsageStatistics | null,
  timeZone: string,
  now: Date,
  range: HomeTimeRange,
  labels: HomeTelemetryLabels,
): HomeTrendBarPoint[] {
  if (range === 'today') {
    return buildTodayHourlyBars(stats, timeZone, now, labels);
  }

  const dateKey = createCalendarDateKeyFormatter(timeZone);
  const todayKey = dateKey(now);
  const todayUtc = Date.parse(`${todayKey}T00:00:00Z`);

  const dailyMap = new Map<string, RawBucketAgg>();
  for (const point of stats?.trend ?? []) {
    const date = new Date(point.bucket);
    if (!Number.isFinite(date.getTime())) continue;
    const key = dateKey(date);
    if (key > todayKey) continue;
    const agg = dailyMap.get(key) ?? emptyAgg();
    addTrendToAgg(agg, point);
    dailyMap.set(key, agg);
  }

  if (range === '7d' || range === '30d') {
    const daysCount = range === '7d' ? 7 : 30;
    const weekdayFmt = weekdayShortFormatter(labels.locale);
    const bars: HomeTrendBarPoint[] = [];
    for (let i = daysCount - 1; i >= 0; i -= 1) {
      const ts = todayUtc - i * DAY_MS;
      const d = new Date(ts);
      const iso = d.toISOString().slice(0, 10);
      const mmdd = iso.slice(5);
      const weekday = weekdayFmt.format(d);
      const agg = dailyMap.get(iso) ?? emptyAgg();
      const cache = resolveAggCacheHit(agg);
      bars.push({
        key: iso,
        label: range === '7d' ? weekday : mmdd,
        fullLabel: `${weekday} · ${mmdd}`,
        total: agg.total,
        input: agg.input,
        output: agg.output,
        cacheRead: agg.cacheRead,
        cacheWrite: agg.cacheWrite,
        cacheHitRate: cache.rate,
        cacheHitQuality: cache.quality,
        cacheCoveragePct: cache.coveragePct,
        isToday: iso === todayKey,
      });
    }
    return bars;
  }

  if (range === '90d') {
    // 13 rolling 7-day windows (earliest bucket may be 6 days) with explicit date spans (P1-08)
    const daysCount = 90;
    const bucketSpan = 7;
    const bucketCount = Math.ceil(daysCount / bucketSpan);
    const bars: HomeTrendBarPoint[] = [];
    for (let b = bucketCount - 1; b >= 0; b -= 1) {
      const endOffset = b * bucketSpan;
      const startOffset = Math.min(daysCount - 1, endOffset + bucketSpan - 1);
      const startIso = new Date(todayUtc - startOffset * DAY_MS).toISOString().slice(0, 10);
      const endIso = new Date(todayUtc - endOffset * DAY_MS).toISOString().slice(0, 10);
      const agg = emptyAgg();
      for (let dIdx = startOffset; dIdx >= endOffset; dIdx -= 1) {
        const iso = new Date(todayUtc - dIdx * DAY_MS).toISOString().slice(0, 10);
        const dayAgg = dailyMap.get(iso);
        if (dayAgg) mergeAgg(agg, dayAgg);
      }
      const cache = resolveAggCacheHit(agg);
      bars.push({
        key: `${startIso}..${endIso}`,
        label: endIso.slice(5),
        fullLabel: `${startIso.slice(5)} ~ ${endIso.slice(5)}`,
        total: agg.total,
        input: agg.input,
        output: agg.output,
        cacheRead: agg.cacheRead,
        cacheWrite: agg.cacheWrite,
        cacheHitRate: cache.rate,
        cacheHitQuality: cache.quality,
        cacheCoveragePct: cache.coveragePct,
        isToday: endIso === todayKey,
      });
    }
    return bars;
  }

  // 'all': cover EVERY natural calendar month spanned by the rolling 365-day window (12 or 13 unique YYYY-MM months)
  // so zero earliest-month data is ever dropped AND zero duplicate months exist (P1-08)!
  const startUtc = todayUtc - (rangeDays('all') - 1) * DAY_MS;
  const startIso = new Date(startUtc).toISOString().slice(0, 10);
  const startYear = Number(startIso.slice(0, 4));
  const startMonth = Number(startIso.slice(5, 7)); // 1..12
  const startDay = Number(startIso.slice(8, 10));
  const todayYear = Number(todayKey.slice(0, 4));
  const todayMonth = Number(todayKey.slice(5, 7)); // 1..12

  const startTotalMonths = startYear * 12 + (startMonth - 1);
  const todayTotalMonths = todayYear * 12 + (todayMonth - 1);

  const monthBuckets: Array<{ ym: string; year: number; month: number; agg: RawBucketAgg }> = [];
  const monthByYm = new Map<string, RawBucketAgg>();
  for (let tm = startTotalMonths; tm <= todayTotalMonths; tm += 1) {
    const y = Math.floor(tm / 12);
    const m = (tm % 12) + 1;
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    const agg = emptyAgg();
    monthByYm.set(ym, agg);
    monthBuckets.push({ ym, year: y, month: m, agg });
  }
  for (const [iso, dayAgg] of dailyMap) {
    if (iso < startIso) continue;
    const ym = iso.slice(0, 7);
    const target = monthByYm.get(ym);
    if (target) mergeAgg(target, dayAgg);
  }
  const firstMonth = monthBuckets[0]?.month;
  const monthFmt = monthShortFormatter(labels.locale);
  const isZhLocale = /^zh/i.test(labels.locale);
  return monthBuckets.map((mb, idx) => {
    const cache = resolveAggCacheHit(mb.agg);
    const isFirstMonth = idx === 0;
    const isCurrentMonth = idx === monthBuckets.length - 1;
    const showYear = isFirstMonth || mb.month === 1 || (isCurrentMonth && mb.month === firstMonth);
    const rangeSuffix = isCurrentMonth
      ? labels.monthToDate
      : isFirstMonth && startDay > 1
        ? labels.sinceDay(startDay)
        : '';
    const monthShort = monthFmt.format(new Date(Date.UTC(mb.year, mb.month - 1, 1)));
    return {
      key: mb.ym,
      label: showYear
        ? (isZhLocale
          ? `${String(mb.year).slice(-2)}/${monthShort}`
          : `${monthShort} ${String(mb.year).slice(-2)}`)
        : monthShort,
      fullLabel: isZhLocale
        ? `${mb.year}年${monthShort}${rangeSuffix}`
        : `${monthShort} ${mb.year}${rangeSuffix}`,
      total: mb.agg.total,
      input: mb.agg.input,
      output: mb.agg.output,
      cacheRead: mb.agg.cacheRead,
      cacheWrite: mb.agg.cacheWrite,
      cacheHitRate: cache.rate,
      cacheHitQuality: cache.quality,
      cacheCoveragePct: cache.coveragePct,
      isToday: isCurrentMonth,
    };
  });
}

function buildModelsLeaderboard(stats: UsageStatistics | null): HomeModelRankItem[] {
  if (!stats) return [];
  const totalTokens = stats.totalTokens || 0;

  // Prefer channel-attributed models + unroutedModels so pricing & authentication match top-level cost (P1-10)
  const useChannelModels = Boolean(stats.byChannel?.length || stats.unroutedModels?.length);
  if (useChannelModels) {
    const acc = new Map<string, {
      key: string;
      name: string;
      providerName: string | null;
      tokens: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      cacheWriteTokens: number;
      cacheReportedInput: number;
      allHaveReported: boolean;
      cacheComparableRead: number;
      cacheComparableInput: number;
      allHaveComparable: boolean;
      cacheComparableRawInput: number;
      allHaveComparableRaw: boolean;
      cacheUncomparableRequests: number;
      mergedRows: number;
      singleBackendRate: number | null;
      requests: number;
      costUSD: number;
      hasPriced: boolean;
      allPriced: boolean;
    }>();

    // Key by stable channel identity (`channelKey`) so duplicate channel display names never collide
    const ingest = (row: UsageStatisticsEntry, providerLabel: string | null, channelKey: string) => {
      if (row.tokens <= 0) return;
      const mapKey = `${channelKey}::${row.name}`;
      const cost = estimateModelCost(row, providerLabel ?? '');
      const hasReported = row.cacheReportedInputTokens !== undefined;
      const hasComparable = row.cacheComparableInputTokens !== undefined;
      const hasComparableRaw = row.cacheComparableRawInputTokens !== undefined;
      const existing = acc.get(mapKey);
      if (existing) {
        existing.tokens += row.tokens;
        existing.inputTokens += row.inputTokens ?? 0;
        existing.outputTokens += row.outputTokens ?? 0;
        existing.cachedTokens += row.cachedTokens ?? 0;
        existing.cacheWriteTokens += row.cacheWriteTokens ?? 0;
        existing.allHaveReported = existing.allHaveReported && hasReported;
        existing.cacheReportedInput += row.cacheReportedInputTokens ?? 0;
        existing.allHaveComparable = existing.allHaveComparable && hasComparable;
        existing.cacheComparableRead += row.cacheComparableReadTokens ?? 0;
        existing.cacheComparableInput += row.cacheComparableInputTokens ?? 0;
        existing.allHaveComparableRaw = existing.allHaveComparableRaw && hasComparableRaw;
        existing.cacheComparableRawInput += row.cacheComparableRawInputTokens ?? 0;
        existing.cacheUncomparableRequests += row.cacheUncomparableRequests ?? 0;
        existing.mergedRows += 1;
        existing.singleBackendRate = null;
        existing.requests += row.requests;
        if (cost !== null) {
          existing.costUSD += cost;
          existing.hasPriced = true;
        } else {
          existing.allPriced = false;
        }
      } else {
        acc.set(mapKey, {
          key: mapKey,
          name: row.name,
          providerName: providerLabel,
          tokens: row.tokens,
          inputTokens: row.inputTokens ?? 0,
          outputTokens: row.outputTokens ?? 0,
          cachedTokens: row.cachedTokens ?? 0,
          cacheWriteTokens: row.cacheWriteTokens ?? 0,
          cacheReportedInput: row.cacheReportedInputTokens ?? 0,
          allHaveReported: hasReported,
          cacheComparableRead: row.cacheComparableReadTokens ?? 0,
          cacheComparableInput: row.cacheComparableInputTokens ?? 0,
          allHaveComparable: hasComparable,
          cacheComparableRawInput: row.cacheComparableRawInputTokens ?? 0,
          allHaveComparableRaw: hasComparableRaw,
          cacheUncomparableRequests: row.cacheUncomparableRequests ?? 0,
          mergedRows: 1,
          singleBackendRate: row.cacheHitRate,
          requests: row.requests,
          costUSD: cost ?? 0,
          hasPriced: cost !== null,
          allPriced: cost !== null,
        });
      }
    };

    for (const ch of stats.byChannel ?? []) {
      if (ch.key === 'legacy_unknown_channel') continue;
      for (const m of ch.models ?? []) {
        ingest(m, ch.name || m.providerName, ch.key);
      }
    }
    for (const m of stats.unroutedModels ?? []) {
      ingest(m, m.providerName, `__unrouted__::${m.providerName ?? ''}`);
    }

    const items = [...acc.values()].sort((a, b) => b.tokens - a.tokens);
    const denom = totalTokens || items.reduce((s, r) => s + r.tokens, 0);
    if (items.length > 0) {
      return items.map((item) => {
        const cache = resolveCacheHitTelemetry({
          cacheRead: item.cachedTokens,
          cacheReportedInput: item.allHaveReported ? item.cacheReportedInput : undefined,
          cacheComparableRead: item.allHaveComparable ? item.cacheComparableRead : undefined,
          cacheComparableInput: item.allHaveComparable ? item.cacheComparableInput : undefined,
          cacheComparableRawInput: item.allHaveComparableRaw ? item.cacheComparableRawInput : undefined,
          cacheUncomparableRequests: item.allHaveComparable ? item.cacheUncomparableRequests : undefined,
          totalInput: item.inputTokens,
          backendRate: item.mergedRows === 1 ? item.singleBackendRate : undefined,
        });
        return {
          key: item.key,
          name: item.name,
          providerName: item.providerName,
          tokens: item.tokens,
          inputTokens: item.inputTokens,
          outputTokens: item.outputTokens,
          cachedTokens: item.cachedTokens,
          cacheWriteTokens: item.cacheWriteTokens,
          cacheHitRate: cache.rate,
          cacheHitQuality: cache.quality,
          cacheCoveragePct: cache.coveragePct,
          requests: item.requests,
          costUSD: item.costUSD,
          priced: item.hasPriced,
          partialPriced: item.hasPriced && !item.allPriced,
          share: denom > 0 ? item.tokens / denom : 0,
        };
      });
    }
  }

  // Fallback for legacy hosts without byChannel.models
  const rows = (stats.byModel ?? []).filter((r) => r.tokens > 0).slice().sort((a, b) => b.tokens - a.tokens);
  const denom = totalTokens || rows.reduce((s, r) => s + r.tokens, 0);
  return rows.map((row, idx) => {
    const cost = estimateModelCost(row, row.providerName ?? '');
    const cache = resolveCacheHitTelemetry({
      cacheRead: row.cachedTokens,
      cacheReportedInput: row.cacheReportedInputTokens,
      cacheComparableRead: row.cacheComparableReadTokens,
      cacheComparableInput: row.cacheComparableInputTokens,
      cacheComparableRawInput: row.cacheComparableRawInputTokens,
      cacheUncomparableRequests: row.cacheUncomparableRequests,
      totalInput: row.inputTokens,
      backendRate: row.cacheHitRate,
    });
    return {
      key: `${row.key || row.name}::${row.providerName ?? idx}`,
      name: row.name,
      providerName: row.providerName,
      tokens: row.tokens,
      inputTokens: row.inputTokens ?? 0,
      outputTokens: row.outputTokens ?? 0,
      cachedTokens: row.cachedTokens ?? 0,
      cacheWriteTokens: row.cacheWriteTokens ?? 0,
      cacheHitRate: cache.rate,
      cacheHitQuality: cache.quality,
      cacheCoveragePct: cache.coveragePct,
      requests: row.requests,
      costUSD: cost ?? 0,
      priced: cost !== null,
      partialPriced: false,
      share: denom > 0 ? row.tokens / denom : 0,
    };
  });
}

function buildEmptyHeatDays(
  timeZone: string,
  now: Date,
  _range: HomeTimeRange,
  labels: HomeTelemetryLabels,
): {
  heatDays: HomeHeatDay[];
  monthLabels: string[];
  currentStreak: number;
  longestStreak: number;
} {
  const dateKey = createCalendarDateKeyFormatter(timeZone);
  const todayKey = dateKey(now);
  const todayUtc = Date.parse(`${todayKey}T00:00:00Z`);
  const totalCells = Math.max(HEATMAP_DAYS, 365);
  const heatDays: HomeHeatDay[] = [];
  for (let i = totalCells - 1; i >= 0; i -= 1) {
    const ts = todayUtc - i * DAY_MS;
    const key = new Date(ts).toISOString().slice(0, 10);
    heatDays.push({ date: key, total: 0, inRange: false });
  }
  const monthLabels: string[] = [];
  const labelSteps = 7;
  const emptyMonthFmt = monthShortFormatter(labels.locale);
  for (let i = 0; i < labelSteps; i += 1) {
    const idx = Math.min(
      heatDays.length - 1,
      Math.round((i / (labelSteps - 1)) * (heatDays.length - 1)),
    );
    monthLabels.push(emptyMonthFmt.format(new Date(`${heatDays[idx].date}T00:00:00Z`)));
  }
  return { heatDays, monthLabels, currentStreak: 0, longestStreak: 0 };
}

function buildHeatDays(
  stats: UsageStatistics | null,
  timeZone: string,
  now: Date,
  range: HomeTimeRange,
  annualWindowUsed: boolean,
  labels: HomeTelemetryLabels,
): {
  heatDays: HomeHeatDay[];
  monthLabels: string[];
  currentStreak: number;
  longestStreak: number;
} {
  const dateKey = createCalendarDateKeyFormatter(timeZone);
  const todayKey = dateKey(now);
  const todayUtc = Date.parse(`${todayKey}T00:00:00Z`);

  const daily = new Map<string, number>();
  for (const point of stats?.trend ?? []) {
    const date = new Date(point.bucket);
    if (!Number.isFinite(date.getTime())) continue;
    const key = dateKey(date);
    if (key > todayKey) continue;
    const total = point.totalTokens ?? (point.inputTokens + point.outputTokens);
    daily.set(key, (daily.get(key) ?? 0) + total);
  }

  const effectiveSpan = annualWindowUsed ? 365 : rangeDays(range);
  const totalCells = Math.max(HEATMAP_DAYS, effectiveSpan);
  const heatDays: HomeHeatDay[] = [];
  for (let i = totalCells - 1; i >= 0; i -= 1) {
    const ts = todayUtc - i * DAY_MS;
    const key = new Date(ts).toISOString().slice(0, 10);
    const raw = daily.get(key) ?? 0;
    heatDays.push({
      date: key,
      total: raw,
      inRange: i < effectiveSpan,
    });
  }

  // Compute streaks (unfinished today does not break yesterday's streak)
  let currentStreak = 0;
  let cursor = todayUtc;
  const active = (ms: number) => (daily.get(new Date(ms).toISOString().slice(0, 10)) ?? 0) > 0;
  if (!active(cursor)) cursor -= DAY_MS;
  while (active(cursor)) {
    currentStreak++;
    cursor -= DAY_MS;
  }
  let longestStreak = 0;
  let run = 0;
  let previous = 0;
  for (const [day, tokens] of [...daily].sort(([a], [b]) => a.localeCompare(b))) {
    const ms = Date.parse(day);
    run = tokens > 0 ? (ms - previous === DAY_MS ? run + 1 : 1) : 0;
    longestStreak = Math.max(longestStreak, run);
    previous = ms;
  }

  const monthLabels: string[] = [];
  const labelSteps = 7;
  const heatMonthFmt = monthShortFormatter(labels.locale);
  for (let i = 0; i < labelSteps; i += 1) {
    const idx = Math.min(
      heatDays.length - 1,
      Math.round((i / (labelSteps - 1)) * (heatDays.length - 1)),
    );
    monthLabels.push(heatMonthFmt.format(new Date(`${heatDays[idx].date}T00:00:00Z`)));
  }

  return { heatDays, monthLabels, currentStreak, longestStreak };
}

function pickMotif(ws: WorkspaceInfo, idx: number): 'chief' | 'researcher' | 'coder' | 'astral' {
  if (isChiefAssistantWorkspace(ws)) return 'chief';
  const name = (ws.name || '').toLowerCase();
  const engine = (ws.harnessType || '').toLowerCase();
  if (/research|调研|探|熊/.test(name)) return 'researcher';
  if (/code|codex|dev|free|智/.test(name) || engine.includes('codex')) return 'coder';
  const cycle: Array<'chief' | 'researcher' | 'coder' | 'astral'> = ['astral', 'coder', 'researcher', 'astral'];
  return cycle[idx % cycle.length];
}

function channelRows(stats: UsageStatistics): UsageChannel[] {
  if (stats.byChannel?.length || stats.byAssistantChannel) return stats.byChannel ?? [];
  const suppliers = stats.byGroup.filter(row => row.name && row.name.toLowerCase() !== 'unknown');
  if (suppliers.length) return suppliers.map(row => ({
    ...row, models: stats.byModel.filter(m => m.providerName === row.name),
  }));
  const endpoints = stats.byEndpoint.filter(row => row.name && !['default', 'unknown'].includes(row.name.toLowerCase()));
  if (endpoints.length) return endpoints;
  const groups = new Map<string, UsageChannel>();
  for (const model of stats.byModel) {
    if (!model.providerName || model.providerName.toLowerCase() === 'unknown') continue;
    const key = model.providerName;
    const row = groups.get(key) ?? { ...model, name: key, key, tokens: 0, requests: 0, cacheHitRate: null, models: [] };
    row.tokens += model.tokens;
    row.requests += model.requests;
    row.models!.push(model);
    groups.set(key, row);
  }
  return [...groups.values()];
}

function channelsOf(stats: UsageStatistics | null): HomeChannelNode[] {
  if (!stats) return [];
  return channelRows(stats).filter(row => row.tokens > 0 && row.key !== 'legacy_unknown_channel')
    .sort((a, b) => b.tokens - a.tokens).map((row, i) => {
      const subModels = (row.models ?? []).map(m => {
        const cost = estimateModelCost(m, row.name);
        return { name: m.name, requests: m.requests, tokens: m.tokens, costUSD: cost ?? 0,
          priced: cost !== null, share: row.tokens ? m.tokens / row.tokens : 0 };
      });
      const cache = resolveCacheHitTelemetry({
        cacheRead: row.cachedTokens,
        cacheReportedInput: row.cacheReportedInputTokens,
        cacheComparableRead: row.cacheComparableReadTokens,
        cacheComparableInput: row.cacheComparableInputTokens,
        cacheComparableRawInput: row.cacheComparableRawInputTokens,
        cacheUncomparableRequests: row.cacheUncomparableRequests,
        totalInput: row.inputTokens,
        backendRate: row.cacheHitRate,
      });
      const costUSD = subModels.reduce((sum, m) => sum + m.costUSD, 0);
      const priced = subModels.some(m => m.priced);
      return {
        id: row.key, key: row.key, name: row.name,
        protocol: row.protocol || subModels.slice(0, 2).map(m => m.name).join(' · '),
        rawProtocol: row.protocol?.trim() || null,
        globalPrimaryModel: subModels[0]?.name ?? null,
        globalRequests: row.requests,
        globalCacheRate: cache.rate,
        globalCacheQuality: cache.quality,
        globalCostUSD: costUSD,
        globalPriced: priced,
        series: ((i % 5) + 1) as HomeChannelNode['series'], tokens: row.tokens, focusTokens: row.tokens,
        requests: row.requests, cacheRate: cache.rate, cacheQuality: cache.quality, cacheCoveragePct: cache.coveragePct,
        subModels,
        priced,
        hasUnpricedUsage: subModels.reduce((sum, m) => sum + (m.priced ? m.tokens : 0), 0) < row.tokens,
        costUSD,
      };
    });
}

export interface BuildHomeTelemetryInput {
  range: HomeTimeRange;
  selection: HomeSelection;
  timeZone: string;
  now: Date;
  loading: boolean;
  syncing?: boolean;
  errorStatus: HomeTelemetrySnapshot['errorStatus'];
  rangeStats: UsageStatistics | null;
  focusedStats: UsageStatistics | null;
  /** Dedicated 365-day daily activity stats for accurate heatmap & streaks regardless of selected trend range. */
  annualStats?: UsageStatistics | null;
  /** Explicit lifecycle status of the annual activity query (P1-01/02/03). */
  annualStatus?: HomeAnnualActivityStatus;
  assistantWorkspaces: WorkspaceInfo[];
  runningWorkspaces: ReadonlySet<string>;
  overview: SuperAgentOverview | null;
  assistantPackId: string;
  /** Localized display labels + Intl locale; omitted (tests) falls back to zh-CN defaults. */
  labels?: HomeTelemetryLabels;
}

export function buildHomeTelemetrySnapshot(input: BuildHomeTelemetryInput): HomeTelemetrySnapshot {
  const { selection, rangeStats, range, timeZone, now } = input;
  const labels = input.labels ?? DEFAULT_HOME_TELEMETRY_LABELS;
  const isQuotaOnly = selection?.type === 'quota_only';
  const focus = isQuotaOnly ? null : (selection ? input.focusedStats : rangeStats);
  const allChannels = channelsOf(rangeStats);
  const focusChannels = isQuotaOnly ? [] : (selection ? channelsOf(focus) : allChannels);
  const focusedByKey = new Map(focusChannels.map(ch => [ch.key, ch]));
  const channels = allChannels.map(ch => {
    const slice = focusedByKey.get(ch.key);
    return {
      ...ch,
      focusTokens: slice?.tokens ?? 0,
      requests: slice?.requests ?? 0,
      cacheRate: slice?.cacheRate ?? null,
      cacheQuality: slice?.cacheQuality ?? 'unavailable',
      cacheCoveragePct: slice?.cacheCoveragePct ?? null,
      subModels: slice?.subModels ?? [],
      costUSD: slice?.costUSD ?? 0,
      priced: slice?.priced ?? false,
      hasUnpricedUsage: slice?.hasUnpricedUsage,
    };
  });
  const active = new Set(input.runningWorkspaces);
  for (const w of input.overview?.workers ?? []) {
    if (w.leadAssistantId && isActiveWorkerStatus(w.status)) active.add(w.leadAssistantId);
  }
  for (const d of input.overview?.delegations ?? []) {
    if (!isActiveDelegationStatus(d.status)) continue;
    if (d.targetAssistantId) active.add(d.targetAssistantId);
    if (d.targetWorkspaceId) active.add(d.targetWorkspaceId);
  }
  const owners = new Map((rangeStats?.byAssistant ?? []).map(o => [o.key, o]));
  const focusedOwners = isQuotaOnly
    ? new Map<string, UsageStatisticsEntry>()
    : (selection ? new Map((focus?.byAssistant ?? []).map(o => [o.key, o])) : owners);

  // Deduplicate assistant workspaces that share the same logical identity
  // (e.g. primary assistant workspace `id = X, assistantId = null` alongside a
  // legacy/shadow workspace `id = Y, assistantId = X`). Without canonical merging,
  // duplicate `agent.id` keys double-count tokens and corrupt React reconciliation.
  const isAutoPlaceholderName = (ws: WorkspaceInfo): boolean => {
    const identityName = ws.identity?.name?.trim();
    if (identityName) return false;
    return /^assistant\s+local_[0-9a-f]{8,}$/i.test((ws.name || '').trim());
  };
  const workspaceRank = (ws: WorkspaceInfo, canonicalId: string): number => {
    let score = 0;
    if (!isAutoPlaceholderName(ws)) score += 8;
    if (ws.identity?.name?.trim()) score += 4;
    if (ws.id === canonicalId) score += 2;
    if (ws.identity?.avatar?.trim()) score += 1;
    return score;
  };
  const groupedWorkspaces = new Map<string, { primary: WorkspaceInfo; members: WorkspaceInfo[] }>();
  for (const ws of input.assistantWorkspaces) {
    const canonicalId = ws.assistantId || ws.id;
    const existing = groupedWorkspaces.get(canonicalId);
    if (!existing) {
      groupedWorkspaces.set(canonicalId, { primary: ws, members: [ws] });
    } else {
      existing.members.push(ws);
      if (workspaceRank(ws, canonicalId) > workspaceRank(existing.primary, canonicalId)) {
        existing.primary = ws;
      }
    }
  }
  const forGroup = (members: WorkspaceInfo[], rows: Map<string, UsageStatisticsEntry>) => {
    const keys = new Set<string>();
    for (const ws of members) {
      if (ws.assistantId) keys.add(ws.assistantId);
      if (ws.id) keys.add(ws.id);
    }
    return [...keys].flatMap(k => rows.has(k) ? [rows.get(k)!] : []);
  };

  const agentByKey = new Map<string, HomeAgentNode>();
  const agents: HomeAgentNode[] = [...groupedWorkspaces.entries()].map(([id, group], idx) => {
    const ws = group.primary;
    const sel = parseAssistantAvatarValue(ws.identity?.avatar, ws.id, input.assistantPackId);
    const rows = forGroup(group.members, owners);
    const selectedRows = isQuotaOnly ? [] : (selection ? forGroup(group.members, focusedOwners) : rows);
    const isOnline = group.members.some(m => active.has(m.id) || (m.assistantId ? active.has(m.assistantId) : false));
    const node: HomeAgentNode = {
      id, workspaceId: ws.id, stableKey: ws.id, name: resolveAssistantName(ws, ws.name || ws.id),
      avatarEmoji: ws.identity?.emoji, avatarPresetId: ws.identity?.avatar,
      accent: (!sel.customImage && getCachedCharacterAccent(sel.packId, sel.characterIndex)) || colorForAssistant(id),
      motif: pickMotif(ws, idx), status: isOnline ? 'online' : 'idle',
      engineLabel: shortEngineBadge(ws.harnessType?.trim() || 'Standard'),
      attributionAvailable: isQuotaOnly ? true : !!focus?.byAssistant,
      focusTokens: selectedRows.reduce((n, row) => n + row.tokens, 0),
      tokens: isQuotaOnly ? 0 : rows.reduce((n, row) => n + row.tokens, 0),
      sessions: isQuotaOnly
        ? 0
        : (focus?.byAssistant ? selectedRows.reduce((n, row) => n + (row.sessions ?? 0), 0) : null),
    };
    agentByKey.set(id, node);
    for (const m of group.members) {
      agentByKey.set(m.id, node);
      if (m.assistantId) agentByKey.set(m.assistantId, node);
    }
    return node;
  });

  const emptyHourly = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0 }));

  // Quota-only virtual scope: keep global sidebar channels, isolate ALL focus ledger metrics (P0-05)
  if (isQuotaOnly) {
    return {
      range,
      loading: input.loading,
      syncing: input.syncing,
      errorStatus: input.errorStatus,
      isQuotaOnly: true,
      totalAll: rangeStats?.totalTokens ?? 0,
      focusTotal: 0,
      focusMain: null,
      focusSub: null,
      focusLabel: selection.label,
      focusAgent: null,
      focusChannel: null,
      sessions: 0,
      requests: 0,
      cacheRead: 0,
      cacheWrite: 0,
      fresh: 0,
      unknownCacheInput: 0,
      input: 0,
      output: 0,
      cacheReportedInput: 0,
      cacheHitPct: null,
      cacheHitQuality: 'unavailable',
      cacheCoveragePct: null,
      globalCostSum: allChannels.reduce((n, ch) => n + ch.costUSD, 0),
      pricedCostSum: 0,
      pricedTokens: 0,
      unpricedTokens: 0,
      priceCoveragePct: null,
      hasPricedUsage: false,
      unpricedChannels: 0,
      annualActivityReady: true,
      annualStatus: 'ready',
      ...buildEmptyHeatDays(timeZone, now, range, labels),
      hourly: emptyHourly,
      hasHourlyData: false,
      peakHour: 0,
      trendBars: [],
      modelsLeaderboard: [],
      agents,
      channels,
      edges: [],
      costLedger: [],
    };
  }

  const channelByKey = new Map(channels.map(ch => [ch.key, ch]));
  const edgeRows = new Map<string, HomeTopologyEdge>();
  const modelTotals = new Map<string, Map<string, number>>();
  for (const route of focus?.byAssistantChannel ?? []) {
    const agent = agentByKey.get(route.assistantKey);
    const ch = channelByKey.get(route.channelKey);
    if (!agent || !ch || route.tokens <= 0) continue;
    const key = JSON.stringify([agent.id, ch.key]);
    const edge = edgeRows.get(key) ?? {
      key, agentId: agent.id, agentName: agent.name, channelId: ch.id, channelName: ch.name, series: ch.series,
      tokens: 0, shareOfAgent: 0, shareOfChannel: 0, primaryModel: route.name, costUSD: 0, priced: true,
    };
    edge.tokens += route.tokens;
    edge.shareOfAgent = agent.focusTokens ? edge.tokens / agent.focusTokens : 0;
    edge.shareOfChannel = ch.focusTokens ? edge.tokens / ch.focusTokens : 0;
    const cost = estimateModelCost(route, ch.name);
    edge.priced &&= cost !== null;
    edge.costUSD += cost ?? 0;
    const weights = modelTotals.get(key) ?? new Map<string, number>();
    weights.set(route.name, (weights.get(route.name) ?? 0) + route.tokens);
    modelTotals.set(key, weights);
    if (weights.get(route.name)! > (weights.get(edge.primaryModel) ?? 0)) edge.primaryModel = route.name;
    edgeRows.set(key, edge);
  }
  const focusAgent = selection?.type === 'agent' ? agentByKey.get(selection.id) ?? null : null;
  const focusChannel = selection?.type === 'channel' ? channelByKey.get(selection.id) ?? null : null;
  const focusTotal = focus?.totalTokens ?? 0;
  const cacheReportedInput = focus?.totalCacheReportedInputTokens ?? 0;
  const cacheRead = focus?.totalCachedTokens ?? 0;
  const cacheWrite = focus?.totalCacheWriteTokens ?? 0;
  const fresh = focus?.freshInputTokens ?? Math.max(0, cacheReportedInput - cacheRead - cacheWrite);
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: focus?.hourOfDay?.[hour] ?? 0 }));
  const peak = hourly.reduce((a, b) => a.tokens >= b.tokens ? a : b);
  const item = (label: string, row: { tokens: number; costUSD: number; priced: boolean }, series: HomeChannelNode['series']) =>
    ({ label, tokens: row.tokens, costUSD: row.costUSD, priced: row.priced, series, pct: focusTotal ? Math.round(100 * row.tokens / focusTotal) : 0 });
  const costLedger = focusChannel
    ? (focusedByKey.get(focusChannel.key)?.subModels ?? []).map(m => item(m.name, m, focusChannel.series))
    : focusChannels.map(ch => item(ch.name, ch, channelByKey.get(ch.key)?.series ?? ch.series));

  const unroutedCost = (stats: UsageStatistics | null) => (stats?.unroutedModels ?? [])
    .map(m => estimateModelCost(m, m.providerName ?? ''));
  const unbound = unroutedCost(focus);
  for (const [i, m] of (focus?.unroutedModels ?? []).entries()) {
    const cost = unbound[i];
    costLedger.push(item(m.name, {tokens: m.tokens, costUSD: cost ?? 0, priced: cost != null}, 1));
  }
  const sumCosts = (costs: Array<number | null>) => costs.reduce<number>((n, cost) => n + (cost ?? 0), 0);

  // Compute exact priced vs unpriced token coverage for honest cost labeling (P1-10)
  let pricedTokens = 0;
  for (const ch of focusChannels) {
    for (const m of ch.subModels) {
      if (m.priced) pricedTokens += m.tokens;
    }
  }
  for (const [i, m] of (focus?.unroutedModels ?? []).entries()) {
    if (unbound[i] != null) pricedTokens += m.tokens;
  }
  const unpricedTokens = Math.max(0, focusTotal - pricedTokens);
  const priceCoveragePct =
    focusTotal <= 0
      ? null
      : pricedTokens <= 0
        ? 0
        : unpricedTokens === 0
          ? 100
          : Math.max(1, Math.min(99, Math.round((pricedTokens / focusTotal) * 100)));

  const topCache = resolveCacheHitTelemetry({
    cacheRead: focus?.totalCachedTokens,
    cacheReportedInput: focus?.totalCacheReportedInputTokens,
    cacheComparableRead: focus?.totalCacheComparableReadTokens,
    cacheComparableInput: focus?.totalCacheComparableInputTokens,
    cacheComparableRawInput: focus?.totalCacheComparableRawInputTokens,
    cacheUncomparableRequests: focus?.totalCacheUncomparableRequests,
    totalInput: focus?.totalInputTokens,
    backendRate: focus?.cacheHitRate,
  });

  // Strict annual activity isolation (P1-01/02/03):
  // When annualStatus is loading/failed/unsupported, NEVER pretend short-range focus is 365-day data!
  let annualStatus: HomeAnnualActivityStatus;
  let annualActivityReady: boolean;
  let heatResult: ReturnType<typeof buildHeatDays>;

  if (input.annualStatus === 'loading' || input.annualStatus === 'failed' || input.annualStatus === 'unsupported') {
    annualStatus = input.annualStatus;
    annualActivityReady = false;
    heatResult = buildEmptyHeatDays(timeZone, now, range, labels);
  } else if (input.annualStats) {
    annualStatus = 'ready';
    annualActivityReady = true;
    heatResult = buildHeatDays(input.annualStats, timeZone, now, range, true, labels);
  } else if (range === 'all') {
    annualStatus = input.errorStatus ?? (input.loading ? 'loading' : 'ready');
    annualActivityReady = !input.loading && !input.errorStatus;
    heatResult = buildHeatDays(focus, timeZone, now, range, true, labels);
  } else {
    annualStatus = input.annualStatus ?? 'idle';
    annualActivityReady = false;
    heatResult = buildHeatDays(focus, timeZone, now, range, false, labels);
  }

  return {
    range, loading: input.loading, syncing: input.syncing, errorStatus: input.errorStatus,
    isQuotaOnly: false,
    totalAll: rangeStats?.totalTokens ?? 0, focusTotal, focusAgent, focusChannel,
    focusLabel: focusAgent?.name ?? focusChannel?.name ?? null,
    // Keep null when mainTokens wasn't returned / secondary enrichment failed (P1-04)
    focusMain: focus?.mainTokens ?? null,
    focusSub: focus?.mainTokens != null ? Math.max(0, focusTotal - focus.mainTokens) : null,
    sessions: focus?.totalSessions ?? null, requests: focus?.totalRequests ?? 0,
    unknownCacheInput: Math.max(0, (focus?.totalInputTokens ?? 0) - fresh - cacheRead - cacheWrite),
    cacheRead, cacheWrite, fresh, input: fresh, output: focus?.totalOutputTokens ?? 0,
    cacheReportedInput,
    cacheHitPct: topCache.pct,
    cacheHitQuality: topCache.quality,
    cacheCoveragePct: topCache.coveragePct,
    globalCostSum: allChannels.reduce((n, ch) => n + ch.costUSD, sumCosts(unroutedCost(rangeStats))),
    pricedCostSum: focusChannels.reduce((n, ch) => n + ch.costUSD, sumCosts(unbound)),
    pricedTokens,
    unpricedTokens,
    priceCoveragePct,
    hasPricedUsage: unbound.some(cost => cost != null) || focusChannels.some(ch => ch.priced),
    unpricedChannels: focusChannels.filter(ch => ch.hasUnpricedUsage).length,
    annualActivityReady,
    annualStatus,
    ...heatResult,
    hourly, hasHourlyData: peak.tokens > 0, peakHour: peak.hour,
    trendBars: buildTrendBars(focus, timeZone, now, range, labels),
    modelsLeaderboard: buildModelsLeaderboard(focus),
    agents, channels, edges: [...edgeRows.values()], costLedger,
  };
}
