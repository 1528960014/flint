export type HomeTimeRange = '7d' | '30d' | '90d' | 'all';

export type HomeSelection =
  | { type: 'agent'; id: string }
  | { type: 'channel'; id: string }
  | null;

export interface HomeHeatDay {
  inRange?: boolean;
  date: string;
  total: number;
}

export interface HomeHourlyPoint {
  hour: number;
  tokens: number;
}

export interface HomeModelBreakdownItem {
  name: string;
  tokens: number;
  requests: number;
  costUSD: number;
  priced: boolean;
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
  protocol: string;
  series: 1 | 2 | 3 | 4 | 5;
  priced: boolean;
  tokens: number;
  focusTokens: number;
  requests: number;
  costUSD: number;
  cacheRate: number | null;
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
  errorStatus: 'failed' | 'unsupported' | null;
  totalAll: number;
  focusTotal: number;
  focusMain: number;
  focusSub: number;
  focusLabel: string | null;
  focusAgent: HomeAgentNode | null;
  focusChannel: HomeChannelNode | null;
  sessions: number | null;
  requests: number;
  cacheRead: number;
  cacheReportedInput: number;
  cacheHitPct: number | null;
  fresh: number;
  unknownCacheInput?: number;
  input: number;
  cacheWrite: number;
  output: number;
  pricedCostSum: number;
  globalCostSum: number;
  unpricedChannels: number;
  hasPricedUsage?: boolean;
  currentStreak: number;
  longestStreak: number;
  peakHour: number;
  hasHourlyData: boolean;
  heatDays: HomeHeatDay[];
  monthLabels: string[];
  hourly: HomeHourlyPoint[];
  agents: HomeAgentNode[];
  channels: HomeChannelNode[];
  edges: HomeTopologyEdge[];
  costLedger: HomeCostLedgerItem[];
}
