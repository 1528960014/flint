// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { UsageStatistics, UsageStatisticsEntry } from '@/infrastructure/api/tokenUsageStatisticsApi';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import { buildHomeTelemetrySnapshot, type BuildHomeTelemetryInput } from './homeTelemetryProjection';
import { homeRangeRequest } from './useHomeTelemetry';
import { estimateModelCost } from './homePricing';

const row = (key: string, tokens: number, extra: Partial<UsageStatisticsEntry> = {}): UsageStatisticsEntry =>
  ({ key, name: key, requests: 1, tokens, attributionStatus: 'resolved', providerName: null, cacheHitRate: null, ...extra });
const model = row('gpt-5', 100, { inputTokens: 90, outputTokens: 10, cachedTokens: 30, cacheWriteTokens: 5, referenceCostUsd: 0.00019 });
const sub = row('gemini-2.5-pro', 80, { authentication: 'subscription', referenceCostUsd: 1 });
const raw: UsageStatistics = {
  totalRequests: 5, totalTokens: 200, mainTokens: 120, totalSessions: 3,
  totalInputTokens: 165, totalOutputTokens: 35, totalCachedTokens: 60, totalCacheWriteTokens: 5, totalCacheReportedInputTokens: 100,
  freshInputTokens: 35, byModel: [model, sub], byGroup: [], byEndpoint: [],
  byChannel: [
    { ...row('gateway:1', 120), name: 'Gateway', models: [model, row('unknown',20)] },
    { ...row('gateway:2', 80), name: 'Gateway', models: [sub] },
  ],
  byAssistant: [row('ws-a', 50, { sessions: 2 })],
  byAssistantChannel: [{ ...row('gpt-5', 50, { referenceCostUsd: 0.00004 }), assistantKey: 'ws-a', channelKey: 'gateway:1' }],
  granularity: 'day', trend: ['04','05','06'].map(d => ({
    bucket: `2026-12-${d}T00:00:00+08:00`, inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 0, cacheHitRate: 0.3,
  })),
  hourOfDay: Array.from({ length: 24 }, (_, i) => i === 21 ? 200 : 0),
};
const workspace = (id: string): WorkspaceInfo => ({
  id: 'ws-' + id, assistantId: id, name: id, rootPath: '/test/' + id, workspaceKind: WorkspaceKind.Assistant,
  identity: { name: id }, harnessType: 'acp:codex',
} as WorkspaceInfo);

const input: BuildHomeTelemetryInput = {
  range: '90d', selection: null, timeZone: 'Asia/Shanghai', now: new Date('2026-12-06T12:00:00+08:00'),
  loading: false, errorStatus: null, rangeStats: raw, focusedStats: null, assistantWorkspaces: [workspace('a'),workspace('b')],
  runningWorkspaces: new Set(['ws-a']), overview: null, assistantPackId: 'tufts',
};

