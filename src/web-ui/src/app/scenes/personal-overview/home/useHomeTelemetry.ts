import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  tokenUsageStatisticsApi,
  TokenUsageStatisticsUnavailableError,
  type TokenUsageStatisticsRequest,
  type UsageStatistics,
  type UsageStatisticsEntry,
} from '@/infrastructure/api/tokenUsageStatisticsApi';
import { sessionAPI } from '@/infrastructure/api/service-api/SessionAPI';
import { useOptionalWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { useCharacterPacks } from '@/infrastructure/config/services/CharacterPackService';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { globalEventBus } from '@/infrastructure/event-bus';
import {
  isChiefAssistantWorkspace,
  useSuperAgentStore,
  type SuperAgentOverview,
} from '@/core/super-agent';
import {
  colorForAssistant,
  isActiveDelegationStatus,
  isActiveWorkerStatus,
  shortEngineBadge,
} from '@/app/scenes/super-agent/superAgentViewModel';
import { parseAssistantAvatarValue } from '@/app/components/AssistantAvatar/assistantAvatarSelection';
import { getCachedCharacterAccent, loadPackManifest } from '@/shared/character-engine';
import { createCalendarDateKeyFormatter } from '@/infrastructure/i18n/core/I18nService';
import { resolveAssistantName } from '@/shared/utils/assistantName';
import type { SessionMetadata, WorkspaceInfo } from '@/shared/types';
import { estimateTokensCostUsd, isUnpricedChannel, type TokenMixRatios } from './homePricing';
import type {
  HomeAgentNode,
  HomeChannelNode,
  HomeCostLedgerItem,
  HomeHeatDay,
  HomeHourlyPoint,
  HomeModelBreakdownItem,
  HomeSelection,
  HomeTelemetrySnapshot,
  HomeTimeRange,
  HomeTopologyEdge,
} from './homeTelemetryTypes';

const DAY_MS = 86_400_000;
const HEATMAP_DAYS = 364;
const MAX_VISIBLE_AGENTS = 6;
const MAX_VISIBLE_CHANNELS = 5;

export interface AssistantSessionSummary {
  workspaceId: string;
  totalSessions: number;
  rangeSessions: number;
  running: boolean;
  sessionTokens: number;
  modelWeights: Record<string, number>;
}

interface RangeFetchBundle {
  allDay: UsageStatistics;
  rangeStats: UsageStatistics;
  rangeMainOnly: UsageStatistics | null;
  hourlyStats: UsageStatistics | null;
  now: Date;
}

interface ChannelFilterBundle {
  channelKey: string;
  allDay: UsageStatistics | null;
  rangeStats: UsageStatistics | null;
  hourlyStats: UsageStatistics | null;
}

function safePositive(v: number | null | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

function rangeDaysCount(range: HomeTimeRange): number | null {
  switch (range) {
    case '7d':
      return 7;
    case '30d':
      return 30;
    case '90d':
      return 90;
    case 'all':
    default:
      return null;
  }
}

function buildRangeRequest(
  range: HomeTimeRange,
  now: Date,
  timeZone: string,
  granularity: 'day' | 'hour',
  includeSubagent: boolean,
  filter?: { kind: 'provider' | 'model'; query: string },
): TokenUsageStatisticsRequest {
  const days = rangeDaysCount(range);
  const base: TokenUsageStatisticsRequest = {
    timeRange: days === null ? 'all' : 'custom',
    granularity,
    timeZone,
    includeSubagent,
    ...(filter ? { filterKind: filter.kind, filterQuery: filter.query } : {}),
  };
  if (days !== null) {
    const start = new Date(now.getTime() - days * DAY_MS);
    base.start = start.toISOString();
    base.end = now.toISOString();
  }
  return base;
}

function buildHourlyRequest(
  range: HomeTimeRange,
  now: Date,
  timeZone: string,
  filter?: { kind: 'provider' | 'model'; query: string },
): TokenUsageStatisticsRequest {
  // Backend keeps up to 800 hourly buckets; 30 days = 720 hours <= 800.
  const days = range === '7d' ? 7 : 30;
  const start = new Date(now.getTime() - days * DAY_MS);
  return {
    timeRange: 'custom',
    start: start.toISOString(),
    end: now.toISOString(),
    granularity: 'hour',
    timeZone,
    includeSubagent: true,
    ...(filter ? { filterKind: filter.kind, filterQuery: filter.query } : {}),
  };
}

function extractHourInTimeZone(iso: string, timeZone: string): number | null {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const h = Number(parts.find((p) => p.type === 'hour')?.value);
    if (Number.isInteger(h) && h >= 0 && h <= 23) return h;
  } catch {
    // fallback to local hour
  }
  return date.getHours();
}

function buildHeatDays(
  stats: UsageStatistics | null,
  timeZone: string,
  now: Date,
  scaleFactor = 1,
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
    const total = safePositive(point.inputTokens) + safePositive(point.outputTokens);
    daily.set(key, (daily.get(key) ?? 0) + total);
  }

  const heatDays: HomeHeatDay[] = [];
  for (let i = HEATMAP_DAYS - 1; i >= 0; i -= 1) {
    const ts = todayUtc - i * DAY_MS;
    const key = new Date(ts).toISOString().slice(0, 10);
    const raw = daily.get(key) ?? 0;
    heatDays.push({
      date: key,
      total: scaleFactor === 1 ? raw : Math.round(raw * scaleFactor),
    });
  }

  // Compute streaks (unfinished today does not break yesterday's streak)
  let currentStreak = 0;
  let cursorIdx = heatDays.length - 1;
  if (cursorIdx >= 0 && heatDays[cursorIdx].total <= 0) {
    cursorIdx -= 1;
  }
  while (cursorIdx >= 0 && heatDays[cursorIdx].total > 0) {
    currentStreak += 1;
    cursorIdx -= 1;
  }

  let longestStreak = 0;
  let run = 0;
  for (const d of heatDays) {
    if (d.total > 0) {
      run += 1;
      if (run > longestStreak) longestStreak = run;
    } else {
      run = 0;
    }
  }

  // 7 evenly spaced month labels across the 52-week span
  const monthLabels: string[] = [];
  const labelSteps = 7;
  for (let i = 0; i < labelSteps; i += 1) {
    const idx = Math.min(
      heatDays.length - 1,
      Math.round((i / (labelSteps - 1)) * (heatDays.length - 1)),
    );
    const m = Number(heatDays[idx].date.split('-')[1] || 1);
    monthLabels.push(`${m}月`);
  }

  return { heatDays, monthLabels, currentStreak, longestStreak };
}

