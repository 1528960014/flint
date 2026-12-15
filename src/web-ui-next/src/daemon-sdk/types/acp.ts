import type { SessionScope } from './session';

export interface AcpClientSummary {
  id: string;
  name: string;
  enabled?: boolean;
  status?: string;
  sessionCount?: number;
}

type AgyAuthKind = 'google_oauth' | 'api_key' | 'vertex';

export type AcpAccountUsageStatus =
  | 'ok'
  | 'unavailable'
  | 'unsupported'
  | 'update_required'
  | 'signed_out'
  | 'cli_missing';

export interface AcpAccountUsageBucket {
  id: string;
  name: string;
  window: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
}

export interface AcpAccountUsageGroup {
  name: string;
  description?: string;
  buckets: AcpAccountUsageBucket[];
}

export interface AcpAccountUsageSnapshot {
  status: AcpAccountUsageStatus | string;
  accountId?: string;
  accountEmail?: string;
  groups: AcpAccountUsageGroup[];
  checkedAt: string;
  cached: boolean;
  message?: string;
}

export interface AcpAccountUsageRequest {
  accountId?: string;
  force?: boolean;
}

export interface AcpAccountSummary {
  id: string;
  email: string | null;
  displayName: string | null;
  authKind: AgyAuthKind;
  geminiDir: string | null;
  active: boolean;
  lastVerifiedAt: string | null;
  usage?: AcpAccountUsageSnapshot;
}

/** list, switch and remove all return the updated AccountList, not just rows. */
export interface AcpAccountList {
  accounts: AcpAccountSummary[];
  activeAccountId: string | null;
  authKind: AgyAuthKind | null;
  adcAvailable: boolean;
  cachedGoogleEmails: string[];
  status: 'signed_in' | 'signed_out' | 'checking' | 'cli_missing';
  backendAvailable: boolean;
  checkedAt: string;
  error?: string;
}

export interface AcpAuthSnapshot extends AcpAccountList {
  agyPath?: string;
  defaultGeminiDir?: string;
  flow: {
    flowId: string;
    phase: 'starting' | 'waiting' | 'verifying' | 'signed_in' | 'failed' | 'cancelled' | 'expired';
    verificationUrl?: string;
    error?: string;
  } | null;
}

export interface AcpAuthStatus extends AcpAuthSnapshot {
  /** Settings view of status; an active credential is not evidence of a login. */
  authenticated: boolean;
}

export interface AcpClientModelInfo {
  id: string;
  name: string;
  providerName?: string;
  description: string | null;
  supportedReasoningEfforts?: string[];
  contextWindow?: number;
}

export type AcpSessionConfigOption = {
  id: string;
  name: string;
  description: string | null;
  category?: string;
} & (
  | { type: 'select'; currentValue: string; options: Array<{ value: string; name: string; description: string | null }> }
  | { type: 'boolean'; currentValue: boolean }
);

export interface AcpSessionOptions {
  agentDisconnected?: boolean;
  needsInitialOptions?: boolean;
  availableCommands?: Array<{ name: string; description: string; inputHint?: string }>;
  currentModelId: string | null;
  availableModels: AcpClientModelInfo[];
  modelConfigId: string | null;
  configOptions: AcpSessionConfigOption[];
  contextUsage: { used: number; size: number; cost: { amount: number; currency: string } | null } | null;
  antigravityCapabilities?: { promptSteering: boolean; fullModelList: boolean };
  antigravitySkillRoots?: [string, string, string];
  antigravitySkills?: string[];
}

/** Settings may have a workspace engine (e.g. acp:codex) rather than a bare ACP client id. */
export type AcpClientTarget = { clientId: string; engineId?: never } | { engineId: string; clientId?: never };
export type AcpClientModelsRequest = AcpClientTarget & { remoteConnectionId?: string };
export type AcpSessionTarget = AcpClientTarget & SessionScope & { sessionId: string };
export type AcpSessionOptionsRequest = AcpSessionTarget & { observeOnly?: boolean };
export type AcpSetSessionModelRequest = AcpSessionTarget & { modelId: string };

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

export interface AcpPermissionResponseRequest {
  permissionId: string;
  approve: boolean;
  optionId?: string;
}

export interface AcpPermissionResponse {
  permissionId: string;
  resolved: boolean;
}