describe('ledger-backed home', () => {
  it('uses observed flow only; unattributed traffic stays in totals, never allocated by engine affinity', () => {
    const snap = buildHomeTelemetrySnapshot(input);
    expect(snap.heatDays).toHaveLength(364);
    expect(snap.monthLabels).toHaveLength(7);
    expect([snap.currentStreak,snap.longestStreak,snap.peakHour]).toEqual([3,3,21]);
    expect(snap.hasHourlyData).toBe(true);
    expect([snap.focusTotal,snap.focusMain,snap.focusSub,snap.cacheHitPct,snap.fresh]).toEqual([200,120,80,60,35]);
    expect(snap.unpricedChannels).toBe(2);
    expect(snap.pricedCostSum).toBe(0.00019);
    expect(snap.agents.map(a => [a.tokens,a.sessions,a.status])).toEqual([[50,2,'online'],[0,0,'idle']]);
    expect(snap.channels.map(c => c.tokens)).toEqual([120,80]);
    expect(snap.edges).toMatchObject([{agentId:'a',channelId:'gateway:1',tokens:50,costUSD:0.00004}]);
  });

  it('reads every focused metric from the exact slice, not the global split or model mix', () => {
    const filtered = { ...raw, totalTokens: 50, mainTokens: 5, totalSessions: 1, totalRequests: 2,
      totalInputTokens: 10, totalOutputTokens: 40, totalCachedTokens: 2, totalCacheReportedInputTokens: 10,
      totalCacheWriteTokens: 0, freshInputTokens: 8,
      hourOfDay: Array.from({length:24},(_,i) => i === 3 ? 50 : 0), trend: raw.trend.slice(-1),
      byChannel: [{...row('gateway:1',50), name:'Gateway', models:[{...model,tokens:50,referenceCostUsd:0.00004}]}],
      byAssistantChannel: [
        { ...row('gpt-5', 15), assistantKey: 'ws-a', channelKey: 'gateway:1' },
        { ...row('other', 20), assistantKey: 'ws-a', channelKey: 'gateway:1' },
        { ...row('gpt-5', 12), authentication: 'subscription', assistantKey: 'ws-a', channelKey: 'gateway:1' },
      ],
    };
    for (const selection of [{ type: 'agent', id: 'a' }, { type: 'channel', id: 'gateway:1' }] as const) {
      const snap = buildHomeTelemetrySnapshot({...input,selection,focusedStats:filtered});
      expect([snap.focusTotal,snap.focusMain,snap.focusSub,snap.cacheHitPct,snap.fresh,snap.requests,snap.sessions]).toEqual([50,5,45,20,8,2,1]);
      expect(snap.channels.map(ch => ch.focusTokens)).toEqual([50,0]);
      expect(snap.edges).toMatchObject([{tokens: 47, primaryModel: 'gpt-5', shareOfChannel: 47 / 50}]);
      expect([snap.currentStreak,snap.peakHour,snap.pricedCostSum]).toEqual([1,3,0.00004]);
      expect(snap.costLedger[0].label).toBe(selection.type === 'agent' ? 'Gateway' : 'gpt-5');
    }
  });

  it('includes unbound model costs in the active slice, without manufacturing a channel or route', () => {
    const global = {
      ...raw, totalTokens: 100, byChannel: [], byAssistantChannel: [],
      byGroup: [row('Unknown', 100)], byEndpoint: [row('default', 100)], unroutedModels: [model],
    };
    const selected = { ...global, totalTokens: 20, unroutedModels: [{ ...model, tokens: 20, referenceCostUsd: 0.00003 }] };
    for (const selection of [null, { type: 'agent', id: 'a' }] as const) {
      const snap = buildHomeTelemetrySnapshot({ ...input, rangeStats: global, focusedStats: selected, selection });
      expect(snap.edges).toEqual([]);
      expect(snap.channels).toEqual([]);
      expect(snap.globalCostSum).toBe(0.00019);
      expect(snap.pricedCostSum).toBe(selection ? 0.00003 : 0.00019);
      expect(snap.hasPricedUsage).toBe(true);
      expect(snap.costLedger).toMatchObject([{ label: model.name, tokens: selection ? 20 : 100, pct: 100 }]);
    }
  });

  it('includes the first day of the 365-day range in the heatmap used by the dashboard and poster', () => {
    const first = '2025-12-07';
    const trend = [{ ...raw.trend[0], bucket: first + 'T00:00:00+08:00', totalTokens: 41 }];
    const snap = buildHomeTelemetrySnapshot({ ...input, range: 'all', rangeStats: { ...raw, trend } });
    expect(snap.heatDays).toHaveLength(365);
    expect(snap.heatDays[0]).toEqual({ date: first, total: 41, inRange: true });
  });

  it('does not invent ownership, prices, cache hits or focused telemetry on older hosts', () => {
    const legacy = {...raw, byAssistant:undefined,byAssistantChannel:undefined,byChannel:undefined,byGroup:[row('Gateway',200)],
      totalCachedTokens:0,totalCacheReportedInputTokens:0};
    const snap = buildHomeTelemetrySnapshot({...input,rangeStats:legacy});
    expect(snap.edges).toEqual([]);
    expect(snap.agents[0].attributionAvailable).toBe(false);
    expect(snap.hasPricedUsage).toBe(false);
    expect(snap.cacheHitPct).toBeNull();
    const focused = buildHomeTelemetrySnapshot({...input,selection:{type:'agent',id:'a'},loading:true});
    expect(focused.focusTotal).toBe(0);
    expect(focused.pricedCostSum).toBe(0);
    expect(focused.edges).toEqual([]);
    expect(focused.hasHourlyData).toBe(false);
  });

  it('does not misprice a subscription, unrecognized variant or unmeasured model mix', () => {
    expect(estimateModelCost({...model, unknownUsageRequests: 1}, 'Gateway')).toBeNull();
    expect(estimateModelCost({...model, inputTokens: 0, outputTokens: 0}, 'Gateway')).toBeNull();
    expect(estimateModelCost(model,'Codex')).toBeNull();
    expect(estimateModelCost({...model,authentication:'api_key'},'Codex')).toBe(model.referenceCostUsd);
    expect(estimateModelCost({...model,authentication:'subscription'},'Gateway')).toBeNull();
    expect(estimateModelCost(row('gpt-4o-mini',100),'OpenAI')).toBeNull();
    expect(estimateModelCost({...model,referenceCostUsd:undefined,name:'gpt-4o-unlisted'},'OpenAI')).toBeNull();
    expect(estimateModelCost({...model,referenceCostUsd:undefined,name:'gpt-4o-mini'},'OpenAI')).toBeCloseTo((55*.15+30*.075+5*.15+10*.6)/1e6,10);
  });

  it('requests seven local dates through DST and a bounded year rather than all time', () => {
    const now = new Date('2026-11-03T02:00:00Z');
    expect(homeRangeRequest('7d',now,'America/New_York').start).toBe('2026-10-27T04:00:00.000Z');
    expect(homeRangeRequest('all',now,'Asia/Shanghai').start).toBe('2025-11-03T16:00:00.000Z');
  });

  it('never exceeds 100% cache hit rate when cachedTokens exceeds uncached reported input', () => {
    // Protocol-verified exclusive counters from Rust compute exact smooth ratio (never > 100%)
    const verified = buildHomeTelemetrySnapshot({
      ...input,
      rangeStats: {
        ...raw,
        totalCachedTokens: 833_000_000,
        totalCacheReportedInputTokens: 86_500_000,
        totalCacheComparableReadTokens: 833_000_000,
        totalCacheComparableInputTokens: 919_500_000,
      },
    });
    expect(verified.cacheHitPct).toBeCloseTo(90.6, 1);

    // Untagged inconsistent read > reported is marked unavailable instead of guessing at a cliff
    const untagged = buildHomeTelemetrySnapshot({
      ...input,
      rangeStats: {
        ...raw,
        totalCachedTokens: 833_000_000,
        totalCacheReportedInputTokens: 86_500_000,
      },
    });
    expect(untagged.cacheHitPct).toBeNull();
    expect(untagged.cacheHitQuality).toBe('unavailable');
  });
});
