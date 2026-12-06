import { describe, expect, it } from 'vitest';
import type { UsageStatistics } from '@/infrastructure/api/tokenUsageStatisticsApi';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import { buildHomeTelemetrySnapshot, type AssistantSessionSummary } from './useHomeTelemetry';

function makeUsage(overrides: Partial<UsageStatistics> = {}): UsageStatistics {
  return {
    totalRequests: 120,
    totalTokens: 100_000_000,
    totalInputTokens: 92_000_000,
    totalOutputTokens: 8_000_000,
    totalCachedTokens: 80_000_000,
    totalCacheWriteTokens: 4_000_000,
    totalCacheReportedInputTokens: 90_000_000,
    byModel: [
      {
        key: 'm1',
        name: 'Gemini 3 Pro',
        providerName: 'Antigravity',
        attributionStatus: 'resolved',
        requests: 70,
        tokens: 60_000_000,
        cacheHitRate: 0.91,
      },
      {
        key: 'm2',
        name: 'Claude Opus 4.5',
        providerName: 'Anthropic',
        attributionStatus: 'resolved',
        requests: 30,
        tokens: 25_000_000,
        cacheHitRate: 0.88,
      },
      {
        key: 'm3',
        name: 'GLM-5 Flash',
        providerName: '自建路由 dev-node',
        attributionStatus: 'resolved',
        requests: 20,
        tokens: 15_000_000,
        cacheHitRate: 0.72,
      },
    ],
    byGroup: [
      {
        key: 'g-antigravity',
        name: 'Antigravity',
        providerName: null,
        attributionStatus: 'resolved',
        requests: 70,
        tokens: 60_000_000,
        cacheHitRate: 0.91,
      },
      {
        key: 'g-anthropic',
        name: 'Anthropic',
        providerName: null,
        attributionStatus: 'resolved',
        requests: 30,
        tokens: 25_000_000,
        cacheHitRate: 0.88,
      },
      {
        key: 'g-self',
        name: '自建路由 dev-node',
        providerName: null,
        attributionStatus: 'resolved',
        requests: 20,
        tokens: 15_000_000,
        cacheHitRate: 0.72,
      },
    ],
    byEndpoint: [],
    trend: [
      {
        bucket: '2026-12-04T00:00:00Z',
        inputTokens: 12_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 10_000_000,
        cacheWriteTokens: 500_000,
        cacheHitRate: 0.85,
      },
      {
        bucket: '2026-12-05T00:00:00Z',
        inputTokens: 20_000_000,
        outputTokens: 2_000_000,
        cacheReadTokens: 18_000_000,
        cacheWriteTokens: 600_000,
        cacheHitRate: 0.9,
      },
      {
        bucket: '2026-12-06T00:00:00Z',
        inputTokens: 15_000_000,
        outputTokens: 1_500_000,
        cacheReadTokens: 13_000_000,
        cacheWriteTokens: 400_000,
        cacheHitRate: 0.88,
      },
    ],
    granularity: 'day',
    ...overrides,
  };
}

function makeAssistant(id: string, name: string, harnessType: string): WorkspaceInfo {
  return {
    id,
    assistantId: id,
    name,
    rootPath: `/assistants/${id}`,
    workspaceType: 'other',
    workspaceKind: WorkspaceKind.Assistant,
    languages: [],
    openedAt: '2026-12-01T00:00:00Z',
    lastAccessed: '2026-12-06T00:00:00Z',
    status: 'active',
    tags: [],
    harnessType,
    identity: { name, avatar: 'flint-char:v1:tufts:18' },
  } as WorkspaceInfo;
}