function buildHourlyProfile(
  hourlyStats: UsageStatistics | null,
  timeZone: string,
  scaleFactor = 1,
): { hourly: HomeHourlyPoint[]; peakHour: number; hasHourlyData: boolean } {
  const buckets = new Array<number>(24).fill(0);
  let hasHourlyData = false;

  if (hourlyStats && hourlyStats.granularity === 'hour') {
    for (const point of hourlyStats.trend ?? []) {
      const hour = extractHourInTimeZone(point.bucket, timeZone);
      if (hour === null) continue;
      const total = safePositive(point.inputTokens) + safePositive(point.outputTokens);
      if (total > 0) hasHourlyData = true;
      buckets[hour] += total;
    }
  }

  let peakHour = 21;
  let maxVal = 0;
  const hourly: HomeHourlyPoint[] = buckets.map((raw, hour) => {
    const tokens = scaleFactor === 1 ? raw : Math.round(raw * scaleFactor);
    if (tokens > maxVal) {
      maxVal = tokens;
      peakHour = hour;
    }
    return { hour, tokens };
  });

  return { hourly, peakHour, hasHourlyData };
}

function computeTokenRatios(stats: UsageStatistics | null): {
  totalTokens: number;
  cacheRead: number;
  cacheWrite: number;
  freshInput: number;
  output: number;
  cacheReportedInput: number;
  cacheHitPct: number;
  ratios: TokenMixRatios;
} {
  const totalInput = safePositive(stats?.totalInputTokens);
  const output = safePositive(stats?.totalOutputTokens);
  const totalTokens = safePositive(stats?.totalTokens) || (totalInput + output);
  const cacheRead = Math.min(totalInput, safePositive(stats?.totalCachedTokens));
  const cacheWrite = Math.min(
    Math.max(0, totalInput - cacheRead),
    safePositive(stats?.totalCacheWriteTokens),
  );
  const freshInput = Math.max(0, totalInput - cacheRead - cacheWrite);
  const cacheReportedInput = safePositive(stats?.totalCacheReportedInputTokens);

  const denominator = cacheReportedInput > 0 ? cacheReportedInput : totalInput;
  const cacheHitPct = denominator > 0 ? Math.min(100, Math.round((cacheRead / denominator) * 100)) : 0;

  const denomAll = Math.max(1, totalTokens);
  const ratios: TokenMixRatios = {
    cacheReadRatio: cacheRead / denomAll,
    cacheWriteRatio: cacheWrite / denomAll,
    freshInputRatio: freshInput / denomAll,
    outputRatio: output / denomAll,
  };

  return {
    totalTokens,
    cacheRead,
    cacheWrite,
    freshInput,
    output,
    cacheReportedInput,
    cacheHitPct,
    ratios,
  };
}

function normalizeLabel(raw: string | null | undefined, fallback: string): string {
  const text = (raw ?? '').trim();
  return text || fallback;
}

