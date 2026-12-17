import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FolderGit2, GitBranch } from 'lucide-react';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import {
  tokenUsageStatisticsApi,
  type UsageStatistics,
} from '@/infrastructure/api/tokenUsageStatisticsApi';
import { collectPrismUsageSnapshot, formatCompactUsageNumber } from './prismUsageStore';
import './PrismHomeStudio.scss';

export interface PrismHomeStudioProps {
  workspaceName?: string;
  branchName?: string | null;
  /** When true, parent scene owns the full-viewport PrismRippleBackdrop. */
  embedded?: boolean;
  /** Optional real persistent usage statistics (e.g. from usePersonalOverview). */
  usageStats?: UsageStatistics | null;
  usageNow?: Date;
  timeZone?: string;
  /** Pause background animation when enclosing scene tab is inactive. */
  isActive?: boolean;
  /** Optional ref forwarded to the hero heading for parent calm-zone alignment. */
  heroHeadingRef?: React.RefObject<HTMLHeadingElement>;
  /** Optional interactive workspace switcher handler (used inside WelcomePanel). */
  onWorkspaceClick?: () => void;
  workspaceButtonRef?: React.RefObject<HTMLButtonElement>;
  workspaceMenuOpen?: boolean;
  workspaceTitle?: string;
}

type StudioRange = '7d' | '30d' | 'all';

const DAY_MS = 24 * 60 * 60 * 1000;

interface StudioHeatCell {
  dateKey: string;
  label: string;
  tokens: number;
  turns: number;
  level: 0 | 1 | 2 | 3 | 4;
}

interface StudioMetricsView {
  source: 'backend' | 'local';
  heatmapCells: StudioHeatCell[];
  todayTokens: number;
  todayTurns: number;
  weeklyTokens: number;
  weeklyTurns: number;
  thirtyDayTokens: number;
  thirtyDayTurns: number;
  totalTokensAll: number;
  totalTurnsAll: number;
  totalRequests: number;
  peakTokens: number;
  currentStreak: number;
  longestStreak: number;
  activeDays: number;
  booksEquivalent: number;
  cacheEfficiencyPct: number | null;
  cachedTokens: number;
  totalSessions: number;
}

function timeGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了，准备构建什么？';
  if (hour < 12) return '早安，准备构建什么？';
  if (hour < 18) return '下午好，准备构建什么？';
  return '晚上好，准备构建什么？';
}

function toLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function toDateKeyInTimeZone(date: Date, timeZone?: string): string {
  if (!timeZone) return toLocalDateKey(date);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find(p => p.type === 'year')?.value;
    const m = parts.find(p => p.type === 'month')?.value;
    const d = parts.find(p => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fall through to local date key
  }
  return toLocalDateKey(date);
}

