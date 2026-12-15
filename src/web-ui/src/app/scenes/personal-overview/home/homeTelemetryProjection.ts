import type { UsageStatistics, UsageStatisticsEntry, UsageChannel } from '@/infrastructure/api/tokenUsageStatisticsApi';
import { createCalendarDateKeyFormatter } from '@/infrastructure/i18n/core/I18nService';
import { isChiefAssistantWorkspace, type SuperAgentOverview } from '@/core/super-agent';
import { colorForAssistant, isActiveDelegationStatus, isActiveWorkerStatus, shortEngineBadge } from '@/app/scenes/super-agent/superAgentViewModel';
import { parseAssistantAvatarValue } from '@/app/components/AssistantAvatar/assistantAvatarSelection';
import { getCachedCharacterAccent } from '@/shared/character-engine';
import { resolveAssistantName } from '@/shared/utils/assistantName';
import type { WorkspaceInfo } from '@/shared/types';
import { estimateModelCost } from './homePricing';
import type { HomeAgentNode, HomeChannelNode, HomeHeatDay, HomeSelection, HomeTelemetrySnapshot, HomeTimeRange, HomeTopologyEdge } from './homeTelemetryTypes';

const DAY_MS = 86_400_000;
const HEATMAP_DAYS = 364;
export const rangeDays = (range: HomeTimeRange) => ({ '7d': 7, '30d': 30, '90d': 90, all: 365 })[range];

