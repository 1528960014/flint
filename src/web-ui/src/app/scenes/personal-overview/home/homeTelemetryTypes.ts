export type HomeTimeRange = 'today' | '7d' | '30d' | '90d' | 'all';

export type HomeSelection =
  | { type: 'agent'; id: string }
  | { type: 'channel'; id: string }
  | { type: 'quota_only'; id: string; label: string }
  | null;

export type HomeCacheHitQuality = 'exact' | 'partial' | 'unavailable';

export type HomeAnnualActivityStatus = 'idle' | 'loading' | 'ready' | 'failed' | 'unsupported';

export interface HomeHeatDay {
  inRange?: boolean;
  date: string;
  total: number;
}

export interface HomeHourlyPoint {
  hour: number;
  tokens: number;
}

export interface HomeTrendBarPoint {
  key: string;
  label: string;
  fullLabel: string;
  total: number;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cacheHitRate: number | null;
  cacheHitQuality: HomeCacheHitQuality;
  cacheCoveragePct?: number | null;
  isToday?: boolean;
  isFuture?: boolean;
}

export interface HomeModelRankItem {
  key: string;
  name: string;
  providerName: string | null;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number | null;
  cacheHitQuality: HomeCacheHitQuality;
  cacheCoveragePct?: number | null;
  requests: number;
  costUSD: number;
  priced: boolean;
  /** True when model combines both priced and unpriced/subscription rows. */
  partialPriced?: boolean;
  share: number;
}

export interface HomeModelBreakdownItem {
  name: string;
  tokens: number;
  requests: number;
  costUSD: number;
  priced: boolean;
  /** True when model combines both priced and unpriced/subscription rows. */
  partialPriced?: boolean;
  share: number;
}

export interface HomeAgentNode {
  attributionAvailable?: boolean;
  focusTokens?: number;
  id: string;
  workspaceId: string;
  name: string;
  avatarPresetId?: string | null;
  avatarEmoji?: string | null;
  stableKey: string;
  accent: string;
  motif: 'chief' | 'researcher' | 'coder' | 'astral';
  status: 'online' | 'idle';
  engineLabel: string;
  tokens: number;
  sessions: number | null;
}

export interface HomeChannelNode {
  id: string;
  key: string;
  name: string;
  /** Display subtitle (falls back to top model names when backend protocol is absent). */
  protocol: string;
  /** Authentic backend-reported protocol identifier (`null` when omitted by legacy/Tauri ledgers). */
  rawProtocol?: string | null;
  /** Immutable global-slice metadata for sidebar display even when another channel is selected. */
  globalPrimaryModel?: string | null;
  globalRequests?: number;
  globalCacheRate?: number | null;
  globalCacheQuality?: HomeCacheHitQuality;
  globalCostUSD?: number;
  globalPriced?: boolean;
  series: 1 | 2 | 3 | 4 | 5;
  priced: boolean;
  tokens: number;
  focusTokens: number;
  requests: number;
  costUSD: number;
  cacheRate: number | null;
  cacheQuality?: HomeCacheHitQuality;
  cacheCoveragePct?: number | null;
  subModels: HomeModelBreakdownItem[];
  hasUnpricedUsage?: boolean;
}

export interface HomeTopologyEdge {
  key: string;
  agentId: string;
  agentName: string;
  channelId: string;
  channelName: string;
  series: 1 | 2 | 3 | 4 | 5;
  tokens: number;
  shareOfAgent: number;
  shareOfChannel: number;
  primaryModel: string;
  costUSD: number;
  priced: boolean;
}

export interface HomeCostLedgerItem {
  label: string;
  series: 1 | 2 | 3 | 4 | 5;
  tokens: number;
  costUSD: number;
  priced: boolean;
  pct: number;
}

export interface HomeTooltipState {
  visible: boolean;
  x: number;
  y: number;
  title: string;
  dotColor?: string;
  monoTitle?: boolean;
  rows: Array<{ label: string; value: string; mono?: boolean }>;
}

export interface HomeTelemetrySnapshot {
  range: HomeTimeRange;
  loading: boolean;
  /** True when showing previous generation data while a refresh is in flight or windows are syncing. */
  syncing?: boolean;
  errorStatus: 'failed' | 'unsupported' | null;
  /** True when the active selection is a virtual quota-only provider with no ledger slice. */
  isQuotaOnly?: boolean;
  totalAll: number;
  focusTotal: number;
  focusMain: number | null;
  focusSub: number | null;
  focusLabel: string | null;
  focusAgent: HomeAgentNode | null;
  focusChannel: HomeChannelNode | null;
  sessions: number | null;
  requests: number;
  cacheRead: number;
  cacheReportedInput: number;
  cacheHitPct: number | null;
  cacheHitQuality?: HomeCacheHitQuality;
  cacheCoveragePct?: number | null;
  fresh: number;
  unknownCacheInput?: number;
  input: number;
  cacheWrite: number;
  output: number;
  pricedCostSum: number;
  globalCostSum: number;
  pricedTokens?: number;
  unpricedTokens?: number;
  priceCoveragePct?: number | null;
  unpricedChannels: number;
  hasPricedUsage?: boolean;
  currentStreak: number;
  longestStreak: number;
  /** True when heatDays & streaks come from a dedicated 365-day annual activity window. */
  annualActivityReady?: boolean;
  /** Explicit lifecycle state of the 365-day annual activity window (never faked with short-range data). */
  annualStatus?: HomeAnnualActivityStatus;
  peakHour: number;
  hasHourlyData: boolean;
  heatDays: HomeHeatDay[];
  monthLabels: string[];
  hourly: HomeHourlyPoint[];
  trendBars: HomeTrendBarPoint[];
  modelsLeaderboard: HomeModelRankItem[];
  agents: HomeAgentNode[];
  channels: HomeChannelNode[];
  edges: HomeTopologyEdge[];
  costLedger: HomeCostLedgerItem[];
}