describe('buildHomeTelemetrySnapshot', () => {
  const now = new Date('2026-12-06T12:00:00+08:00');
  const assistants = [
    makeAssistant('hajimi', '哈基米', 'acp:antigravity'),
    makeAssistant('xiaoying', '小影', 'acp:claude-code'),
  ];
  const assistantSessions: Record<string, AssistantSessionSummary> = {
    hajimi: {
      workspaceId: 'hajimi',
      totalSessions: 42,
      rangeSessions: 20,
      running: true,
      sessionTokens: 5_000_000,
      modelWeights: { 'Gemini 3 Pro': 30 },
    },
    xiaoying: {
      workspaceId: 'xiaoying',
      totalSessions: 18,
      rangeSessions: 10,
      running: false,
      sessionTokens: 2_000_000,
      modelWeights: { 'Claude Opus 4.5': 15 },
    },
  };

  it('aggregates 52-week heatmap, streaks, 4-way cache split, and priced vs unpriced channels', () => {
    const stats = makeUsage();
    const hourlyStats = makeUsage({
      granularity: 'hour',
      trend: [
        {
          bucket: '2026-12-05T13:00:00Z', // 21:00 Asia/Shanghai
          inputTokens: 9_000_000,
          outputTokens: 1_000_000,
          cacheReadTokens: 8_000_000,
          cacheWriteTokens: 200_000,
          cacheHitRate: 0.9,
        },
      ],
    });
    const mainOnly = makeUsage({ totalTokens: 80_000_000 });

    const snap = buildHomeTelemetrySnapshot({
      range: '90d',
      selection: null,
      timeZone: 'Asia/Shanghai',
      now,
      loading: false,
      errorStatus: null,
      allDayStats: stats,
      rangeStats: stats,
      rangeMainOnly: mainOnly,
      hourlyStats,
      channelFilter: null,
      assistantWorkspaces: assistants,
      assistantSessions,
      overview: null,
      assistantPackId: 'tufts',
    });

    expect(snap.heatDays).toHaveLength(364);
    expect(snap.monthLabels).toHaveLength(7);
    expect(snap.currentStreak).toBe(3);
    expect(snap.longestStreak).toBe(3);
    expect(snap.focusTotal).toBe(100_000_000);
    expect(snap.focusMain).toBe(80_000_000);
    expect(snap.focusSub).toBe(20_000_000);
    expect(snap.cacheHitPct).toBe(89);
    expect(snap.unpricedChannels).toBe(1);
    expect(snap.pricedCostSum).toBeGreaterThan(0);
    expect(snap.peakHour).toBe(21);
    expect(snap.hasHourlyData).toBe(true);
    expect(snap.agents).toHaveLength(2);
    expect(snap.agents[0].status).toBe('online');
    expect(snap.channels).toHaveLength(3);
    expect(snap.channels[2].priced).toBe(false);
    expect(snap.edges.length).toBeGreaterThan(0);
  });

  it('filters metrics and cost ledger when a channel or agent node is selected', () => {
    const stats = makeUsage();
    const channelSnap = buildHomeTelemetrySnapshot({
      range: '90d',
      selection: { type: 'channel', id: 'g-self' },
      timeZone: 'Asia/Shanghai',
      now,
      loading: false,
      errorStatus: null,
      allDayStats: stats,
      rangeStats: stats,
      rangeMainOnly: null,
      hourlyStats: null,
      channelFilter: null,
      assistantWorkspaces: assistants,
      assistantSessions,
      overview: null,
      assistantPackId: 'tufts',
    });

    expect(channelSnap.focusLabel).toBe('自建路由 dev-node');
    expect(channelSnap.focusTotal).toBe(15_000_000);
    expect(channelSnap.pricedCostSum).toBe(0);
    expect(channelSnap.costLedger[0]?.label).toBe('GLM-5 Flash');
    expect(channelSnap.costLedger[0]?.priced).toBe(false);

    const agentSnap = buildHomeTelemetrySnapshot({
      range: '90d',
      selection: { type: 'agent', id: 'hajimi' },
      timeZone: 'Asia/Shanghai',
      now,
      loading: false,
      errorStatus: null,
      allDayStats: stats,
      rangeStats: stats,
      rangeMainOnly: null,
      hourlyStats: null,
      channelFilter: null,
      assistantWorkspaces: assistants,
      assistantSessions,
      overview: null,
      assistantPackId: 'tufts',
    });

    expect(agentSnap.focusLabel).toBe('哈基米');
    expect(agentSnap.focusTotal).toBeGreaterThan(0);
    expect(agentSnap.focusTotal).toBeLessThan(100_000_000);
  });
});
