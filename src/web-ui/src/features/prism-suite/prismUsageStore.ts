import { flowChatStore } from '@/flow_chat/store/FlowChatStore';

export interface PrismUsageBucket {
  dateKey: string;
  label: string;
  tokens: number;
  turns: number;
}

export interface PrismUsageSnapshot {
  fiveHourTokens: number;
  fiveHourTurns: number;
  fiveHourSessions: number;
  fiveHourRatePerHour: number;
  weeklyTokens: number;
  weeklyTurns: number;
  weeklySessions: number;
  todayTokens: number;
  todayTurns: number;
  totalSessions: number;
  totalTokensAll: number;
  totalTurnsAll: number;
  activeDays: number;
  booksEquivalent: number;
  activeSessionTokens: number;
  activeSessionMaxTokens: number;
  cacheEfficiencyPct: number | null;
  dailySeries: PrismUsageBucket[];
  heatmapCells: Array<{ dateKey: string; label: string; tokens: number; turns: number; level: 0 | 1 | 2 | 3 | 4 }>;
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function toDateKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toShortLabel(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function safeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Aggregates real local session activity from FlowChatStore into 5h + 7d windows.
 * Pure read-only calculation; never fabricates remote quota numbers.
 */
export function collectPrismUsageSnapshot(now: number = Date.now()): PrismUsageSnapshot {
  const state = flowChatStore.getState();
  const sessions = Array.from(state.sessions.values());
  const activeSession = state.activeSessionId ? state.sessions.get(state.activeSessionId) : undefined;

  const todayKey = toDateKey(now);
  const dailyMap = new Map<string, PrismUsageBucket>();
  for (let i = 6; i >= 0; i -= 1) {
    const ts = now - i * DAY_MS;
    const key = toDateKey(ts);
    dailyMap.set(key, {
      dateKey: key,
      label: toShortLabel(ts),
      tokens: 0,
      turns: 0,
    });
  }

  const heatmapMap = new Map<string, { dateKey: string; label: string; tokens: number; turns: number }>();
  for (let i = 97; i >= 0; i -= 1) {
    const ts = now - i * DAY_MS;
    const key = toDateKey(ts);
    heatmapMap.set(key, {
      dateKey: key,
      label: toShortLabel(ts),
      tokens: 0,
      turns: 0,
    });
  }

  let fiveHourTokens = 0;
  let fiveHourTurns = 0;
  const fiveHourSessionIds = new Set<string>();
  let weeklyTokens = 0;
  let weeklyTurns = 0;
  const weeklySessionIds = new Set<string>();
  let todayTokens = 0;
  let todayTurns = 0;
  let totalTokensAll = 0;
  let totalTurnsAll = 0;
  let estimatedInputTotal = 0;
  let estimatedCachedTotal = 0;

  for (const session of sessions) {
    const sessionTokens = safeNumber(
      (session as unknown as { currentTokenUsage?: number; lastContextTokens?: number }).currentTokenUsage
      ?? (session as unknown as { lastContextTokens?: number }).lastContextTokens,
    );
    const turns = Array.isArray(session.dialogTurns) ? session.dialogTurns : [];
    const sessionUpdatedAt = safeNumber(
      (session as unknown as { lastActiveAt?: number; createdAt?: number }).lastActiveAt
      ?? session.createdAt,
    );

    if (turns.length === 0) {
      totalTokensAll += sessionTokens;
      if (sessionUpdatedAt > 0 && sessionTokens > 0) {
        const key = toDateKey(sessionUpdatedAt);
        const hCell = heatmapMap.get(key);
        if (hCell) hCell.tokens += sessionTokens;
        if (now - sessionUpdatedAt <= SEVEN_DAYS_MS) {
          weeklyTokens += sessionTokens;
          weeklySessionIds.add(session.sessionId);
          const bucket = dailyMap.get(key);
          if (bucket) bucket.tokens += sessionTokens;
          if (key === todayKey) todayTokens += sessionTokens;
          if (now - sessionUpdatedAt <= FIVE_HOURS_MS) {
            fiveHourTokens += sessionTokens;
            fiveHourSessionIds.add(session.sessionId);
          }
        }
      }
      continue;
    }

    const perTurnFallback = turns.length > 0 && sessionTokens > 0
      ? Math.round(sessionTokens / turns.length)
      : 0;

    for (const turn of turns) {
      const turnTs = safeNumber(turn.endTime ?? turn.startTime ?? sessionUpdatedAt);
      const turnRecord = turn as unknown as {
        tokenUsage?: {
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
          cachedTokens?: number;
          cacheReadTokens?: number;
        };
      };
      const usage = turnRecord.tokenUsage;
      const turnTokens = usage
        ? safeNumber(usage.totalTokens) || (safeNumber(usage.inputTokens) + safeNumber(usage.outputTokens))
        : perTurnFallback;
      const inputTokens = usage ? safeNumber(usage.inputTokens) : 0;
      const cachedTokens = usage ? (safeNumber(usage.cachedTokens) || safeNumber(usage.cacheReadTokens)) : 0;
      if (inputTokens > 0) {
        estimatedInputTotal += inputTokens;
        estimatedCachedTotal += Math.min(inputTokens, cachedTokens);
      }

      totalTurnsAll += 1;
      totalTokensAll += turnTokens;
      if (turnTs <= 0) continue;
      const turnKey = toDateKey(turnTs);
      const hCell = heatmapMap.get(turnKey);
      if (hCell) {
        hCell.turns += 1;
        hCell.tokens += turnTokens;
      }
      const age = now - turnTs;
      if (age <= SEVEN_DAYS_MS) {
        weeklyTurns += 1;
        weeklyTokens += turnTokens;
        weeklySessionIds.add(session.sessionId);
        const key = toDateKey(turnTs);
        const bucket = dailyMap.get(key);
        if (bucket) {
          bucket.turns += 1;
          bucket.tokens += turnTokens;
        }
        if (key === todayKey) {
          todayTurns += 1;
          todayTokens += turnTokens;
        }
      }
      if (age <= FIVE_HOURS_MS) {
        fiveHourTurns += 1;
        fiveHourTokens += turnTokens;
        fiveHourSessionIds.add(session.sessionId);
      }
    }
  }

  const activeSessionTokens = safeNumber(
    (activeSession as unknown as { currentTokenUsage?: number })?.currentTokenUsage,
  );
  const activeSessionMaxTokens = safeNumber(
    (activeSession as unknown as { maxContextTokens?: number })?.maxContextTokens,
  ) || 200_000;

  const rawCells = Array.from(heatmapMap.values());
  const maxHeat = Math.max(1, ...rawCells.map(c => c.tokens || c.turns * 4000));
  let activeDays = 0;
  const heatmapCells = rawCells.map(cell => {
    const score = cell.tokens || cell.turns * 4000;
    if (score > 0) activeDays += 1;
    const ratio = score / maxHeat;
    const level: 0 | 1 | 2 | 3 | 4 = score <= 0 ? 0 : ratio < 0.25 ? 1 : ratio < 0.5 ? 2 : ratio < 0.78 ? 3 : 4;
    return { ...cell, level };
  });
  // Approx 100k tokens ~ 1 short technical book
  const booksEquivalent = Math.round((totalTokensAll / 100_000) * 10) / 10;

  return {
    fiveHourTokens,
    fiveHourTurns,
    fiveHourSessions: fiveHourSessionIds.size,
    fiveHourRatePerHour: Math.round(fiveHourTokens / 5),
    weeklyTokens,
    weeklyTurns,
    weeklySessions: weeklySessionIds.size,
    todayTokens,
    todayTurns,
    totalSessions: sessions.length,
    totalTokensAll,
    totalTurnsAll,
    activeDays,
    booksEquivalent,
    activeSessionTokens,
    activeSessionMaxTokens,
    cacheEfficiencyPct: estimatedInputTotal > 0
      ? Math.round((estimatedCachedTotal / estimatedInputTotal) * 100)
      : null,
    dailySeries: Array.from(dailyMap.values()),
    heatmapCells,
  };
}

export function formatCompactUsageNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}
