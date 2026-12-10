// Test-only receipts. These mimic token_stats.rs on the wire: counts are
// flattened into entries and routes, not nested "usage" or "model" objects.
export const NOW = new Date('2026-11-03T17:00:00Z');
export const ZONE = 'America/New_York';
export const directory = [
  { id: 'ws-a', assistantId: 'agent-a', name: 'Catalog A', workspaceKind: 'assistant',
    harnessType: 'native', identity: { name: 'Atlas', emoji: '◈' } },
  { id: 'ws-b', assistantId: 'agent-b', workspaceKind: 'assistant', name: 'Beacon' },
];
const receipt = (model: string, inputTokens: number, outputTokens: number, cachedTokens: number,
  cacheWriteTokens: number, authentication: string, referenceCostUsd?: number) => ({
  key: JSON.stringify([model, 'Gateway', authentication, true]), name: model, providerName: 'Gateway',
  attributionStatus: 'resolved', requests: 1, tokens: inputTokens + outputTokens, inputTokens, outputTokens,
  cachedTokens, cacheWriteTokens, authentication, referenceCostUsd, unknownUsageRequests: 0,
});
const all = [
  { owner: 'agent-a', channel: 'channel:cfg:v1', sub: false, reported: 60, hour: 1,
    at: '2026-11-01T05:25:00Z', bucket: '2026-11-01T04:00:00Z', m: receipt('gpt-5', 80, 20, 30, 2, 'api_key', .00019) },
  { owner: 'ws-a', channel: 'channel:cfg:v1', sub: true, reported: 8, hour: 1,
    at: '2026-11-01T06:25:00Z', bucket: '2026-11-01T04:00:00Z', m: receipt('gpt-4o-mini', 8, 2, 2, 2, 'api_key') },
  { owner: 'agent-a', channel: 'channel:cfg:v2', sub: false, reported: 0, hour: 3,
    at: '2026-10-31T07:22:00Z', bucket: '2026-10-31T04:00:00Z', m: receipt('m2', 50, 10, 0, 0, 'subscription') },
  { owner: 'agent-b', channel: 'channel:cfg:v1', sub: true, reported: 0, hour: 6,
    at: '2026-10-15T10:33:00Z', bucket: '2026-10-15T04:00:00Z', m: receipt('unlisted', 20, 5, 0, 0, 'api_key') },
  { owner: '', channel: '', sub: false, reported: 0, hour: 22,
    at: '2026-08-11T02:41:00Z', bucket: '2026-08-10T04:00:00Z', m: receipt('gpt-5', 18, 2, 0, 0, 'api_key', .00003) },
];

type Receipt = (typeof all)[number];
type Query = { assistantId?: string; workspaceId?: string; channelKey?: string; start?: string; end?: string };
const sum = (rs: Receipt[], take: (r: Receipt) => number) => rs.reduce((n, r) => n + take(r), 0);
function group(rs: Receipt[], field: 'owner' | 'channel' | 'bucket') {
  return [...new Set(rs.map(r => r[field]).filter(Boolean))].map(key =>
    [key, rs.filter(r => r[field] === key)] as const);
}
const entry = (key: string, rs: Receipt[]) => ({
  key, name: key, tokens: sum(rs, r => r.m.tokens), requests: rs.length, providerName: null,
  attributionStatus: 'resolved', cacheHitRate: null, inputTokens: sum(rs, r => r.m.inputTokens),
  outputTokens: sum(rs, r => r.m.outputTokens),
});

export function wire(query: Query = {}) {
  const rs = all.filter(r =>
    (!query.start || Date.parse(r.at) >= Date.parse(query.start)) &&
    (!query.end || Date.parse(r.at) <= Date.parse(query.end)) &&
    (!query.assistantId || r.owner === query.assistantId || r.owner === query.workspaceId) &&
    (!query.channelKey || r.channel === query.channelKey));
  const totals = entry('', rs);
  return {
    totalTokens: totals.tokens, totalRequests: rs.length, totalSessions: new Set(rs.map(r => r.owner)).size,
    mainTokens: sum(rs.filter(r => !r.sub), r => r.m.tokens),
    totalInputTokens: totals.inputTokens, totalOutputTokens: totals.outputTokens,
    totalCachedTokens: sum(rs, r => r.m.cachedTokens), totalCacheWriteTokens: sum(rs, r => r.m.cacheWriteTokens),
    totalCacheReportedInputTokens: sum(rs, r => r.reported), unknownUsageRequests: 0,
    freshInputTokens: sum(rs, r => Math.max(0, r.reported - r.m.cachedTokens - r.m.cacheWriteTokens)),
    byAssistant: group(rs, 'owner').map(([k, v]) => entry(k, v)),
    byChannel: group(rs, 'channel').map(([k, v]) => ({ ...entry(k, v), name: 'Gateway',
      protocol: k.endsWith('v1') ? 'responses' : 'acp', models: v.map(r => r.m) })),
    byAssistantChannel: rs.filter(r => r.owner && r.channel).map(r => ({ ...r.m, assistantKey: r.owner, channelKey: r.channel })),
    unroutedModels: rs.filter(r => !r.channel).map(r => r.m),
    byModel: rs.map(r => r.m), byGroup: [], byEndpoint: [],
    granularity: 'day', trend: group(rs, 'bucket').map(([bucket, v]) => ({ bucket, totalTokens: sum(v, r => r.m.tokens),
      inputTokens: sum(v, r => r.m.inputTokens), outputTokens: sum(v, r => r.m.outputTokens) })),
    hourOfDay: Array.from({ length: 24 }, (_, h) => sum(rs.filter(r => r.hour === h), r => r.m.tokens)),
  };
}