function toShortDateLabel(dateKey: string): string {
  const parts = dateKey.split('-');
  if (parts.length !== 3) return dateKey;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

function safeNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function buildMetricsFromBackend(
  stats: UsageStatistics,
  nowDate: Date,
  timeZone: string | undefined,
  localSessions: number,
  localTodayTurns: number,
  localTotalTurns: number,
): StudioMetricsView {
  const todayKey = toDateKeyInTimeZone(nowDate, timeZone);
  const dailyTokens = new Map<string, number>();

  for (const point of stats.trend ?? []) {
    const parsed = new Date(point.bucket);
    if (!Number.isFinite(parsed.getTime())) continue;
    const key = toDateKeyInTimeZone(parsed, timeZone);
    if (key > todayKey) continue;
    const tokens = safeNonNegative(point.inputTokens) + safeNonNegative(point.outputTokens);
    dailyTokens.set(key, (dailyTokens.get(key) ?? 0) + tokens);
  }

  // Compute streaks & peak across all recorded days
  const sortedDays = [...dailyTokens.entries()].sort(([a], [b]) => a.localeCompare(b));
  let longestStreak = 0;
  let run = 0;
  let previousDay = Number.NEGATIVE_INFINITY;
  let peakTokens = 0;
  let totalActiveDays = 0;
  for (const [key, tokens] of sortedDays) {
    peakTokens = Math.max(peakTokens, tokens);
    if (tokens <= 0) continue;
    totalActiveDays += 1;
    const day = Date.parse(`${key}T00:00:00Z`);
    run = day - previousDay === DAY_MS ? run + 1 : 1;
    longestStreak = Math.max(longestStreak, run);
    previousDay = day;
  }

  let cursor = Date.parse(`${todayKey}T00:00:00Z`);
  const keyAt = (ts: number) => new Date(ts).toISOString().slice(0, 10);
  if ((dailyTokens.get(todayKey) ?? 0) <= 0) cursor -= DAY_MS;
  let currentStreak = 0;
  while ((dailyTokens.get(keyAt(cursor)) ?? 0) > 0) {
    currentStreak += 1;
    cursor -= DAY_MS;
  }

  // Build 98-day heatmap ending on todayKey
  const todayUtcMs = Date.parse(`${todayKey}T00:00:00Z`);
  const rawCells: Array<{ dateKey: string; label: string; tokens: number; turns: number }> = [];
  for (let i = 97; i >= 0; i -= 1) {
    const dateKey = keyAt(todayUtcMs - i * DAY_MS);
    rawCells.push({
      dateKey,
      label: toShortDateLabel(dateKey),
      tokens: dailyTokens.get(dateKey) ?? 0,
      turns: 0,
    });
  }

  const maxHeat = Math.max(1, ...rawCells.map(c => c.tokens));
  const heatmapCells: StudioHeatCell[] = rawCells.map((cell) => {
    const ratio = cell.tokens / maxHeat;
    const level: 0 | 1 | 2 | 3 | 4 = cell.tokens <= 0
      ? 0
      : ratio < 0.2
      ? 1
      : ratio < 0.45
      ? 2
      : ratio < 0.75
      ? 3
      : 4;
    return { ...cell, level };
  });

  const todayTokens = dailyTokens.get(todayKey) ?? 0;
  const weeklyTokens = rawCells.slice(-7).reduce((sum, c) => sum + c.tokens, 0);
  const thirtyDayTokens = rawCells.slice(-30).reduce((sum, c) => sum + c.tokens, 0);
  const totalTokensAll = Math.max(
    safeNonNegative(stats.totalTokens),
    rawCells.reduce((sum, c) => sum + c.tokens, 0),
  );
  const totalRequests = safeNonNegative(stats.totalRequests);
  const reportedInput = safeNonNegative(stats.totalCacheReportedInputTokens);
  const cachedTokens = safeNonNegative(stats.totalCachedTokens);
  const cacheEfficiencyPct = reportedInput > 0
    ? Math.min(100, Math.round((cachedTokens / reportedInput) * 100))
    : null;

  return {
    source: 'backend',
    heatmapCells,
    todayTokens,
    todayTurns: localTodayTurns,
    weeklyTokens,
    weeklyTurns: 0,
    thirtyDayTokens,
    thirtyDayTurns: 0,
    totalTokensAll,
    totalTurnsAll: localTotalTurns,
    totalRequests,
    peakTokens,
    currentStreak,
    longestStreak,
    activeDays: totalActiveDays,
    booksEquivalent: Math.round((totalTokensAll / 100_000) * 10) / 10,
    cacheEfficiencyPct,
    cachedTokens,
    totalSessions: localSessions,
  };
}

/**
 * 1:1 Obsidian Prism Studio Home Dashboard & WebGL2 Horizon Glyph Ripple Matrix (Ch12).
 * Driven by vendored `ripple-core.js` (`mountBrandHorizonGlow` + `createGlyphField` + `createWaveField`).
 * Mounted on PersonalOverviewScene (首页) and empty chat surfaces ONLY when a Prism Optical theme is active.
 */
export const PrismHomeStudio: React.FC<PrismHomeStudioProps> = ({
  workspaceName,
  branchName,
  embedded = false,
  usageStats,
  usageNow,
  timeZone,
  isActive = true,
  heroHeadingRef,
  onWorkspaceClick,
  workspaceButtonRef,
  workspaceMenuOpen,
  workspaceTitle,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const internalGreetingRef = useRef<HTMLHeadingElement>(null);
  const greetingRef = heroHeadingRef ?? internalGreetingRef;
  const [range, setRange] = useState<StudioRange>('all');
  const [usageRev, setUsageRev] = useState(0);
  const [fetchedStats, setFetchedStats] = useState<{ stats: UsageStatistics; now: Date } | null>(null);

  useEffect(() => {
    let timer: number | null = null;
    const bump = () => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        setUsageRev((v) => v + 1);
      }, 300);
    };
    const unsubscribe = typeof flowChatStore?.subscribe === 'function'
      ? flowChatStore.subscribe(bump)
      : undefined;
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, []);

  // When parent doesn't supply usageStats (e.g. WelcomePanel), fetch real persistent stats
  useEffect(() => {
    if (usageStats !== undefined || !isActive) return undefined;
    let cancelled = false;
    const resolvedTz = timeZone || (typeof Intl !== 'undefined'
      ? Intl.DateTimeFormat().resolvedOptions().timeZone
      : undefined);
    void tokenUsageStatisticsApi
      .getStatistics({
        timeRange: 'all',
        granularity: 'day',
        timeZone: resolvedTz,
        includeSubagent: true,
      })
      .then((stats) => {
        if (!cancelled && stats) {
          setFetchedStats({ stats, now: new Date() });
        }
      })
      .catch(() => {
        // Gracefully fall back to local FlowChatStore snapshot in offline / test environments
      });
    return () => {
      cancelled = true;
    };
  }, [usageStats, isActive, timeZone]);

  const localSnapshot = useMemo(() => collectPrismUsageSnapshot(), [usageRev]);

  const effectiveStats = usageStats !== undefined ? usageStats : fetchedStats?.stats ?? null;
  const effectiveNow = usageNow ?? fetchedStats?.now ?? new Date();

  const metrics = useMemo<StudioMetricsView>(() => {
    const hasBackendData = Boolean(
      effectiveStats
      && (safeNonNegative(effectiveStats.totalTokens) > 0 || (effectiveStats.trend?.length ?? 0) > 0),
    );
    if (hasBackendData && effectiveStats) {
      return buildMetricsFromBackend(
        effectiveStats,
        effectiveNow,
        timeZone,
        localSnapshot.totalSessions,
        localSnapshot.todayTurns,
        localSnapshot.totalTurnsAll,
      );
    }

    const thirtyDaySlice = localSnapshot.heatmapCells.slice(-30);
    const thirtyDayTokens = thirtyDaySlice.reduce((acc, c) => acc + c.tokens, 0);
    const thirtyDayTurns = thirtyDaySlice.reduce((acc, c) => acc + c.turns, 0);
    const peakTokens = localSnapshot.heatmapCells.reduce((max, c) => Math.max(max, c.tokens), 0);

    return {
      source: 'local',
      heatmapCells: localSnapshot.heatmapCells,
      todayTokens: localSnapshot.todayTokens,
      todayTurns: localSnapshot.todayTurns,
      weeklyTokens: localSnapshot.weeklyTokens,
      weeklyTurns: localSnapshot.weeklyTurns,
      thirtyDayTokens,
      thirtyDayTurns,
      totalTokensAll: localSnapshot.totalTokensAll,
      totalTurnsAll: localSnapshot.totalTurnsAll,
      totalRequests: 0,
      peakTokens,
      currentStreak: 0,
      longestStreak: 0,
      activeDays: localSnapshot.activeDays,
      booksEquivalent: localSnapshot.booksEquivalent,
      cacheEfficiencyPct: localSnapshot.cacheEfficiencyPct,
      cachedTokens: 0,
      totalSessions: localSnapshot.totalSessions,
    };
  }, [effectiveStats, effectiveNow, timeZone, localSnapshot]);

  const visibleHeatCells = useMemo(() => {
    if (range === '7d') return metrics.heatmapCells.slice(-28);
    if (range === '30d') return metrics.heatmapCells.slice(-56);
    return metrics.heatmapCells;
  }, [range, metrics.heatmapCells]);

  const rangeTotals = useMemo(() => {
    if (range === '7d') {
      return {
        tokens: metrics.weeklyTokens,
        turns: metrics.weeklyTurns,
        books: Math.round((metrics.weeklyTokens / 100_000) * 10) / 10,
      };
    }
    if (range === '30d') {
      return {
        tokens: metrics.thirtyDayTokens,
        turns: metrics.thirtyDayTurns,
        books: Math.round((metrics.thirtyDayTokens / 100_000) * 10) / 10,
      };
    }
    return {
      tokens: metrics.totalTokensAll,
      turns: metrics.totalTurnsAll,
      books: metrics.booksEquivalent,
    };
  }, [range, metrics]);

  const todayPct = useMemo(() => {
    if (metrics.todayTokens <= 0) return metrics.todayTurns > 0 ? 18 : 6;
    const scale = Math.max(200_000, metrics.peakTokens || metrics.todayTokens * 1.25);
    return Math.max(12, Math.min(100, Math.round((metrics.todayTokens / scale) * 100)));
  }, [metrics.todayTokens, metrics.todayTurns, metrics.peakTokens]);

  const totalPct = useMemo(() => {
    if (metrics.totalTokensAll <= 0) return metrics.totalTurnsAll > 0 ? 22 : 8;
    const scale = Math.max(1_000_000, metrics.totalTokensAll * 1.15);
    return Math.max(14, Math.min(100, Math.round((metrics.totalTokensAll / scale) * 100)));
  }, [metrics.totalTokensAll, metrics.totalTurnsAll]);

  const thirdMeter = useMemo(() => {
    if (metrics.cacheEfficiencyPct !== null) {
      return {
        label: '上下文缓存命中',
        primary: `${metrics.cacheEfficiencyPct}%`,
        secondary: metrics.cachedTokens > 0
          ? `已省 ${formatCompactUsageNumber(metrics.cachedTokens)}`
          : 'READY',
        pct: Math.max(8, Math.min(100, metrics.cacheEfficiencyPct)),
      };
    }
    if (metrics.currentStreak > 0 || metrics.longestStreak > 0) {
      const denom = Math.max(7, metrics.longestStreak, metrics.currentStreak);
      return {
        label: '连续创作天数',
        primary: `${metrics.currentStreak} 天`,
        secondary: `最长 ${metrics.longestStreak} 天`,
        pct: Math.max(14, Math.min(100, Math.round((metrics.currentStreak / denom) * 100))),
      };
    }
    return {
      label: '累计活跃天数',
      primary: `${metrics.activeDays} 天`,
      secondary: `${metrics.totalSessions} 会话`,
      pct: metrics.activeDays > 0 ? Math.max(16, Math.min(100, Math.round((metrics.activeDays / 30) * 100))) : 10,
    };
  }, [metrics]);

  const innerContent = (
    <div className="prism-home-studio__inner" data-openbitfun-component="prism-suite" data-openbitfun-part="homeStudio">
      <header className="prism-home-studio__header" data-openbitfun-component="prism-suite" data-openbitfun-part="homeHeader">
        <h2 ref={greetingRef} className="prism-home-studio__greeting">
          {timeGreeting()}
        </h2>
        <div className="prism-home-studio__ready-pill">
          <span className="prism-home-studio__dots" aria-hidden="true">
            <i className="is-c1" />
            <i className="is-c2" />
            <i className="is-c3" />
            <i className="is-c4" />
          </span>
          <span>WORKSPACE READY</span>
        </div>
      </header>

      <div className="prism-home-studio__divider" />

      <div className="prism-home-studio__grid" data-openbitfun-component="prism-suite" data-openbitfun-part="homeGrid">
        {/* Left: GitHub-style purple activity heatmap + book equivalence */}
        <section className="prism-home-studio__col prism-home-studio__col--heat">
          <div className="prism-home-studio__col-head">
            <span className="prism-home-studio__col-title">活跃轨迹</span>
            <div className="prism-home-studio__range-tabs" role="tablist" aria-label="统计周期">
              {(['7d', '30d', 'all'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={range === key}
                  className={`prism-home-studio__range-tab${range === key ? ' is-active' : ''}`}
                  onClick={() => setRange(key)}
                >
                  {key === '7d' ? '7天' : key === '30d' ? '30天' : '全部'}
                </button>
              ))}
            </div>
          </div>

          <div
            className={`prism-home-studio__heatmap is-${range}`}
            aria-label="近 98 天活动热力图"
          >
            {visibleHeatCells.map((cell) => (
              <span
                key={cell.dateKey}
                className={`prism-home-studio__heat-cell is-lv-${cell.level}`}
                title={
                  cell.turns > 0
                    ? `${cell.dateKey}: ${formatCompactUsageNumber(cell.tokens)} tok · ${cell.turns} 轮`
                    : `${cell.dateKey}: ${formatCompactUsageNumber(cell.tokens)} tok`
                }
              />
            ))}
          </div>

          <div className="prism-home-studio__book-row">
            <strong className="prism-home-studio__book-headline">
              相当于写下 {rangeTotals.books.toFixed(1)} 本书
            </strong>
            <span className="prism-home-studio__book-sub">(持续创作中)</span>
          </div>

          <div className="prism-home-studio__meta-line">
            <span>累计 {formatCompactUsageNumber(rangeTotals.tokens)} Tokens</span>
            {metrics.peakTokens > 0 && (
              <>
                <span>·</span>
                <span>单日峰值 {formatCompactUsageNumber(metrics.peakTokens)}</span>
              </>
            )}
            {metrics.currentStreak > 0 ? (
              <>
                <span>·</span>
                <span>连续 {metrics.currentStreak} 天</span>
              </>
            ) : rangeTotals.turns > 0 ? (
              <>
                <span>·</span>
                <span>{rangeTotals.turns} 轮对话</span>
              </>
            ) : null}
            <span>·</span>
            <span>活跃 {metrics.activeDays} 天</span>
          </div>
        </section>

        {/* Right: Local & persistent workbench activity overview */}
        <section className="prism-home-studio__col prism-home-studio__col--quota">
          <div className="prism-home-studio__col-head">
            <span className="prism-home-studio__col-title">工作台活动概览</span>
            <span className="prism-home-studio__col-status">
              {metrics.source === 'backend' ? '全量统计' : '本地统计'}
            </span>
          </div>

          <div className="prism-home-studio__meters">
            <div className="prism-home-studio__meter">
              <div className="prism-home-studio__meter-row">
                <span className="prism-home-studio__meter-name">
                  <i className="prism-home-studio__meter-dot is-cobalt" />
                  今日对话体量
                </span>
                <span className="prism-home-studio__meter-val">
                  <strong>{formatCompactUsageNumber(metrics.todayTokens)}</strong>
                  <em>
                    {metrics.todayTurns > 0
                      ? `${metrics.todayTurns} 轮`
                      : metrics.peakTokens > 0
                      ? `峰值 ${formatCompactUsageNumber(metrics.peakTokens)}`
                      : '今日'}
                  </em>
                </span>
              </div>
              <div className="prism-home-studio__meter-track">
                <span
                  className="prism-home-studio__meter-fill is-cobalt"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(100, todayPct)) / 100})` }}
                />
              </div>
            </div>

            <div className="prism-home-studio__meter">
              <div className="prism-home-studio__meter-row">
                <span className="prism-home-studio__meter-name">
                  <i className="prism-home-studio__meter-dot is-iris" />
                  累计会话沉淀
                </span>
                <span className="prism-home-studio__meter-val">
                  <strong>{formatCompactUsageNumber(metrics.totalTokensAll)}</strong>
                  <em>
                    {metrics.totalRequests > 0
                      ? `${formatCompactUsageNumber(metrics.totalRequests)} 请求`
                      : `${metrics.totalTurnsAll} 轮`}
                  </em>
                </span>
              </div>
              <div className="prism-home-studio__meter-track">
                <span
                  className="prism-home-studio__meter-fill is-iris"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(100, totalPct)) / 100})` }}
                />
              </div>
            </div>

            <div className="prism-home-studio__meter">
              <div className="prism-home-studio__meter-row">
                <span className="prism-home-studio__meter-name">
                  <i className="prism-home-studio__meter-dot is-cyan" />
                  {thirdMeter.label}
                </span>
                <span className="prism-home-studio__meter-val">
                  <strong>{thirdMeter.primary}</strong>
                  <em>{thirdMeter.secondary}</em>
                </span>
              </div>
              <div className="prism-home-studio__meter-track">
                <span
                  className="prism-home-studio__meter-fill is-cyan"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(100, thirdMeter.pct)) / 100})` }}
                />
              </div>
            </div>
          </div>

          <div className="prism-home-studio__workspace-foot" data-openbitfun-component="prism-suite" data-openbitfun-part="homeFooter">
            <div className="prism-home-studio__workspace-pills">
              {workspaceName ? (
                onWorkspaceClick ? (
                  <button
                    ref={workspaceButtonRef}
                    type="button"
                    className="prism-home-studio__pill is-interactive"
                    onClick={onWorkspaceClick}
                    aria-haspopup="menu"
                    aria-expanded={workspaceMenuOpen}
                    title={workspaceTitle}
                  >
                    <FolderGit2 size={11} aria-hidden="true" />
                    <span>{workspaceName}</span>
                  </button>
                ) : (
                  <span className="prism-home-studio__pill">
                    <FolderGit2 size={11} aria-hidden="true" />
                    <span>{workspaceName}</span>
                  </span>
                )
              ) : (
                <span className="prism-home-studio__pill is-muted">
                  <span>随时直接开聊</span>
                </span>
              )}
              {branchName && (
                <span className="prism-home-studio__pill is-accent">
                  <GitBranch size={11} aria-hidden="true" />
                  <span>{branchName}</span>
                </span>
              )}
            </div>
            <span className="prism-home-studio__session-count">
              {metrics.longestStreak > 0
                ? `最长连续 ${metrics.longestStreak} 天`
                : `${metrics.totalSessions} 会话`}
            </span>
          </div>
        </section>
      </div>
    </div>
  );

  if (embedded) {
    return (
      <div
        className="prism-home-studio prism-home-studio--embedded"
        data-testid="prism-home-studio"
      >
        {innerContent}
      </div>
    );
  }

  return (
    <div ref={hostRef} className="prism-home-studio" data-testid="prism-home-studio">
      {innerContent}
    </div>
  );
};