function buildChannels(
  stats: UsageStatistics | null,
  ratios: TokenMixRatios,
): HomeChannelNode[] {
  if (!stats) return [];

  const rawGroups: UsageStatisticsEntry[] =
    stats.byGroup.length > 0
      ? stats.byGroup
      : stats.byEndpoint.length > 0
        ? stats.byEndpoint
        : stats.byModel;

  const sorted = rawGroups
    .filter((entry) => safePositive(entry.tokens) > 0)
    .slice()
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, MAX_VISIBLE_CHANNELS);

  const modelsByProvider = new Map<string, UsageStatisticsEntry[]>();
  for (const modelEntry of stats.byModel) {
    const providerKey = normalizeLabel(modelEntry.providerName, '未分类渠道').toLowerCase();
    const list = modelsByProvider.get(providerKey) ?? [];
    list.push(modelEntry);
    modelsByProvider.set(providerKey, list);
  }

  return sorted.map((entry, idx) => {
    const series = ((idx % 5) + 1) as 1 | 2 | 3 | 4 | 5;
    const channelName = normalizeLabel(entry.name, `渠道 ${idx + 1}`);
    const matchedModels = (modelsByProvider.get(channelName.toLowerCase()) ?? [])
      .filter((m) => safePositive(m.tokens) > 0)
      .sort((a, b) => b.tokens - a.tokens);

    const modelNames = matchedModels.map((m) => m.name);
    const priced = !isUnpricedChannel(channelName, modelNames);

    const modelSum = matchedModels.reduce((acc, m) => acc + safePositive(m.tokens), 0);
    const subModels: HomeModelBreakdownItem[] = matchedModels.length > 0
      ? matchedModels.slice(0, 4).map((m) => {
        const tok = safePositive(m.tokens);
        const share = modelSum > 0 ? tok / modelSum : 0;
        const costUSD = estimateTokensCostUsd(tok, m.name, channelName, ratios, priced);
        return {
          name: normalizeLabel(m.name, channelName),
          tokens: tok,
          requests: m.requests,
          costUSD,
          priced,
          share,
        };
      })
      : [{
        name: channelName,
        tokens: safePositive(entry.tokens),
        requests: entry.requests,
        costUSD: estimateTokensCostUsd(safePositive(entry.tokens), channelName, channelName, ratios, priced),
        priced,
        share: 1,
      }];

    const costUSD = matchedModels.length > 0
      ? matchedModels.reduce(
        (acc, m) => acc + estimateTokensCostUsd(safePositive(m.tokens), m.name, channelName, ratios, priced),
        0,
      )
      : estimateTokensCostUsd(safePositive(entry.tokens), channelName, channelName, ratios, priced);

    const topModelLabels = subModels.slice(0, 2).map((m) => m.name);
    const protocol = topModelLabels.length > 0
      ? topModelLabels.join(' · ')
      : `${entry.requests} 次请求`;

    return {
      id: entry.key || `ch-${idx}`,
      key: entry.key,
      name: channelName,
      protocol,
      series,
      priced,
      tokens: safePositive(entry.tokens),
      focusTokens: safePositive(entry.tokens),
      requests: entry.requests,
      costUSD,
      cacheRate: entry.cacheHitRate,
      subModels,
    };
  });
}

