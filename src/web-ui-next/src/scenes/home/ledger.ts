/** Projection of daemon-rpc/ai_tools/token_stats.rs. Missing dimensions on older
 * hosts stay undefined; an empty, supported dimension stays an empty array. */
export type RangeDays = 7 | 30 | 90 | 365;

export interface LedgerFilter {
  assistantId?: string;
  workspaceId?: string; // Older receipts may only have the workspace identity.
  channelKey?: string;
}

export interface RangeRequest extends LedgerFilter {
  timeRange: 'custom';
  granularity: 'day';
  includeSubagent: true;
  timeZone: string;
  start: string;
  end: string;
}

export interface ModelRow {
  key: string;
  name: string;
  tokens: number;
  requests: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  unknownUsageRequests?: number;
  authentication?: string;
  providerName?: string;
  referenceCostUsd?: number;
}
export interface ChannelRow extends ModelRow {
  protocol?: string;
  models?: ModelRow[];
}
export interface RouteRow extends ModelRow {
  assistantKey: string;
  channelKey: string;
}
export interface TrendPoint {
  bucket: string;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
}
export interface Ledger {
  totalRequests: number;
  totalTokens: number;
  totalSessions?: number;
  unknownUsageRequests?: number;
  mainTokens?: number;
  totalInputTokens?: number;
  totalCachedTokens?: number;
  totalCacheWriteTokens?: number;
  totalCacheReportedInputTokens?: number;
  freshInputTokens?: number;
  byAssistant?: ModelRow[];
  byChannel?: ChannelRow[];
  byAssistantChannel?: RouteRow[];
  unroutedModels?: ModelRow[];
  hourOfDay?: number[];
  trend?: TrendPoint[];
}
export interface AssistantIdentity {
  id: string;
  workspaceId?: string;
  name: string;
  emoji?: string;
  engine?: string;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const count = (n: unknown) => isCount(n) ? n : undefined;
const label = (s: unknown) => typeof s === 'string' && s.trim() ? s : undefined;

function model(raw: unknown): ModelRow | undefined {
  if (!isRecord(raw) || !label(raw.key) || !isCount(raw.tokens) || !isCount(raw.requests)) return;
  const key = raw.key as string;
  return {
    key, name: label(raw.name) ?? key, requests: raw.requests, tokens: raw.tokens,
    inputTokens: count(raw.inputTokens), outputTokens: count(raw.outputTokens),
    cachedTokens: count(raw.cachedTokens), cacheWriteTokens: count(raw.cacheWriteTokens),
    unknownUsageRequests: count(raw.unknownUsageRequests),
    authentication: label(raw.authentication), providerName: label(raw.providerName),
    referenceCostUsd: typeof raw.referenceCostUsd === 'number' && Number.isFinite(raw.referenceCostUsd)
      && raw.referenceCostUsd >= 0 ? raw.referenceCostUsd : undefined,
  };
}

// A corrupt dimension is unavailable, not a partial sum presented as complete.
function rows<T>(value: unknown, parse: (raw: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return;
  const result: T[] = [];
  for (const raw of value) {
    const row = parse(raw);
    if (row === undefined) return;
    result.push(row);
  }
  return result;
}

export function parseLedger(raw: unknown): Ledger {
  if (!isRecord(raw) || !isCount(raw.totalTokens) || !isCount(raw.totalRequests)) {
    throw new Error('Invalid token usage statistics');
  }
  const hours = raw.hourOfDay;
  return {
    totalRequests: raw.totalRequests, totalTokens: raw.totalTokens,
    totalSessions: count(raw.totalSessions), unknownUsageRequests: count(raw.unknownUsageRequests),
    mainTokens: count(raw.mainTokens), totalInputTokens: count(raw.totalInputTokens),
    totalCachedTokens: count(raw.totalCachedTokens), totalCacheWriteTokens: count(raw.totalCacheWriteTokens),
    totalCacheReportedInputTokens: count(raw.totalCacheReportedInputTokens), freshInputTokens: count(raw.freshInputTokens),
    byAssistant: rows(raw.byAssistant, model),
    byChannel: rows(raw.byChannel, item => {
      const row = model(item);
      if (row && isRecord(item)) return { ...row, protocol: label(item.protocol), models: rows(item.models, model) };
    }),
    byAssistantChannel: rows(raw.byAssistantChannel, item => {
      const row = model(item);
      if (row && isRecord(item) && typeof item.assistantKey === 'string' && item.assistantKey &&
        typeof item.channelKey === 'string' && item.channelKey) {
        return { ...row, assistantKey: item.assistantKey, channelKey: item.channelKey };
      }
    }),
    unroutedModels: rows(raw.unroutedModels, model),
    hourOfDay: Array.isArray(hours) && hours.length === 24 && hours.every(isCount) &&
      hours.reduce((sum, n) => sum + n, 0) === raw.totalTokens ? hours : undefined,
    trend: raw.granularity !== 'day' ? undefined : rows(raw.trend, item => {
      if (isRecord(item) && typeof item.bucket === 'string' && Number.isFinite(Date.parse(item.bucket))) {
        return { bucket: item.bucket, totalTokens: count(item.totalTokens),
          inputTokens: count(item.inputTokens), outputTokens: count(item.outputTokens) };
      }
    }),
  };
}

export class UnsupportedLedgerFilter extends Error {}

/** Some older hosts silently ignore exact-identity filters. Require the scoped
 * owner/channel receipts to account for the whole result, including unknown-usage requests. */
export function assertFilterApplied(stats: Ledger, filter: LedgerFilter): void {
  if (!filter.assistantId && !filter.channelKey) return;
  const covers = (items: ModelRow[] | undefined, accepts: (key: string) => boolean) =>
    items !== undefined && items.every(row => accepts(row.key)) &&
    items.reduce((n, row) => n + row.tokens, 0) === stats.totalTokens &&
    items.reduce((n, row) => n + row.requests, 0) === stats.totalRequests;
  if (!stats.byAssistantChannel ||
    (filter.assistantId && !covers(stats.byAssistant, k => k === filter.assistantId || k === filter.workspaceId)) ||
    (filter.channelKey && !covers(stats.byChannel, k => k === filter.channelKey))) {
    throw new UnsupportedLedgerFilter('Host did not confirm exact usage attribution');
  }
}
