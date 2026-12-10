import { api } from './service-api/ApiClient';

const TOKEN_USAGE_UNSUPPORTED_MARKER = 'token_usage_statistics_unsupported';

export class TokenUsageStatisticsUnavailableError extends Error {
  constructor() {
    super('Usage statistics are not supported by the active host');
    this.name = 'TokenUsageStatisticsUnavailableError';
  }
}

// ============ Types (strict 1:1 mirror of Rust types) ============

export type UsageTimeRange =
  | 'last24Hours'
  | 'today'
  | 'thisWeek'
  | 'thisMonth'
  | 'all'
  | 'custom';

export type UsageGranularity = 'hour' | 'day';
export type UsageStatisticsFilterKind = 'all' | 'provider' | 'model';

export type UsageAttributionStatus =
  | 'resolved'
  | 'config_missing'
  | 'config_id_missing';

export interface TokenUsageStatisticsRequest {
  timeRange: UsageTimeRange;
  granularity: UsageGranularity;
  /** ISO timestamp; required when timeRange === 'custom'. */
  start?: string;
  end?: string;
  /** IANA time zone used for local-calendar ranges and trend buckets. */
  timeZone?: string;
  includeSubagent?: boolean;
  filterKind?: UsageStatisticsFilterKind;
  filterQuery?: string;
  /** Exact identities (not display-name substring searches). */
  assistantId?: string;
  workspaceId?: string;
  channelKey?: string;
}

export interface UsageStatisticsEntry {
  /** Stable aggregation identity; display names are not unique. */
  key: string;
  name: string;
  /** Supplier display name for model entries. */
  providerName: string | null;
  attributionStatus: UsageAttributionStatus;
  requests: number;
  tokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  cacheReportedInputTokens?: number;
  sessions?: number;
  unknownUsageRequests?: number;
  authentication?: string;
  referenceCostUsd?: number;
  /** Cache hit ratio (0.0..=1.0) when any request reported cache telemetry. */
  cacheHitRate: number | null;
}

export interface UsageChannel extends UsageStatisticsEntry {
  models?: UsageStatisticsEntry[];
  protocol?: string | null;
}

export interface AssistantChannelUsage extends UsageStatisticsEntry {
  assistantKey: string;
  channelKey: string;
}

export interface UsageTrendPoint {
  totalTokens?: number;
  /** Bucket start as an ISO timestamp; alignment uses the requested time zone. */
  bucket: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Tokens written into the provider cache for this bucket. */
  cacheWriteTokens: number;
  /** 0.0..=1.0 when the bucket has cache telemetry. */
  cacheHitRate: number | null;
}

export interface UsageStatistics {
  totalRequests: number;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  /** Tokens written into provider caches across the selected range. */
  totalCacheWriteTokens: number;
  /** Prompt input tokens from requests that reported cache telemetry. */
  totalCacheReportedInputTokens: number;
  byModel: UsageStatisticsEntry[];
  byGroup: UsageStatisticsEntry[];
  byChannel?: UsageChannel[];
  unroutedModels?: UsageStatisticsEntry[];
  byAssistant?: UsageStatisticsEntry[];
  byAssistantChannel?: AssistantChannelUsage[];
  totalSessions?: number;
  mainTokens?: number;
  /** Local hour-of-day totals across the entire filtered range. */
  hourOfDay?: number[];
  freshInputTokens?: number;
  byEndpoint: UsageStatisticsEntry[];
  trend: UsageTrendPoint[];
  granularity: UsageGranularity;
}

// ============ API client ============

export const tokenUsageStatisticsApi = {
  listenUpdates(invalidate: () => void): () => void {
    const recorded = api.listen('token_usage://recorded', invalidate);
    const reset = api.listen('token_usage://reset', invalidate);
    return () => { recorded(); reset(); };
  },

  async getStatistics(
    request: TokenUsageStatisticsRequest
  ): Promise<UsageStatistics> {
    try {
      return await api.invoke('get_token_usage_statistics', { request });
    } catch (error) {
      if (error instanceof Error && error.message.includes(TOKEN_USAGE_UNSUPPORTED_MARKER)) {
        throw new TokenUsageStatisticsUnavailableError();
      }
      throw error;
    }
  },
};