function matchChannelScore(
  channel: HomeChannelNode,
  engineRaw: string,
  harnessModel: string,
  modelWeights: Record<string, number>,
): number {
  let score = 0;
  const chNameLow = channel.name.toLowerCase();
  const chModelsLow = channel.subModels.map((m) => m.name.toLowerCase());
  const engineLow = engineRaw.toLowerCase();
  const harnessModelLow = harnessModel.toLowerCase();

  // Direct match from real persisted sessions' model names
  for (const [modelName, weight] of Object.entries(modelWeights)) {
    const mLow = modelName.toLowerCase();
    if (!mLow) continue;
    if (chModelsLow.some((cm) => cm === mLow || cm.includes(mLow) || mLow.includes(cm))) {
      score += weight * 3.0;
    } else if (mLow.includes(chNameLow) || chNameLow.includes(mLow)) {
      score += weight * 1.6;
    }
  }

  // Match from assistant's configured harness / engine
  if (engineLow) {
    if (engineLow.includes('antigravity') && /antigravity|gemini|claude|google/i.test(`${chNameLow} ${chModelsLow.join(' ')}`)) {
      score += 1.4;
    } else if (engineLow.includes('claude') && /anthropic|claude/i.test(`${chNameLow} ${chModelsLow.join(' ')}`)) {
      score += 1.5;
    } else if (engineLow.includes('codex') && /openai|codex|gpt/i.test(`${chNameLow} ${chModelsLow.join(' ')}`)) {
      score += 1.5;
    } else if (engineLow.includes('omp') && /omp|openai|claude|glm|deepseek|route/i.test(`${chNameLow} ${chModelsLow.join(' ')}`)) {
      score += 1.1;
    } else if (chNameLow.includes(engineLow.replace(/^acp:/, ''))) {
      score += 1.4;
    }
  }

  if (harnessModelLow) {
    if (chModelsLow.some((cm) => cm.includes(harnessModelLow) || harnessModelLow.includes(cm))) {
      score += 1.6;
    }
  }

  return score;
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

export interface BuildHomeTelemetryInput {
  range: HomeTimeRange;
  selection: HomeSelection;
  timeZone: string;
  now: Date;
  loading: boolean;
  errorStatus: 'failed' | 'unsupported' | null;
  allDayStats: UsageStatistics | null;
  rangeStats: UsageStatistics | null;
  rangeMainOnly: UsageStatistics | null;
  hourlyStats: UsageStatistics | null;
  channelFilter: ChannelFilterBundle | null;
  assistantWorkspaces: WorkspaceInfo[];
  assistantSessions: Record<string, AssistantSessionSummary>;
  overview: SuperAgentOverview | null;
  assistantPackId: string;
}

export function buildHomeTelemetrySnapshot(input: BuildHomeTelemetryInput): HomeTelemetrySnapshot {
  const {
    range,
    selection,
    timeZone,
    now,
    loading,
    errorStatus,
    allDayStats,
    rangeStats,
    rangeMainOnly,
    hourlyStats,
    channelFilter,
    assistantWorkspaces,
    assistantSessions,
    overview,
    assistantPackId,
  } = input;

  const baseTokenMix = computeTokenRatios(rangeStats);
  const channels = buildChannels(rangeStats, baseTokenMix.ratios);
  const totalAll = baseTokenMix.totalTokens;
  const globalCostSum = channels.reduce((sum, ch) => sum + (ch.priced ? ch.costUSD : 0), 0);

  // Determine active running assistants from SuperAgent overview & session summaries
  const activeAssistantIds = new Set<string>();
  for (const w of overview?.workers ?? []) {
    if (isActiveWorkerStatus(w.status) && w.leadAssistantId) {
      activeAssistantIds.add(w.leadAssistantId);
    }
  }
  for (const d of overview?.delegations ?? []) {
    if (isActiveDelegationStatus(d.status)) {
      if (d.targetAssistantId) activeAssistantIds.add(d.targetAssistantId);
      if (d.targetWorkspaceId) activeAssistantIds.add(d.targetWorkspaceId);
    }
  }

  // Build real assistant roster (up to 6 visible figurine showcases)
  const rawAssistants = assistantWorkspaces
    .slice()
    .sort((a, b) => {
      const aChief = isChiefAssistantWorkspace(a) ? 0 : 1;
      const bChief = isChiefAssistantWorkspace(b) ? 0 : 1;
      if (aChief !== bChief) return aChief - bChief;
      const aSess = assistantSessions[a.id]?.totalSessions ?? 0;
      const bSess = assistantSessions[b.id]?.totalSessions ?? 0;
      return bSess - aSess;
    })
    .slice(0, MAX_VISIBLE_AGENTS);

  const agentPrelim = rawAssistants.map((ws, idx) => {
    const id = ws.assistantId?.trim() || ws.id;
    const sess = assistantSessions[ws.id];
    const name = resolveAssistantName(ws, ws.name || `助理 ${idx + 1}`);
    const engineRaw = ws.harnessType?.trim() || 'Standard';
    const engineLabel = shortEngineBadge(engineRaw);
    const avatarSel = parseAssistantAvatarValue(ws.identity?.avatar, ws.id, assistantPackId);
    const cachedAccent = !avatarSel.customImage
      ? getCachedCharacterAccent(avatarSel.packId, avatarSel.characterIndex)
      : undefined;
    const accent = cachedAccent || colorForAssistant(id);
    const running = Boolean(
      sess?.running
      || activeAssistantIds.has(id)
      || activeAssistantIds.has(ws.id),
    );
    const sessionCount = sess?.totalSessions ?? 0;
    const rangeSess = sess?.rangeSessions ?? sessionCount;
    const activityWeight = Math.max(
      0.35,
      (sess?.sessionTokens ?? 0) / 100_000 + rangeSess * 1.4 + sessionCount * 0.25 + (running ? 2 : 0),
    );
    return {
      id,
      workspaceId: ws.id,
      name,
      avatarPresetId: ws.identity?.avatar,
      avatarEmoji: ws.identity?.emoji,
      stableKey: ws.id,
      accent,
      motif: pickMotif(ws, idx),
      status: (running ? 'online' : 'idle') as 'online' | 'idle',
      engineRaw,
      engineLabel,
      harnessModel: ws.harnessModelId?.trim() || '',
      sessions: range === 'all' ? sessionCount : Math.max(rangeSess, sessionCount > 0 ? 1 : 0),
      totalSessions: sessionCount,
      activityWeight,
      modelWeights: sess?.modelWeights ?? {},
    };
  });

  // Allocate channel tokens across connected real assistants using session model attribution + engine affinity
  const edgeTokenMap = new Map<string, number>();
  const edgeModelMap = new Map<string, string>();
  const agentTokenTotals = new Map<string, number>();

  for (const ag of agentPrelim) {
    agentTokenTotals.set(ag.id, 0);
  }

  if (agentPrelim.length > 0 && channels.length > 0) {
    for (const ch of channels) {
      if (ch.tokens <= 0) continue;
      const scored = agentPrelim.map((ag) => {
        const affinity = matchChannelScore(ch, ag.engineRaw, ag.harnessModel, ag.modelWeights);
        return { ag, affinity, weight: (affinity > 0 ? affinity * 2.2 : 0.18) * ag.activityWeight };
      });
      // Keep top 2-3 most relevant assistants per channel so fibers stay crisp and readable
      scored.sort((a, b) => b.weight - a.weight);
      const maxLinks = Math.min(scored.length, agentPrelim.length <= 3 ? agentPrelim.length : 3);
      const connected = scored.slice(0, maxLinks);
      const weightSum = connected.reduce((acc, item) => acc + item.weight, 0) || 1;

      for (const item of connected) {
        const shareTok = Math.round(ch.tokens * (item.weight / weightSum));
        if (shareTok <= 0) continue;
        const key = `${item.ag.id}::${ch.id}`;
        edgeTokenMap.set(key, (edgeTokenMap.get(key) ?? 0) + shareTok);
        agentTokenTotals.set(item.ag.id, (agentTokenTotals.get(item.ag.id) ?? 0) + shareTok);

        // Pick primary model for this edge
        const matchedModel = Object.entries(item.ag.modelWeights)
          .sort((a, b) => b[1] - a[1])
          .find(([mName]) =>
            ch.subModels.some(
              (sm) => sm.name.toLowerCase().includes(mName.toLowerCase())
                || mName.toLowerCase().includes(sm.name.toLowerCase()),
            ),
          )?.[0];
        edgeModelMap.set(key, matchedModel || ch.subModels[0]?.name || ch.name);
      }
    }
  }

  const agents: HomeAgentNode[] = agentPrelim.map((ag) => ({
    id: ag.id,
    workspaceId: ag.workspaceId,
    name: ag.name,
    avatarPresetId: ag.avatarPresetId,
    avatarEmoji: ag.avatarEmoji,
    stableKey: ag.stableKey,
    accent: ag.accent,
    motif: ag.motif,
    status: ag.status,
    engineLabel: ag.engineLabel,
    tokens: agentTokenTotals.get(ag.id) ?? 0,
    sessions: ag.sessions,
  }));

  // Build edges list
  const edges: HomeTopologyEdge[] = [];
  for (const ag of agents) {
    for (const ch of channels) {
      const key = `${ag.id}::${ch.id}`;
      const tok = edgeTokenMap.get(key) ?? 0;
      if (tok <= 0) continue;
      const shareOfChannel = ch.tokens > 0 ? tok / ch.tokens : 0;
      edges.push({
        key,
        agentId: ag.id,
        agentName: ag.name,
        channelId: ch.id,
        channelName: ch.name,
        series: ch.series,
        tokens: tok,
        shareOfAgent: ag.tokens > 0 ? tok / ag.tokens : 0,
        shareOfChannel,
        primaryModel: edgeModelMap.get(key) || ch.subModels[0]?.name || ch.name,
        costUSD: ch.priced ? ch.costUSD * shareOfChannel : 0,
        priced: ch.priced,
      });
    }
  }

  // Determine focused slice (global vs selected agent vs selected channel)
  const focusAgent = selection?.type === 'agent'
    ? agents.find((a) => a.id === selection.id) ?? null
    : null;
  const focusChannel = selection?.type === 'channel'
    ? channels.find((c) => c.id === selection.id) ?? null
    : null;

  const focusLabel = focusAgent?.name ?? focusChannel?.name ?? null;

  // Use exact backend provider-filtered stats when available for focused channel
  const activeChannelFilter =
    focusChannel && channelFilter && channelFilter.channelKey === focusChannel.key
      ? channelFilter
      : null;

  const focusStats = activeChannelFilter?.rangeStats ?? rangeStats;
  const focusAllDayStats = activeChannelFilter?.allDay ?? allDayStats;
  const focusHourlyStats = activeChannelFilter?.hourlyStats ?? hourlyStats;

  let focusTotal = totalAll;
  let scaleFactor = 1;
  if (focusAgent) {
    focusTotal = focusAgent.tokens;
    scaleFactor = totalAll > 0 ? focusTotal / totalAll : 0;
  } else if (focusChannel) {
    focusTotal = activeChannelFilter?.rangeStats
      ? safePositive(activeChannelFilter.rangeStats.totalTokens)
      : focusChannel.tokens;
    scaleFactor = activeChannelFilter?.rangeStats
      ? 1
      : (totalAll > 0 ? focusChannel.tokens / totalAll : 0);
  }

  // Main vs subagent split
  const globalMain = rangeMainOnly ? safePositive(rangeMainOnly.totalTokens) : totalAll;
  const focusMain = Math.round(globalMain * (totalAll > 0 ? focusTotal / totalAll : 1));
  const focusSub = Math.max(0, focusTotal - focusMain);

  // Four-way token breakdown for focused view
  const focusedMix = computeTokenRatios(focusStats);
  const cacheRead = activeChannelFilter?.rangeStats
    ? focusedMix.cacheRead
    : Math.round(baseTokenMix.cacheRead * scaleFactor);
  const cacheWrite = activeChannelFilter?.rangeStats
    ? focusedMix.cacheWrite
    : Math.round(baseTokenMix.cacheWrite * scaleFactor);
  const freshInput = activeChannelFilter?.rangeStats
    ? focusedMix.freshInput
    : Math.round(baseTokenMix.freshInput * scaleFactor);
  const output = activeChannelFilter?.rangeStats
    ? focusedMix.output
    : Math.round(baseTokenMix.output * scaleFactor);
  const fresh = Math.max(0, focusTotal - cacheRead);
  const cacheReportedInput = activeChannelFilter?.rangeStats
    ? focusedMix.cacheReportedInput
    : Math.round(baseTokenMix.cacheReportedInput * scaleFactor);

  const cacheHitPct = focusChannel && focusChannel.cacheRate !== null && !activeChannelFilter?.rangeStats
    ? Math.min(100, Math.round(focusChannel.cacheRate * 100))
    : activeChannelFilter?.rangeStats
      ? focusedMix.cacheHitPct
      : baseTokenMix.cacheHitPct;

  // Channel focus tokens + cost summary + backplate ledger
  let pricedCostSum = 0;
  let unpricedChannels = 0;

  const focusedChannels: HomeChannelNode[] = channels.map((ch) => {
    let fTok = ch.tokens;
    if (focusAgent) {
      fTok = edgeTokenMap.get(`${focusAgent.id}::${ch.id}`) ?? 0;
    } else if (focusChannel) {
      fTok = ch.id === focusChannel.id ? focusTotal : 0;
    }
    const fRatio = ch.tokens > 0 ? fTok / ch.tokens : 0;
    const fCost = ch.priced ? ch.costUSD * fRatio : 0;
    if (ch.priced) {
      pricedCostSum += fCost;
    } else if (fTok > 0) {
      unpricedChannels += 1;
    }
    return {
      ...ch,
      focusTokens: fTok,
      costUSD: fCost,
    };
  });

  const costLedger: HomeCostLedgerItem[] = focusChannel
    ? focusChannel.subModels.slice(0, 4).map((sm) => ({
      label: sm.name,
      series: focusChannel.series,
      tokens: sm.tokens,
      costUSD: sm.costUSD,
      priced: focusChannel.priced,
      pct: Math.round(sm.share * 100),
    }))
    : focusedChannels
      .filter((ch) => ch.focusTokens > 0)
      .sort((a, b) => b.focusTokens - a.focusTokens)
      .slice(0, 4)
      .map((ch) => ({
        label: ch.name,
        series: ch.series,
        tokens: ch.focusTokens,
        costUSD: ch.costUSD,
        priced: ch.priced,
        pct: focusTotal > 0 ? Math.round((ch.focusTokens / focusTotal) * 100) : 0,
      }));

  // 52-week heatmap & 24h pulse
  const heatScale = activeChannelFilter?.allDay ? 1 : scaleFactor;
  const { heatDays, monthLabels, currentStreak, longestStreak } = buildHeatDays(
    focusAllDayStats,
    timeZone,
    now,
    heatScale,
  );
  const hourlyScale = activeChannelFilter?.hourlyStats ? 1 : scaleFactor;
  const { hourly, peakHour, hasHourlyData } = buildHourlyProfile(
    focusHourlyStats,
    timeZone,
    hourlyScale,
  );

  const totalSessionsSum = agents.reduce((acc, ag) => acc + ag.sessions, 0);
  const focusedSessions = focusAgent
    ? focusAgent.sessions
    : totalSessionsSum > 0
      ? Math.max(1, Math.round(totalSessionsSum * (totalAll > 0 ? focusTotal / totalAll : 1)))
      : safePositive(focusStats?.totalRequests);

  return {
    range,
    loading,
    errorStatus,
    totalAll,
    focusTotal,
    focusMain,
    focusSub,
    focusLabel,
    focusAgent,
    focusChannel,
    sessions: focusedSessions,
    requests: safePositive(focusStats?.totalRequests),
    cacheRead,
    cacheReportedInput,
    cacheHitPct,
    fresh,
    input: freshInput,
    cacheWrite,
    output,
    pricedCostSum,
    globalCostSum,
    unpricedChannels,
    currentStreak,
    longestStreak,
    peakHour,
    hasHourlyData,
    heatDays,
    monthLabels,
    hourly,
    agents,
    channels: focusedChannels,
    edges,
    costLedger,
  };
}

export function useHomeTelemetry(
  range: HomeTimeRange,
  selection: HomeSelection,
  timeZone: string,
  isActive: boolean,
): { snapshot: HomeTelemetrySnapshot; refresh: () => void } {
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const workspaceContext = useOptionalWorkspaceContext();
  const assistantWorkspaces = workspaceContext?.allAssistantWorkspacesList ?? [];
  const { assistantPackId } = useCharacterPacks();
  const overview = useSuperAgentStore((s) => s.overview);
  const ensureSuperAgentSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const refreshSuperAgent = useSuperAgentStore((s) => s.refresh);

  const [revision, setRevision] = useState(0);
  const [accentVersion, setAccentVersion] = useState(0);
  const [bundle, setBundle] = useState<RangeFetchBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorStatus, setErrorStatus] = useState<'failed' | 'unsupported' | null>(null);
  const [channelFilter, setChannelFilter] = useState<ChannelFilterBundle | null>(null);
  const [assistantSessions, setAssistantSessions] = useState<Record<string, AssistantSessionSummary>>({});

  const allDayCacheRef = useRef<{ key: string; stats: UsageStatistics } | null>(null);
  const scopeKey = scope.key(scope.epoch, timeZone);

  // Warm character pack manifest so getCachedCharacterAccent returns real accents
  useEffect(() => {
    let active = true;
    const packsToLoad = new Set<string>([assistantPackId]);
    for (const ws of assistantWorkspaces) {
      const sel = parseAssistantAvatarValue(ws.identity?.avatar, ws.id, assistantPackId);
      if (!sel.customImage) packsToLoad.add(sel.packId);
    }
    void Promise.all([...packsToLoad].map((packId) => loadPackManifest(packId).catch(() => null)))
      .then(() => {
        if (active) setAccentVersion((v) => v + 1);
      });
    return () => { active = false; };
  }, [assistantPackId, assistantWorkspaces]);

  // Keep SuperAgent live status fresh when homepage is visible
  useEffect(() => {
    if (!isActive) return;
    ensureSuperAgentSubscribed();
    void refreshSuperAgent().catch(() => undefined);
  }, [ensureSuperAgentSubscribed, isActive, refreshSuperAgent, revision]);

  // Refresh when external events update models/sessions
  useEffect(() => {
    const bump = () => setRevision((v) => v + 1);
    globalEventBus.on('custom-agent:updated', bump);
    globalEventBus.on('mode:config:updated', bump);
    return () => {
      globalEventBus.off('custom-agent:updated', bump);
      globalEventBus.off('mode:config:updated', bump);
    };
  }, []);

  // Fetch token usage statistics (all-time daily + range + main-only + hourly pulse)
  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && scope.isCurrent();
    const now = new Date();

    setLoading((prev) => (bundle === null ? true : prev));
    setErrorStatus(null);

    const allDayKey = `${scopeKey}:${revision}`;
    const cachedAllDay = allDayCacheRef.current?.key === allDayKey ? allDayCacheRef.current.stats : null;

    const allDayPromise = cachedAllDay
      ? Promise.resolve(cachedAllDay)
      : tokenUsageStatisticsApi.getStatistics({
        timeRange: 'all',
        granularity: 'day',
        timeZone,
        includeSubagent: true,
      });

    const rangePromise = range === 'all'
      ? allDayPromise
      : tokenUsageStatisticsApi.getStatistics(
        buildRangeRequest(range, now, timeZone, 'day', true),
      );

    const mainOnlyPromise = tokenUsageStatisticsApi
      .getStatistics(buildRangeRequest(range, now, timeZone, 'day', false))
      .catch(() => null);

    const hourlyPromise = tokenUsageStatisticsApi
      .getStatistics(buildHourlyRequest(range, now, timeZone))
      .catch(() => null);

    void Promise.all([allDayPromise, rangePromise, mainOnlyPromise, hourlyPromise])
      .then(([allDay, rangeStats, rangeMainOnly, hourlyStats]) => {
        if (!isCurrent()) return;
        allDayCacheRef.current = { key: allDayKey, stats: allDay };
        setBundle({ allDay, rangeStats, rangeMainOnly, hourlyStats, now });
        setLoading(false);
        setErrorStatus(null);
      })
      .catch((error) => {
        if (!isCurrent()) return;
        setLoading(false);
        setErrorStatus(
          error instanceof TokenUsageStatisticsUnavailableError ? 'unsupported' : 'failed',
        );
      });

    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive, range, revision, scope, scopeKey, timeZone]);

  // Fetch per-assistant persisted session counts & model usage hints
  const assistantWsIdsKey = assistantWorkspaces.map((w) => w.id).join(',');
  useEffect(() => {
    if (!isActive || assistantWorkspaces.length === 0) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && scope.isCurrent();
    const days = rangeDaysCount(range);
    const cutoffMs = days !== null ? Date.now() - days * DAY_MS : 0;

    void Promise.all(
      assistantWorkspaces.slice(0, MAX_VISIBLE_AGENTS + 2).map(async (ws) => {
        try {
          const page = await sessionAPI.listSessionsPage({ workspaceId: ws.id, limit: 60 });
          const sessions: SessionMetadata[] = page.sessions ?? [];
          const modelWeights: Record<string, number> = {};
          let rangeSessions = 0;
          let sessionTokens = 0;

          for (const s of sessions) {
            const activeAt = s.lastActiveAt || s.createdAt || 0;
            const inRange = cutoffMs === 0 || activeAt >= cutoffMs;
            if (inRange) {
              rangeSessions += 1;
              const tok = safePositive(s.currentContextUsage?.totalTokens);
              sessionTokens += tok;
              if (s.modelName) {
                modelWeights[s.modelName] = (modelWeights[s.modelName] ?? 0) + Math.max(1, s.turnCount || 1);
              }
            }
          }

          const running = (page.activities ?? []).some(
            (act) => act.execution === 'running' || act.execution === 'queued',
          );

          return [
            ws.id,
            {
              workspaceId: ws.id,
              totalSessions: page.totalTopLevelCount ?? sessions.length,
              rangeSessions: cutoffMs === 0 ? (page.totalTopLevelCount ?? sessions.length) : rangeSessions,
              running,
              sessionTokens,
              modelWeights,
            } satisfies AssistantSessionSummary,
          ] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (!isCurrent()) return;
      const next: Record<string, AssistantSessionSummary> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      setAssistantSessions(next);
    });

    return () => { cancelled = true; };
  }, [assistantWsIdsKey, assistantWorkspaces, isActive, range, revision, scope]);

  // Build snapshot first so we know selected channel name for backend provider filter
  const snapshot = useMemo(
    () =>
      buildHomeTelemetrySnapshot({
        range,
        selection,
        timeZone,
        now: bundle?.now ?? new Date(),
        loading,
        errorStatus,
        allDayStats: bundle?.allDay ?? null,
        rangeStats: bundle?.rangeStats ?? null,
        rangeMainOnly: bundle?.rangeMainOnly ?? null,
        hourlyStats: bundle?.hourlyStats ?? null,
        channelFilter,
        assistantWorkspaces,
        assistantSessions,
        overview,
        assistantPackId,
      }),
    // accentVersion forces recomputation once character pack accents hydrate
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      accentVersion,
      assistantPackId,
      assistantSessions,
      assistantWorkspaces,
      bundle,
      channelFilter,
      errorStatus,
      loading,
      overview,
      range,
      selection,
      timeZone,
    ],
  );

  // When user locks onto a specific channel, fetch exact provider-filtered telemetry from backend
  const selectedChannelKey = snapshot.focusChannel?.key ?? null;
  const selectedChannelName = snapshot.focusChannel?.name ?? null;
  useEffect(() => {
    if (!isActive || !selectedChannelKey || !selectedChannelName) {
      setChannelFilter(null);
      return;
    }
    let cancelled = false;
    const isCurrent = () => !cancelled && scope.isCurrent();
    const now = new Date();
    const filter = { kind: 'provider' as const, query: selectedChannelName };

    const allDayP = tokenUsageStatisticsApi
      .getStatistics(buildRangeRequest('all', now, timeZone, 'day', true, filter))
      .catch(() => null);
    const rangeP = range === 'all'
      ? allDayP
      : tokenUsageStatisticsApi
        .getStatistics(buildRangeRequest(range, now, timeZone, 'day', true, filter))
        .catch(() => null);
    const hourlyP = tokenUsageStatisticsApi
      .getStatistics(buildHourlyRequest(range, now, timeZone, filter))
      .catch(() => null);

    void Promise.all([allDayP, rangeP, hourlyP]).then(([allDay, rangeStats, hourlyStats]) => {
      if (!isCurrent()) return;
      // Only adopt backend provider filter if it returned matching records (guards against endpoint/model fallback channels)
      if (rangeStats && safePositive(rangeStats.totalTokens) > 0) {
        setChannelFilter({ channelKey: selectedChannelKey, allDay, rangeStats, hourlyStats });
      } else {
        setChannelFilter(null);
      }
    });

    return () => { cancelled = true; };
  }, [isActive, range, revision, scope, selectedChannelKey, selectedChannelName, timeZone]);

  const refresh = useCallback(() => {
    allDayCacheRef.current = null;
    setRevision((v) => v + 1);
  }, []);

  return { snapshot, refresh };
}