function buildHeatDays(
  stats: UsageStatistics | null,
  timeZone: string,
  now: Date,
  range: HomeTimeRange,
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

  const heatDays: HomeHeatDay[] = [];
  // Preserve the 52-week chart, extending it by one cell for a full 365-day query.
  for (let i = Math.max(HEATMAP_DAYS, rangeDays(range)) - 1; i >= 0; i -= 1) {
    const ts = todayUtc - i * DAY_MS;
    const key = new Date(ts).toISOString().slice(0, 10);
    const raw = daily.get(key) ?? 0;
    heatDays.push({
      date: key,
      total: raw,
      inRange: i < rangeDays(range),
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
  // Older hosts may expose supplier/endpoint aggregates but no binding identity.
  // Only attach model rows to their actual supplier; a model is not a channel.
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
      return {
        id: row.key, key: row.key, name: row.name, protocol: row.protocol || subModels.slice(0, 2).map(m => m.name).join(' · '),
        series: ((i % 5) + 1) as HomeChannelNode['series'], tokens: row.tokens, focusTokens: row.tokens,
        requests: row.requests, cacheRate: row.cacheHitRate, subModels,
        priced: subModels.some(m => m.priced),
        hasUnpricedUsage: subModels.reduce((sum, m) => sum + (m.priced ? m.tokens : 0), 0) < row.tokens,
        costUSD: subModels.reduce((sum, m) => sum + m.costUSD, 0),
      };
    });
}

export interface BuildHomeTelemetryInput {
  range: HomeTimeRange;
  selection: HomeSelection;
  timeZone: string;
  now: Date;
  loading: boolean;
  errorStatus: HomeTelemetrySnapshot['errorStatus'];
  rangeStats: UsageStatistics | null;
  focusedStats: UsageStatistics | null;
  assistantWorkspaces: WorkspaceInfo[];
  runningWorkspaces: ReadonlySet<string>;
  overview: SuperAgentOverview | null;
  assistantPackId: string;
}

export function buildHomeTelemetrySnapshot(input: BuildHomeTelemetryInput): HomeTelemetrySnapshot {
  const { selection, rangeStats, range, timeZone, now } = input;
  const focus = selection ? input.focusedStats : rangeStats;
  const allChannels = channelsOf(rangeStats);
  const focusChannels = selection ? channelsOf(focus) : allChannels;
  const focusedByKey = new Map(focusChannels.map(ch => [ch.key, ch]));
  const channels = allChannels.map(ch => {
    const slice = focusedByKey.get(ch.key);
    return {
      ...ch, focusTokens: slice?.tokens ?? 0, requests: slice?.requests ?? 0,
      cacheRate: slice?.cacheRate ?? null, subModels: slice?.subModels ?? [],
      costUSD: slice?.costUSD ?? 0, priced: slice?.priced ?? false, hasUnpricedUsage: slice?.hasUnpricedUsage,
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
  const focusedOwners = selection ? new Map((focus?.byAssistant ?? []).map(o => [o.key, o])) : owners;
  const forWorkspace = (ws: WorkspaceInfo, rows: Map<string, UsageStatisticsEntry>) =>
    [...new Set([ws.assistantId, ws.id])].flatMap(k => k && rows.has(k) ? [rows.get(k)!] : []);
  const agents: HomeAgentNode[] = input.assistantWorkspaces.map((ws, idx) => {
    const id = ws.assistantId || ws.id;
    const sel = parseAssistantAvatarValue(ws.identity?.avatar, ws.id, input.assistantPackId);
    const rows = forWorkspace(ws, owners);
    const selectedRows = selection ? forWorkspace(ws, focusedOwners) : rows;
    return {
      id, workspaceId: ws.id, stableKey: ws.id, name: resolveAssistantName(ws, ws.name || ws.id),
      avatarEmoji: ws.identity?.emoji, avatarPresetId: ws.identity?.avatar,
      accent: (!sel.customImage && getCachedCharacterAccent(sel.packId, sel.characterIndex)) || colorForAssistant(id),
      motif: pickMotif(ws, idx), status: active.has(id) || active.has(ws.id) ? 'online' : 'idle',
      engineLabel: shortEngineBadge(ws.harnessType?.trim() || 'Standard'),
      attributionAvailable: !!focus?.byAssistant,
      focusTokens: selectedRows.reduce((n, row) => n + row.tokens, 0),
      tokens: rows.reduce((n, row) => n + row.tokens, 0),
      sessions: focus?.byAssistant ? selectedRows.reduce((n, row) => n + (row.sessions ?? 0), 0) : null,
    };
  });
  const agentByKey = new Map<string, HomeAgentNode>();
  for (const agent of agents) {
    agentByKey.set(agent.id, agent);
    agentByKey.set(agent.workspaceId, agent);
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
  // Missing channel identity does not erase known model usage/cost, and
  // does not create a channel node or any assistant -> channel edge.
  const unroutedCost = (stats: UsageStatistics | null) => (stats?.unroutedModels ?? [])
    .map(m => estimateModelCost(m, m.providerName ?? ''));
  const unbound = unroutedCost(focus);
  for (const [i, m] of (focus?.unroutedModels ?? []).entries()) {
    const cost = unbound[i];
    costLedger.push(item(m.name, {tokens: m.tokens, costUSD: cost ?? 0, priced: cost != null}, 1));
  }
  const sumCosts = (costs: Array<number | null>) => costs.reduce<number>((n, cost) => n + (cost ?? 0), 0);
  return {
    range, loading: input.loading, errorStatus: input.errorStatus,
    totalAll: rangeStats?.totalTokens ?? 0, focusTotal, focusAgent, focusChannel,
    focusLabel: focusAgent?.name ?? focusChannel?.name ?? selection?.id ?? null,
    focusMain: focus?.mainTokens ?? 0,
    focusSub: focus?.mainTokens != null ? Math.max(0, focusTotal - focus.mainTokens) : 0,
    sessions: focus?.totalSessions ?? null, requests: focus?.totalRequests ?? 0,
    unknownCacheInput: Math.max(0, (focus?.totalInputTokens ?? 0) - fresh - cacheRead - cacheWrite),
    cacheRead, cacheWrite, fresh, input: fresh, output: focus?.totalOutputTokens ?? 0,
    cacheReportedInput, cacheHitPct: cacheReportedInput > 0 ? Math.round(100 * cacheRead / cacheReportedInput) : null,
    globalCostSum: allChannels.reduce((n, ch) => n + ch.costUSD, sumCosts(unroutedCost(rangeStats))),
    pricedCostSum: focusChannels.reduce((n, ch) => n + ch.costUSD, sumCosts(unbound)),
    hasPricedUsage: unbound.some(cost => cost != null) || focusChannels.some(ch => ch.priced),
    unpricedChannels: focusChannels.filter(ch => ch.hasUnpricedUsage).length,
    ...buildHeatDays(focus, timeZone, now, range),
    hourly, hasHourlyData: peak.tokens > 0, peakHour: peak.hour,
    agents, channels, edges: [...edgeRows.values()], costLedger,
  };
}
